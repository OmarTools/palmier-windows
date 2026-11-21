/**
 * AudioMeter — the original's `AudioMeterView`: a 32 px column docked to the right
 * of the timeline lanes (`TimelinePaneView`'s `HStack { container; AudioMeterView }`),
 * two segmented stereo bars (green → yellow → red over a black tile ladder), a
 * peak-hold tick, the 6 dB ruler with major ticks at 12, and a latched clip
 * indicator the tap resets. Refreshes at the original's 30 fps.
 *
 * The original meters the live PCM mix (`ScrubAudioEngine` → `AudioLevelAnalyzer`
 * per grain and per playback tick). This build plays through media elements with no
 * PCM tap, so each tick reads the peak envelopes behind the timeline waveforms
 * (`waveforms.ts`, one decode shared with the clip waveforms) at the playhead: sum
 * of the audible clips' per-channel peaks × gain — a close, slightly conservative
 * stand-in for the mixed peak. Levels feed while playing *or* scrubbing, like
 * `ScrubAudioEngine.scrub`'s metering; the scrub's audible grains live in
 * `scrubAudio.ts` and are not re-ingested here (the envelopes already track them).
 */
import { useEffect, useRef } from 'react'
import { clipEnd, type Timeline } from '@shared/model'
import type { WaveformData } from '@shared/api'
import { useStore } from './store'
import { sourceSeconds, volumeAt } from './compositor'
import { media } from './media'
import { ensureWaveform } from './waveforms'
import { t as tx } from './i18n'
import {
  CEILING_DB,
  FLOOR_DB,
  type ChannelDisplay,
  type ChannelState,
  activeSegmentCount,
  bandFor,
  decibelsAt,
  display,
  envelopeAmp,
  ingest,
  lineY,
  meterLayout,
  newChannel,
  resetClipping,
  segmentY
} from './audioMeter'

/** `AppTheme.AudioMeter.refreshInterval`. */
const REFRESH_MS = 1000 / 30
/** `AppTheme.AudioMeter`: two 8 px bars, 2 px gap, 4 px major tick = 22 px content in a 32 px panel. */
const BAR_WIDTH = 8
const RULER_X = BAR_WIDTH * 2 + 2
const CONTENT_WIDTH = RULER_X + 4
/** `Background.previewCanvasColor` — the tile ladder and the seam between the bars. */
const SEGMENT_BG = '#000000'
/** `Text.mutedColor` — the ruler ticks. */
const TICK_COLOR = '#6b7180'
/** `Status.errorColor` — the latched clip indicator. */
const CLIP_COLOR = 'rgb(255, 95, 109)'
const BAND_COLORS = {
  green: 'rgb(20, 199, 56)',
  yellow: 'rgb(250, 214, 26)',
  red: 'rgb(230, 61, 51)'
} as const

type StoreState = ReturnType<typeof useStore.getState>

function paintChannel(
  ctx: CanvasRenderingContext2D,
  layout: ReturnType<typeof meterLayout>,
  ch: ChannelDisplay,
  x: number
): void {
  const active = activeSegmentCount(layout, ch.levelDb)
  for (let i = 0; i < active; i++) {
    ctx.fillStyle =
      ch.clipped && i === layout.count - 1 ? CLIP_COLOR : BAND_COLORS[bandFor(decibelsAt(layout, i))]
    ctx.fillRect(x, segmentY(layout, i), BAR_WIDTH, layout.segmentHeight)
  }
  if (ch.clipped) {
    // Latched: the top tile burns red wherever the level sits, until the tap.
    ctx.fillStyle = CLIP_COLOR
    ctx.fillRect(x, segmentY(layout, layout.count - 1), BAR_WIDTH, layout.segmentHeight)
  }
  if (ch.peakDb > FLOOR_DB && Number.isFinite(ch.peakDb)) {
    ctx.fillStyle = BAND_COLORS[bandFor(ch.peakDb)]
    ctx.fillRect(x, lineY(layout, ch.peakDb), BAR_WIDTH, 1)
  }
}

/** Full repaint — background ladder, ruler, both channels, seam. */
function drawMeter(canvas: HTMLCanvasElement | null, left: ChannelDisplay, right: ChannelDisplay): void {
  if (!canvas) return
  const height = canvas.clientHeight
  if (height <= 0) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.round(CONTENT_WIDTH * dpr)
  const h = Math.round(height * dpr)
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, CONTENT_WIDTH, height)

  const layout = meterLayout(height)
  if (layout.count <= 0) return

  // The black tile ladder under both bars (gaps show the panel through).
  ctx.fillStyle = SEGMENT_BG
  for (let i = 0; i < layout.count; i++) {
    const y = segmentY(layout, i)
    ctx.fillRect(0, y, BAR_WIDTH, layout.segmentHeight)
    ctx.fillRect(BAR_WIDTH, y, BAR_WIDTH, layout.segmentHeight)
  }
  // Ruler: a tick every 6 dB, major every 12 (`rulerMajorStepDb`).
  ctx.fillStyle = TICK_COLOR
  for (let db = CEILING_DB; db >= FLOOR_DB; db -= 6) {
    ctx.fillRect(RULER_X, lineY(layout, db), db % 12 === 0 ? 4 : 2, 0.5)
  }

  paintChannel(ctx, layout, left, 0)
  paintChannel(ctx, layout, right, BAR_WIDTH)

  // The preview-canvas-colored seam splitting the two bars, over the fills.
  ctx.fillStyle = SEGMENT_BG
  ctx.fillRect(BAR_WIDTH - 0.5, 0, 1, layout.height)
}

/**
 * The meter's sample for this tick — the gates `syncAudio` applies to `audible`,
 * with the transport running for scrubbing too (`playing || scrubbing`).
 */
function computePeaks(
  state: StoreState,
  waves: Map<string, WaveformData | null>,
  lastSrc: Map<string, number>
): { left: number; right: number } {
  const doc = state.snapshot?.doc
  if (!doc) return { left: 0, right: 0 }
  if (media.muted) return { left: 0, right: 0 }
  const timeline: Timeline | undefined =
    doc.timelines.find((t) => t.id === state.activeTimelineId) ?? doc.timelines[0]
  if (!timeline) return { left: 0, right: 0 }

  const frame = state.playhead
  const fps = timeline.fps || 30
  let left = 0
  let right = 0
  const live = new Set<string>()

  for (const track of timeline.tracks) {
    if (track.muted) continue
    for (const clip of track.clips) {
      if (clip.mediaType !== 'audio' && clip.mediaType !== 'video') continue
      if (frame < clip.startFrame || frame >= clipEnd(clip)) continue
      // `syncAudio` clamps to `el.volume`, so the meter hears exactly that gain.
      const gain = Math.min(1, Math.max(0, volumeAt(clip, frame)))
      if (!(gain > 0)) continue
      const wave = waves.get(clip.mediaRef)
      if (!wave || !wave.samplesL.length || !(wave.durationSec > 0)) continue

      const src = sourceSeconds(clip, frame, fps)
      const len = wave.samplesL.length
      const bucketOf = (sec: number): number =>
        Math.min(len - 1, Math.max(0, Math.floor((sec / wave.durationSec) * len)))
      const cur = bucketOf(src)
      // Cover the span walked since the last tick (so transients between 33 ms
      // reads aren't missed), but only for a walk — a scrub lands on a fresh bucket.
      const prev = lastSrc.get(clip.id)
      let from = cur
      if (prev !== undefined && src >= prev && src - prev <= 0.05) from = bucketOf(prev)
      lastSrc.set(clip.id, src)
      live.add(clip.id)

      let peakL = 0
      let peakR = 0
      for (let b = from; b <= cur; b++) {
        const vl = envelopeAmp(wave.samplesL[b])
        if (vl > peakL) peakL = vl
        const vr = envelopeAmp(wave.samplesR[b])
        if (vr > peakR) peakR = vr
      }
      left += peakL * gain
      right += peakR * gain
    }
  }
  for (const id of [...lastSrc.keys()]) if (!live.has(id)) lastSrc.delete(id)
  return { left, right }
}

export function AudioMeter(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const channels = useRef<{ left: ChannelState; right: ChannelState }>({
    left: newChannel(),
    right: newChannel()
  })
  /** Envelopes per media ref — `null` marks in-flight, mirroring the shared cache. */
  const waves = useRef<Map<string, WaveformData | null>>(new Map())
  /** Each clip's source position at the previous tick, for the between-ticks span. */
  const lastSrc = useRef<Map<string, number>>(new Map())
  const snapshot = useStore((s) => s.snapshot)

  // Warm the envelopes for every audio-bearing clip on any document change.
  useEffect(() => {
    const doc = snapshot?.doc
    if (!doc) return
    for (const timeline of doc.timelines) {
      for (const track of timeline.tracks) {
        for (const clip of track.clips) {
          if (clip.mediaType !== 'audio' && clip.mediaType !== 'video') continue
          if (waves.current.has(clip.mediaRef)) continue
          waves.current.set(clip.mediaRef, null)
          void ensureWaveform(clip.mediaRef).then((d) => {
            waves.current.set(clip.mediaRef, d)
          })
        }
      }
    }
  }, [snapshot])

  // The original's TimelineView(.animation(minimumInterval: 1/30)) — one interval
  // ingests while the transport runs and repaints, decay doing the rest when it stops.
  useEffect(() => {
    const step = (): void => {
      const now = performance.now() / 1000
      const state = useStore.getState()
      if (state.playing || state.scrubbing) {
        const peaks = computePeaks(state, waves.current, lastSrc.current)
        ingest(channels.current.left, peaks.left, now)
        ingest(channels.current.right, peaks.right, now)
      }
      drawMeter(
        canvasRef.current,
        display(channels.current.left, now),
        display(channels.current.right, now)
      )
    }
    step()
    const id = window.setInterval(step, REFRESH_MS)
    return () => window.clearInterval(id)
  }, [])

  return (
    <div
      className="audio-meter"
      role="img"
      aria-label={tx('Master Audio Meter')}
      title={tx('Reset Clipping Indicators')}
      onClick={() => {
        resetClipping(channels.current)
        const now = performance.now() / 1000
        drawMeter(
          canvasRef.current,
          display(channels.current.left, now),
          display(channels.current.right, now)
        )
      }}
    >
      <canvas ref={canvasRef} />
    </div>
  )
}
