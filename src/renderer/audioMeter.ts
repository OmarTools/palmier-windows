/**
 * Audio meter maths — the original's `AudioMeter.swift` channel state machine
 * (ballistics: instant attack, decaying level, peak hold + decay, latched clip
 * indicator) and `AudioMeterView`'s segment layout, in pure functions so the
 * behaviour is unit-testable. The component that feeds and draws them is
 * `AudioMeterView.tsx`.
 */

/** `AudioMeterChannelState.floorDb` / `ceilingDb` — the meter's dB window. */
export const FLOOR_DB = -60
export const CEILING_DB = 0

/** `AppTheme.AudioMeter` band thresholds. */
export const YELLOW_THRESHOLD_DB = -20
export const RED_THRESHOLD_DB = -6

const LEVEL_DECAY_DB_PER_SECOND = 24
const PEAK_DECAY_DB_PER_SECOND = 18
const PEAK_HOLD_SECONDS = 1.5

export interface ChannelState {
  levelDb: number
  levelTime: number
  peakDb: number
  peakHoldUntil: number
  clipped: boolean
}

export interface ChannelDisplay {
  levelDb: number
  peakDb: number
  clipped: boolean
}

export interface StereoDisplay {
  left: ChannelDisplay
  right: ChannelDisplay
}

export function newChannel(): ChannelState {
  return { levelDb: FLOOR_DB, levelTime: 0, peakDb: FLOOR_DB, peakHoldUntil: 0, clipped: false }
}

/** `AudioMeterChannelState.decibels` — amplitude → dB, floored at −60. */
export function decibels(amplitude: number): number {
  return amplitude > 0 ? Math.max(FLOOR_DB, 20 * Math.log10(amplitude)) : FLOOR_DB
}

/** `AudioMeterChannelState.display` — decayed read-out at `time` (seconds). */
export function display(ch: ChannelState, time: number): ChannelDisplay {
  const levelElapsed = Math.max(0, time - ch.levelTime)
  const peakElapsed = Math.max(0, time - ch.peakHoldUntil)
  return {
    levelDb: Math.max(FLOOR_DB, ch.levelDb - levelElapsed * LEVEL_DECAY_DB_PER_SECOND),
    peakDb: Math.max(FLOOR_DB, ch.peakDb - peakElapsed * PEAK_DECAY_DB_PER_SECOND),
    clipped: ch.clipped
  }
}

/** `AudioMeterChannelState.ingest` — one meter tick of peak amplitude. */
export function ingest(ch: ChannelState, peak: number, time: number): void {
  const current = display(ch, time)
  const incomingPeak = decibels(peak)
  ch.levelDb = Math.max(incomingPeak, current.levelDb)
  ch.levelTime = time

  if (incomingPeak >= current.peakDb) {
    ch.peakDb = incomingPeak
    ch.peakHoldUntil = time + PEAK_HOLD_SECONDS
  } else if (time > ch.peakHoldUntil) {
    ch.peakDb = current.peakDb
    ch.peakHoldUntil = time
  }
  ch.clipped = ch.clipped || peak >= 1
}

/** `AudioMeterHub.resetClipping` / `AudioMeterView`'s tap gesture. */
export function resetClipping(channels: { left: ChannelState; right: ChannelState }): void {
  channels.left.clipped = false
  channels.right.clipped = false
}

/**
 * The waveform envelope's normalized bucket (0 = loud, 1 = silent over the −50 dB
 * window) back to a linear amplitude for `ingest`. The clamped silence bucket
 * (`≥ 1`, i.e. anything at or under −50 dB, including true digital silence) reads
 * as zero so the bars fall to the −60 floor instead of idling at −50.
 */
export function envelopeAmp(normalizedBucket: number): number {
  if (!(normalizedBucket < 1)) return 0
  if (!(normalizedBucket > 0)) return 1
  return Math.pow(10, (normalizedBucket * -50) / 20)
}

// ---------------------------------------------------------------------------
// `AudioMeterSegmentLayout` — the segmented ladder over the panel's height
// ---------------------------------------------------------------------------

export interface MeterLayout {
  height: number
  count: number
  segmentHeight: number
}

/** Segment ladder: `BorderWidth.thin`-high tiles with `thin` gaps (the original's
 *  `(height + gap) / (thin + gap)` count, floors to whole segments). */
export function meterLayout(height: number): MeterLayout {
  if (!Number.isFinite(height) || height <= 0) return { height: 0, count: 0, segmentHeight: 0 }
  const count = Math.max(1, Math.floor((height + 1) / 2))
  const segmentHeight = (height - (count - 1)) / count
  if (!Number.isFinite(segmentHeight) || segmentHeight <= 0) return { height, count: 0, segmentHeight: 0 }
  return { height, count, segmentHeight }
}

/** Index 0 sits at the bottom of the ladder. */
export function segmentY(layout: MeterLayout, index: number): number {
  return layout.height - (index + 1) * layout.segmentHeight - index
}

/** 0 at the floor, 1 at the ceiling. */
export function normalized(db: number): number {
  if (!Number.isFinite(db)) return 0
  return Math.min(1, Math.max(0, (db - FLOOR_DB) / (CEILING_DB - FLOOR_DB)))
}

/** Lit tiles for a level. Clamped at the ladder top — a mix can exceed full scale,
 *  which latches the clip indicator instead of drawing past the panel. */
export function activeSegmentCount(layout: MeterLayout, levelDb: number): number {
  if (layout.count <= 0) return 0
  return Math.min(layout.count, Math.ceil(normalized(levelDb) * layout.count))
}

/** The dB a lit tile represents — drives its green/yellow/red band. */
export function decibelsAt(layout: MeterLayout, index: number): number {
  if (layout.count <= 0) return FLOOR_DB
  return FLOOR_DB + ((index + 0.5) / layout.count) * (CEILING_DB - FLOOR_DB)
}

/** `AudioMeterSegmentLayout.peakRect` / `tickY` — where a dB line falls. */
export function lineY(layout: MeterLayout, db: number): number {
  return Math.min(
    layout.height - 1,
    Math.max(0, layout.height * (1 - normalized(db)) - 0.5)
  )
}

export type Band = 'green' | 'yellow' | 'red'

/** `AudioMeterSegmentBand`. */
export function bandFor(db: number): Band {
  if (db >= RED_THRESHOLD_DB) return 'red'
  if (db >= YELLOW_THRESHOLD_DB) return 'yellow'
  return 'green'
}
