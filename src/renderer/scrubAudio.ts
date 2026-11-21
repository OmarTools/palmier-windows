/**
 * Scrub audio — the audible half of a scrub, ported from `Preview/ScrubAudioEngine.swift`
 * + `ScrubAudioOutput.swift`. Dragging the preview strip or the timeline ruler (and the
 * step/skip transport keys) plays 50 ms grains of the audio under the playhead, so you can
 * find a cut by ear exactly like the original.
 *
 * Fidelity against the original (constants are its values):
 *  - 48 kHz stereo, `GRAIN_FRAMES = 2_400` (50 ms) with a `FADE_FRAMES = 144` (3 ms)
 *    linear edge fade (`edgeGain`); a reverse drag reads the grain backwards
 *    (`sample + half − 1 − i`), the tape-scrub sound; one grain at a time — a new
 *    grain interrupts the last (`scheduleBuffer(interrupts:)` in `ScrubAudioOutput`).
 *  - `WINDOW_FRAMES = 96_000` (2 s) PCM windows fetched from main through
 *    `media:audioWindow`, window starts direction-biased (`windowStartAround` =
 *    `windowStart(around:direction:)`: 0.25 s of behind-context forward, 1.75 s reverse),
 *    a whole grain must fit one window (`canServe`), LRU cache of at most 256 windows,
 *    a 0.5 s prefetch margin one step (`WINDOW − margin`) ahead, and a one-second
 *    retry backoff after a failed decode (`failedDecodeRetryDelay`). A short/empty
 *    window marks the file's end (the renderer stops asking past it).
 *  - Where the original reads ONE pre-mixed preview asset (`currentItem.asset` with its
 *    `audioMix`), this build synthesises the grain from the TIMELINE's active clips —
 *    the same clips, `volumeAt` gains and mute conditions `Preview.syncAudio` drives
 *    during playback — because the port's playback path is per-element, not one
 *    AVComposition. A fully silent position stops the output, which the original reaches
 *    via `hasAudioTracks == false`. Denoising clips blend in the baked wet file at
 *    `denoiseAmount` (`wet:`-namespaced windows fetched fire-and-forget; dry-full
 *    until a twin window covers) — `insertDenoisedTwin`'s mix in grain form.
 *  - The meter already follows a scrub from the waveform envelopes (`AudioMeterView`),
 *    so grains are not re-ingested as the original's `meter.ingest(grain)` does.
 *
 * `attachScrubAudio()` (mounted by `Preview`) subscribes to the store: a grain fires when
 * `scrubbing` is true and the playhead moves — preview strip drag and timeline ruler drag
 * both set it, mirroring `beginPlayheadScrub` — and the step/skip actions call
 * `scrubStepGrain()` for the original's `.audibleStep*` seeks. The AudioContext is created
 * on the first such event, which is a user gesture, satisfying autoplay policy.
 */
import { clipEnd, type Timeline } from '@shared/model'
import { useStore } from './store'
import { volumeAt } from './compositor'
import { media } from './media'
import { denoise, denoiseAmountOf } from './denoiseAudio'
import {
  FAILED_RETRY_MS,
  GRAIN_FRAMES,
  MAX_CACHED_WINDOWS,
  PREFETCH_MARGIN_FRAMES,
  SCRUB_SAMPLE_RATE,
  WINDOW_FRAMES,
  buildGrain,
  canServe,
  windowStartAround,
  type GrainSourceClip,
  type ScrubDirection
} from './scrubGrain'

// The pure grain half (constants, `windowStartAround`, `canServe`, `edgeGain`,
// `buildGrain`) lives in `scrubGrain.ts` so Node unit tests can import it without
// touching `window`; re-exported here for one import surface.
export * from './scrubGrain'

/** A decoded (or decoding) window entry — `ScrubAudioEngine`'s `CachedWindow`. */
interface WinEntry {
  mediaRef: string
  /** Window start in source samples at `SCRUB_SAMPLE_RATE`. */
  start: number
  /** Interleaved stereo s16 PCM. */
  samples: Int16Array
  /** Frames actually decoded (`≤ WINDOW_FRAMES`; short = end of file). */
  frames: number
  lastUsed: number
  inserted: number
}

/** One coalesced scrub request — `ScrubAudioEngine`'s `latestRequest`. */
interface ScrubRequest {
  frame: number
  dir: ScrubDirection
  seq: number
  tl: Timeline
}

/** A clip whose grain span is (or will be) covered by one window. */
interface PreparedClip extends GrainSourceClip {
  lo: number
  hi: number
  centerSample: number
  mediaRef: string
  /** The covering `WinEntry` — the grain-facing shape plus the decoded extent `prefetch` reads. */
  window: WinEntry
}

interface NeedWindow {
  mediaRef: string
  start: number
  /** Reads the baked denoise bake for the wet lane (namespaced keys, see below). */
  denoised?: boolean
}

interface GrainPlan {
  ready: PreparedClip[]
  need: NeedWindow[]
}

export interface ScrubAudioStats {
  state: 'idle' | 'scrubbing'
  /** Grains built (one per coalesced scrub step that reached the output). */
  grains: number
  /** Grains actually started on the AudioContext. */
  played: number
  /** Scrub steps that replaced a still-pending request (the original's coalescing). */
  coalesced: number
  decodeRequests: number
  decodeFailures: number
  /** Media whose decode said "no audio stream". */
  noAudioMedia: number
  /** Cached PCM windows right now (LRU, ≤ 256). */
  windows: number
  /** Of those, the `wet:`-namespaced denoise-twin windows currently cached. */
  wetWindows: number
  /** Plans that still needed a window after a decode settled (defensive counter). */
  planFailures: number
  lastFrame: number | null
  lastDirection: ScrubDirection
  lastPeak: number
  lastSources: number
  /** The AudioContext's state once one has been created (`null` before the first scrub). */
  contextState: string | null
}

/** The non-React half of the scrub: windows, grains, output. */
class ScrubAudioEngine {
  private ctx: AudioContext | null = null
  private source: AudioBufferSourceNode | null = null

  private windows = new Map<string, WinEntry>()
  private mediaKeys = new Map<string, Set<string>>()
  private inflight = new Map<string, Promise<void>>()
  private failedAt = new Map<string, number>()
  private noAudio = new Set<string>()
  private eofByRef = new Map<string, number>()
  private useCounter = 0

  private active = false
  private processing = false
  private latest: ScrubRequest | null = null
  private seq = 0
  private lastFrame: number | null = null
  private lastDirection: ScrubDirection = 'forward'

  private stats: ScrubAudioStats = {
    state: 'idle',
    grains: 0,
    played: 0,
    coalesced: 0,
    decodeRequests: 0,
    decodeFailures: 0,
    noAudioMedia: 0,
    windows: 0,
    wetWindows: 0,
    planFailures: 0,
    lastFrame: null,
    lastDirection: 'forward',
    lastPeak: 0,
    lastSources: 0,
    contextState: null
  }

  statsSnapshot(): ScrubAudioStats {
    let wetWindows = 0
    for (const key of this.windows.keys()) if (key.startsWith('wet:')) wetWindows++
    return {
      ...this.stats,
      windows: this.windows.size,
      wetWindows,
      contextState: this.ctx ? this.ctx.state : null
    }
  }

  /** `beginPlayheadScrub`'s setup: arm a scrub session and unlock the output. */
  begin(): void {
    this.active = true
    this.latest = null
    this.lastFrame = null
    this.lastDirection = 'forward'
    this.ensureOutput()
    this.stats.state = 'scrubbing'
  }

  /** `finishPlayheadScrub` / `.exact` seeks: drop the request and cut the grain. */
  stop(): void {
    this.active = false
    this.latest = null
    this.lastFrame = null
    this.lastDirection = 'forward'
    this.stopSource()
    this.stats.state = 'idle'
  }

  /** `ScrubAudioEngine.scrub(to:)` — one request per moved frame, direction derived. */
  scrub(frame: number, tl: Timeline | null): void {
    if (!tl) {
      this.latest = null
      this.stopSource()
      return
    }
    if (frame === this.lastFrame) return // `sample != lastRequestedSample`
    const dir: ScrubDirection = this.lastFrame === null || frame > this.lastFrame
      ? 'forward'
      : 'reverse'
    this.lastDirection = dir
    this.lastFrame = frame
    this.push(frame, dir, tl)
  }

  /** `seek(.audibleStep*)` — one grain with a forced direction, outside a drag. */
  step(frame: number, tl: Timeline | null, dir: ScrubDirection): void {
    if (!tl) return
    if (frame === this.lastFrame) return
    this.lastDirection = dir
    this.lastFrame = frame
    this.ensureOutput()
    this.push(frame, dir, tl)
  }

  private push(frame: number, dir: ScrubDirection, tl: Timeline): void {
    if (this.latest) this.stats.coalesced++
    this.latest = { frame, dir, seq: ++this.seq, tl }
    void this.process()
  }

  /** The decode loop: plan → fetch missing windows → replay the newest request. */
  private async process(): Promise<void> {
    if (this.processing) return
    this.processing = true
    try {
      let iterations = 0
      for (; this.latest && iterations < 12; iterations++) {
        const req = this.latest
        const plan = this.planGrain(req)
        if (plan.need.length) {
          const waits: Promise<void>[] = []
          let blocked = false
          for (const n of plan.need) {
            const p = this.requestWindow(n.mediaRef, n.start)
            if (p) waits.push(p)
            else blocked = true
          }
          // A window in failure backoff cannot land now — the request stays armed for
          // the next scrub tick (or stop() drops it), exactly like the original's
          // `lastFailedDecode` gate returning without a reader.
          if (!waits.length || blocked) break
          await Promise.all(waits)
          continue
        }
        this.latest = null
        if (plan.ready.length) this.playGrain(req, plan.ready)
        else this.stopSource() // everything under the playhead is silent
        this.prefetch(plan.ready, req)
      }
      // Only a plan that never settled is a failure; a backoff break leaves `latest`.
      if (this.latest && iterations >= 12) {
        this.stats.planFailures++
        this.latest = null
      }
    } finally {
      this.processing = false
    }
  }

  /**
   * `scrub(to:)`'s per-clip work: mirror `syncAudio`'s clip selection (audio/video,
   * in-span, track not muted, preview not muted, `volumeAt > 0`), map the grain's
   * timeline span into each clip's source samples, and either cover it from cache or
   * ask for the biased window around the clip's center.
   */
  private planGrain(req: ScrubRequest): GrainPlan {
    const tl = req.tl
    const fps = tl.fps || 30
    const frame = req.frame
    const centerSec = frame / fps
    const half = GRAIN_FRAMES / 2
    const tlLo = centerSec - half / SCRUB_SAMPLE_RATE
    const tlHi = centerSec + (half - 1) / SCRUB_SAMPLE_RATE
    const ready: PreparedClip[] = []
    const need: NeedWindow[] = []
    if (media.muted) return { ready, need }
    const seen = new Set<string>()
    for (const track of tl.tracks) {
      const trackMuted = track.muted
      for (const clip of track.clips) {
        if (clip.mediaType !== 'audio' && clip.mediaType !== 'video') continue
        if (frame < clip.startFrame || frame >= clipEnd(clip)) continue
        if (trackMuted) continue
        if (!(volumeAt(clip, frame) > 0)) continue
        const mediaRef = clip.mediaRef
        if (this.noAudio.has(mediaRef)) continue
        const speed = clip.speed || 1
        const srcAt = (t: number): number =>
          Math.max(0, (clip.trimStartFrame + (t * fps - clip.startFrame) * speed) / fps)
        const srcC = srcAt(centerSec)
        const cLo = Math.max(tlLo, clip.startFrame / fps)
        const cHi = Math.min(tlHi, clipEnd(clip) / fps)
        if (cLo >= cHi) continue // the grain misses this clip entirely
        let lo = Math.max(0, Math.round((srcC + (cLo - centerSec) * speed) * SCRUB_SAMPLE_RATE))
        let hi = Math.round((srcC + (cHi - centerSec) * speed) * SCRUB_SAMPLE_RATE)
        if (hi < lo) {
          const swap = lo
          lo = hi
          hi = swap
        }
        // A grain wider than one window can never be served (absurd speed) — drop it
        // rather than spin on decodes; the playback path skips such clips the same way.
        if (hi - lo + 1 > WINDOW_FRAMES) continue
        const eof = this.eofByRef.get(mediaRef)
        if (eof !== undefined && lo >= eof) continue // past the file: silence
        const effHi = eof !== undefined ? Math.min(hi, eof - 1) : hi
        if (effHi < lo) continue
        const centerSample = Math.round(srcC * SCRUB_SAMPLE_RATE)
        const gainAt = (t: number): number =>
          volumeAt(clip, Math.max(clip.startFrame, Math.floor(t * fps + 1e-6)))
        const win = this.findCovering(mediaRef, lo, effHi)
        if (win) {
          const prepared: PreparedClip = {
            mediaRef,
            srcC,
            speed,
            tlStart: clip.startFrame / fps,
            tlEnd: clipEnd(clip) / fps,
            gainAt,
            window: win,
            lo,
            hi,
            centerSample
          }
          // The denoise twin: `insertDenoisedTwin`'s blend, mixed into the grain by
          // `buildGrain`. Wet windows live under a `wet:` namespace (own LRU keys,
          // own EOF/noAudio), requested fire-and-forget — until one covers the span
          // the grain plays dry-full, the way playback pre-dates the original's
          // composition rebuild once a bake lands.
          const amount = denoiseAmountOf(clip)
          if (amount > 0 && denoise.pathFor(mediaRef)) {
            const wetRef = `wet:${mediaRef}`
            const wetEof = this.eofByRef.get(wetRef)
            const wEffHi = wetEof !== undefined ? Math.min(effHi, wetEof - 1) : effHi
            if (!this.noAudio.has(wetRef) && wEffHi >= lo) {
              const wetWin = this.findCovering(wetRef, lo, wEffHi)
              if (wetWin) prepared.wet = { window: wetWin, amount }
              else {
                const start = windowStartAround(centerSample, lo, hi, req.dir)
                void this.requestWindow(mediaRef, start, true)
              }
            }
          }
          ready.push(prepared)
        } else {
          const start = windowStartAround(centerSample, lo, hi, req.dir)
          const key = `${mediaRef}#${start}`
          if (!seen.has(key)) {
            seen.add(key)
            need.push({ mediaRef, start })
          }
        }
      }
    }
    return { ready, need }
  }

  /** `cachedWindow(where:touch:)` — most recently inserted covering window, LRU-touched. */
  private findCovering(mediaRef: string, lo: number, effHi: number): WinEntry | null {
    const keys = this.mediaKeys.get(mediaRef)
    if (!keys) return null
    let best: WinEntry | null = null
    for (const key of keys) {
      const e = this.windows.get(key)
      if (!e) continue
      if (!canServe(lo, effHi, e.start, e.frames)) continue
      if (!best || e.inserted > best.inserted) best = e
    }
    if (best) best.lastUsed = ++this.useCounter
    return best
  }

  /**
   * `requestWindow(around:direction:)` — fetch one window from main, deduped per key,
   * one second of backoff after a transient failure, permanent `noAudio` remembered.
   * Resolves with the cache updated (success or not); `null` means "cannot try now".
   */
  private requestWindow(mediaRef: string, start: number, denoised = false): Promise<void> | null {
    // The wet lane reads the baked file under a `wet:` namespace, so its LRU keys,
    // EOF and noAudio never collide with the source lane's (and a source ref can
    // never resolve to a wet window by accident).
    const nsRef = denoised ? `wet:${mediaRef}` : mediaRef
    const key = `${nsRef}#${start}`
    const inflight = this.inflight.get(key)
    if (inflight) return inflight
    if (this.noAudio.has(nsRef)) return Promise.resolve()
    const failedAt = this.failedAt.get(key)
    if (failedAt !== undefined && Date.now() - failedAt < FAILED_RETRY_MS) return null
    const pending = (async () => {
      this.stats.decodeRequests++
      const res = await window.palmier.audioWindow(
        mediaRef,
        start / SCRUB_SAMPLE_RATE,
        WINDOW_FRAMES / SCRUB_SAMPLE_RATE,
        denoised
      )
      if (res && 'samples' in res) {
        const frames = res.samples.length >> 1
        this.failedAt.delete(key)
        // A window shorter than requested means the file ends inside it.
        if (frames < WINDOW_FRAMES) this.setEof(nsRef, start + frames)
        this.insertWindow(nsRef, start, res.samples, frames)
      } else if (res && res.noAudio) {
        this.noAudio.add(nsRef)
        this.stats.noAudioMedia = this.noAudio.size
      } else {
        this.failedAt.set(key, Date.now())
        this.stats.decodeFailures++
      }
    })()
    const tracked = pending
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.inflight.delete(key)
      })
    this.inflight.set(key, tracked)
    return tracked
  }

  private setEof(mediaRef: string, sample: number): void {
    const prev = this.eofByRef.get(mediaRef)
    if (prev === undefined || sample < prev) this.eofByRef.set(mediaRef, sample)
  }

  /** `insert(_:)` — keyed upsert with the LRU cap. */
  private insertWindow(mediaRef: string, start: number, samples: Int16Array, frames: number): void {
    const key = `${mediaRef}#${start}`
    const use = ++this.useCounter
    this.windows.set(key, { mediaRef, start, samples, frames, lastUsed: use, inserted: use })
    let keys = this.mediaKeys.get(mediaRef)
    if (!keys) {
      keys = new Set<string>()
      this.mediaKeys.set(mediaRef, keys)
    }
    keys.add(key)
    if (this.windows.size > MAX_CACHED_WINDOWS) {
      let evict: string | null = null
      let evictUse = Number.POSITIVE_INFINITY
      for (const [k, e] of this.windows) {
        if (e.lastUsed < evictUse) {
          evictUse = e.lastUsed
          evict = k
        }
      }
      if (evict) {
        this.windows.delete(evict)
        const at = evict.indexOf('#')
        this.mediaKeys.get(evict.slice(0, at))?.delete(evict)
      }
    }
    this.stats.windows = this.windows.size
  }

  /** `prefetchIfNeeded` — one window step ahead when the playhead nears the edge. */
  private prefetch(ready: PreparedClip[], req: ScrubRequest): void {
    if (this.inflight.size > 0) return // `guard decodeTask == nil`
    const dirSign = req.dir === 'forward' ? 1 : -1
    const step = (WINDOW_FRAMES - PREFETCH_MARGIN_FRAMES) * dirSign
    for (const clip of ready) {
      const winEnd = clip.window.start + clip.window.frames
      const nearEdge = req.dir === 'forward'
        ? clip.centerSample + PREFETCH_MARGIN_FRAMES >= winEnd
        : clip.centerSample - PREFETCH_MARGIN_FRAMES <= clip.window.start
      if (!nearEdge) continue
      const nextCenter = clip.centerSample + Math.round(step * clip.speed)
      const nextLo = clip.lo + Math.round(step * clip.speed)
      const nextHi = clip.hi + Math.round(step * clip.speed)
      if (nextCenter < 0 || nextLo < 0) continue
      const eof = this.eofByRef.get(clip.mediaRef)
      if (eof !== undefined && nextLo >= eof) continue
      if (this.findCovering(clip.mediaRef, nextLo, eof !== undefined ? Math.min(nextHi, eof - 1) : nextHi)) continue
      const start = windowStartAround(nextCenter, nextLo, nextHi, req.dir)
      void this.requestWindow(clip.mediaRef, start)
    }
  }

  /** `play(request:from:)` — build the grain, interrupt the previous source, start. */
  private playGrain(req: ScrubRequest, clips: PreparedClip[]): void {
    const fps = req.tl.fps || 30
    const grain = buildGrain(req.frame / fps, req.dir, clips)
    this.stats.grains++
    this.stats.lastFrame = req.frame
    this.stats.lastDirection = req.dir
    this.stats.lastPeak = grain ? grain.peak : 0
    this.stats.lastSources = grain ? grain.sources : 0
    if (!grain) return
    const ctx = this.ctx
    if (!ctx) return
    let buffer: AudioBuffer
    try {
      buffer = ctx.createBuffer(2, GRAIN_FRAMES, SCRUB_SAMPLE_RATE)
      buffer.copyToChannel(grain.left, 0)
      buffer.copyToChannel(grain.right, 1)
    } catch {
      return
    }
    this.stopSource()
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(ctx.destination)
    try {
      source.start()
    } catch {
      return
    }
    this.source = source
    this.stats.played++
  }

  /** `ScrubAudioOutput.scheduleBuffer(interrupts:)` — exactly one grain sounds. */
  private stopSource(): void {
    const source = this.source
    this.source = null
    if (!source) return
    try {
      source.stop()
    } catch {
      /* already ended */
    }
    try {
      source.disconnect()
    } catch {
      /* already gone */
    }
  }

  /** Created lazily on the first scrub gesture (the pointer/keyboard activation). */
  private ensureOutput(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined)
      return
    }
    if (typeof AudioContext === 'undefined') return
    try {
      this.ctx = new AudioContext({ sampleRate: SCRUB_SAMPLE_RATE })
    } catch {
      try {
        this.ctx = new AudioContext()
      } catch {
        this.ctx = null
        return
      }
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined)
  }
}

const engine = new ScrubAudioEngine()

/** The active editor timeline, read without a hook (the subscription's payload). */
function timelineOf(state: ReturnType<typeof useStore.getState>): Timeline | null {
  const doc = state.snapshot?.doc
  if (!doc) return null
  return doc.timelines.find((t) => t.id === state.activeTimelineId) ?? doc.timelines[0] ?? null
}

/**
 * `EditorViewModel.stepForward/stepBackward/skipForward/skipBackward` — the transport
 * steps are audible in the original (`.audibleStepForward/.audibleStepBackward`): one
 * grain in the travel direction, forced (not derived from the last drag).
 */
export function scrubStepGrain(frame: number, delta: number): void {
  engine.step(frame, timelineOf(useStore.getState()), delta >= 0 ? 'forward' : 'reverse')
}

/**
 * Mount the scrub-audio listener (called once by `Preview`) and expose the stats hook
 * `window.__palmierScrub` the e2e probes read — grains are inaudible to a probe, so the
 * engine reports what it decoded and played.
 */
export function attachScrubAudio(): () => void {
  if (typeof window === 'undefined') return () => undefined
  const unsub = useStore.subscribe((state, prev) => {
    if (state.scrubbing) {
      if (!prev.scrubbing) engine.begin()
      if (state.playhead !== prev.playhead) engine.scrub(state.playhead, timelineOf(state))
    } else if (prev.scrubbing) {
      engine.stop()
    }
  })
  ;(window as Window & { __palmierScrub?: { stats: () => ScrubAudioStats } }).__palmierScrub = {
    stats: () => engine.statsSnapshot()
  }
  return unsub
}
