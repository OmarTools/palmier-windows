/**
 * Timeline clip visuals — `ClipRenderer`'s body content ported to DOM/Canvas:
 *
 *  - video clips: a filmstrip of frame thumbnails (`drawThumbnailStrip`)
 *  - image clips: the source image tiled across the body (`drawTiledImage`)
 *  - audio clips: a dense waveform with the dead-air wash (`drawWaveform`)
 *
 * Data arrives lazily per rendered clip (the original precomputes at import —
 * README deviation), cached for the session:
 *
 *  - waveform + dead-air runs come from main through `media:waveform` (ffmpeg
 *    envelope + energy-VAD runs; the renderer windows the runs per clip the way
 *    `SilenceRemovalPlanner.visibleRemovableRanges` does, so trim drags are pure)
 *  - filmstrip thumbnails are pulled on dedicated hidden `<video>` elements —
 *    separate from `MediaSources`, exactly as the original's AVAssetImageGenerator
 *    is separate from its players, so preview playback and MarkerBrowser never
 *    fight for the element
 *  - image tiles are a CSS background of the `palmier://` URL: the original
 *    resizes a 120px thumbnail to the strip, which is the same pixels at that height
 *
 * Not in this build (README): the volume rubber band + fade wedges/handles,
 * opacity fades, keyframe markers, beat ticks, speaker tint and the multicam
 * angle chip.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { WaveformData } from '@shared/api'
import type { Clip, MulticamGroup, MulticamMember, Timeline } from '@shared/model'
import { volumeAt } from './compositor'
import { media } from './media'
import { formatTimecode } from './timecode'
import { ensureWaveform } from './waveforms'

/** `ClipRenderer` body geometry gates (AppTheme.ComponentSize). */
const COMPACT_MIN_WIDTH = 8 // timelineClipBorderMinWidth — solid fill only below this
const STRIP_MIN = 4 // drawThumbnailStrip / drawTiledImage require > 4×4
const WAVE_MIN = 2 // drawWaveform requires > 2×2
const LABEL_MIN_WIDTH = 56 // timelineClipLabelMinWidth (unselected)
const DETAIL_MIN_WIDTH = 32 // timelineClipDetailMinWidth (selected / detail chrome)
const MAX_TILES = 200 // ClipRenderer.tileImage's own cap

/** `ClipRenderer.showsLabel` — the label bar is gated on clip width. */
export function showsClipLabel(width: number, selected: boolean): boolean {
  return width >= (selected ? DETAIL_MIN_WIDTH : LABEL_MIN_WIDTH)
}

export const CLIP_DETAIL_MIN_WIDTH = DETAIL_MIN_WIDTH

/** `ClipRenderer.formatClipDuration` — `HH:MM:SS:FF` with the hour prefix dropped under an hour. */
export function clipDurationText(frame: number, fps: number): string {
  const full = formatTimecode(frame, fps)
  if (!(fps > 0) || Math.abs(frame) >= fps * 3600) return full
  return full.startsWith('-') ? `-${full.slice(4)}` : full.slice(3)
}

/** `VolumeScale.dbFromLinear` — dB over the −60…15 window. */
function dbFromLinear(linear: number): number {
  if (!(linear > 0)) return -60
  return Math.min(15, Math.max(-60, 20 * Math.log10(linear)))
}

/** `ClipRenderer`'s source geometry, from `analysis/silence.ts`'s convention. */
function sourceFramesConsumed(clip: Clip): number {
  return Math.round(clip.durationFrames * Math.max(0, clip.speed))
}

// ---------------------------------------------------------------------------
// waveform (main → renderer, media level) — the cache lives in `waveforms.ts`,
// shared with the audio meter so one IPC round-trip serves both
// ---------------------------------------------------------------------------

function useWaveform(mediaRef: string): WaveformData | null {
  const [data, setData] = useState<WaveformData | null>(null)
  useEffect(() => {
    let live = true
    setData(null)
    void ensureWaveform(mediaRef).then((d) => {
      if (live) setData(d)
    })
    return () => {
      live = false
    }
  }, [mediaRef])
  return data
}

/**
 * `SilenceRemovalPlanner.visibleRemovableCellRanges` windowing, in source seconds:
 * a whole-file run that touches the clip's visible window within `edgePadSec` snaps
 * to that edge (no sliver), then everything clamps to the window.
 */
function windowDeadAir(
  runs: ReadonlyArray<[number, number]>,
  visLo: number,
  visHi: number,
  edgePadSec: number
): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const [rLo, rHi] of runs) {
    if (!(rHi > visLo && rLo < visHi)) continue
    let lo = rLo
    let hi = rHi
    if (rLo <= visLo + edgePadSec) lo = visLo
    if (rHi >= visHi - edgePadSec) hi = visHi
    lo = Math.max(lo, visLo)
    hi = Math.min(hi, visHi)
    if (lo < hi) out.push([lo, hi])
  }
  return out
}

// ---------------------------------------------------------------------------
// measured body box (`.tl-clip-viz`'s client box — borders, zoom, row drags included)
// ---------------------------------------------------------------------------

function useBox(): [RefObject<HTMLDivElement>, { w: number; h: number }] {
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = (): void => {
      const w = el.clientWidth
      const h = el.clientHeight
      setBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, box]
}

// ---------------------------------------------------------------------------
// audio clips — waveform + dead-air wash
// ---------------------------------------------------------------------------

function ClipWaveform({ clip, fps }: { clip: Clip; fps: number }): JSX.Element {
  const [ref, box] = useBox()
  const wave = useWaveform(clip.mediaRef)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const bodyW = box.w
    const bodyH = box.h
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.max(1, Math.round(bodyW * dpr))
    canvas.height = Math.max(1, Math.round(bodyH * dpr))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, bodyW, bodyH)
    if (bodyW <= WAVE_MIN || bodyH <= WAVE_MIN) return
    if (!wave || !wave.samples.length || !(wave.durationSec > 0)) return

    const barCount = Math.floor(bodyW)
    if (barCount <= 0) return

    const consumed = sourceFramesConsumed(clip)
    const startSec = clip.trimStartFrame / fps
    const endSec = (clip.trimStartFrame + consumed) / fps
    const count = wave.samples.length
    const sampleStart = Math.max(0, Math.min(count, Math.floor((startSec / wave.durationSec) * count)))
    const sampleEnd = Math.max(sampleStart, Math.min(count, Math.floor((endSec / wave.durationSec) * count)))
    if (sampleEnd <= sampleStart) return
    const visCount = sampleEnd - sampleStart

    // Timeline frames per bar — drives the per-bar volume read the way Swift's
    // `frameStep = duration / barCount` does.
    const frameStep = Math.max(1, clip.durationFrames) / barCount
    const needsPerBarVolume = !!(clip.volumeTrack?.keyframes.length) || clip.fadeInFrames > 0 || clip.fadeOutFrames > 0
    const staticShift = dbFromLinear(clip.volume) / 50
    const deadAir = windowDeadAir(wave.deadAir, startSec, endSec, wave.edgePadSec)

    // `themeForegroundColor` on a dark audio fill → white, at `Opacity.high`.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.7)'
    const span = endSec - startSec
    let cursor = 0
    const washes: number[] = []
    for (let i = 0; i < barCount; i++) {
      // Peak-detect (min, since 0 = loud) over the bar's sample range so zero
      // crossings don't flatten loud audio.
      const sStart = sampleStart + Math.floor((i * visCount) / barCount)
      const sEnd = Math.max(sStart + 1, sampleStart + Math.floor(((i + 1) * visCount) / barCount))
      let loudest = 1
      const hi = Math.min(sEnd, sampleEnd)
      for (let j = sStart; j < hi; j++) {
        const s = wave.samples[j]
        if (s < loudest) loudest = s
      }
      // Samples are dB-normalized over 50 dB, so volume shifts the dB axis (not multiplies).
      let dbShift = staticShift
      if (needsPerBarVolume) {
        dbShift = dbFromLinear(volumeAt(clip, clip.startFrame + i * frameStep)) / 50
      }
      const amplitude = Math.min(1, Math.max(0, 1 - loudest + dbShift))
      const barH = Math.max(1, amplitude * (bodyH - 2))
      // Bottom-anchored: `barY = drawRect.maxY - barHeight - 1`.
      ctx.fillRect(i, bodyH - barH - 1, 1, barH)

      if (cursor < deadAir.length) {
        const m0 = startSec + (i * span) / barCount
        const m1 = startSec + ((i + 1) * span) / barCount
        while (cursor < deadAir.length && deadAir[cursor][1] <= m0) cursor += 1
        if (cursor < deadAir.length && deadAir[cursor][0] < m1) washes.push(i)
      }
    }
    if (washes.length) {
      // `AppTheme.Status.error` at `Opacity.medium`, full body height, over the bars.
      ctx.fillStyle = 'rgba(255, 95, 109, 0.35)'
      for (const x of washes) ctx.fillRect(x, 0, 1, bodyH)
    }
  }, [wave, clip, fps, box.w, box.h])

  return (
    <div className="tl-clip-viz" ref={ref}>
      <canvas ref={canvasRef} className="tl-wave" />
    </div>
  )
}

// ---------------------------------------------------------------------------
// video clips — filmstrip (dedicated element per asset, progressive tiles)
// ---------------------------------------------------------------------------

interface FilmstripData {
  /** Seconds between thumbnails — `MediaVisualCache.videoThumbnailTimes`. */
  spacing: number
  thumbW: number
  thumbH: number
  /** Data URLs, oldest first; grows progressively while extraction runs. */
  thumbs: string[]
  done: boolean
}

const filmCache = new Map<string, FilmstripData>()
const filmLoads = new Map<string, Promise<void>>()
const filmSubs = new Map<string, Set<() => void>>()

function notifyFilm(mediaRef: string): void {
  const subs = filmSubs.get(mediaRef)
  if (!subs) return
  for (const cb of subs) cb()
}

function subscribeFilm(mediaRef: string, cb: () => void): () => void {
  let subs = filmSubs.get(mediaRef)
  if (!subs) {
    subs = new Set()
    filmSubs.set(mediaRef, subs)
  }
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}

/** Seek and verify the landing — the same discipline as `MediaSources.seek`, but never
 *  in `live` mode: these elements only ever thumbnail. One bounded retry follows. */
function seekElement(video: HTMLVideoElement, t: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (video.readyState < 2) {
      resolve(false)
      return
    }
    if (Math.abs(video.currentTime - t) < 1 / 240) {
      resolve(true)
      return
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      resolve(ok)
    }
    const onSeeked = (): void => finish(video.readyState >= 2 && Math.abs(video.currentTime - t) < 1 / 12)
    const onError = (): void => finish(false)
    timer = setTimeout(() => finish(false), 3500)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('error', onError)
    video.currentTime = t
  })
}

/**
 * `MediaVisualCache.generateVideoThumbnails` — one thumbnail every 1s under ten
 * seconds of source, every 2s after, capped at the original's 120×68 box.
 * Thumbnails publish progressively ("long videos fill in instead of appearing at
 * the end"); a total failure drops the cache entry so the next mount retries.
 */
function ensureFilmstrip(mediaRef: string): void {
  if (filmLoads.has(mediaRef)) return
  const existing = filmCache.get(mediaRef)
  if (existing?.done) return

  const load = (async () => {
    const url = await media.url(mediaRef)
    if (!url) throw new Error('no media url')
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.crossOrigin = 'anonymous'
    video.src = url
    try {
      await new Promise<void>((resolve) => {
        if (video.readyState >= 1) {
          resolve()
          return
        }
        const done = (): void => {
          video.removeEventListener('loadedmetadata', done)
          video.removeEventListener('error', done)
          resolve()
        }
        video.addEventListener('loadedmetadata', done)
        video.addEventListener('error', done)
        setTimeout(done, 5000)
      })
      const duration = video.duration
      const natW = video.videoWidth
      const natH = video.videoHeight
      if (!Number.isFinite(duration) || !(duration > 0) || natW <= 0 || natH <= 0) throw new Error('no video track')

      // First frame on screen before the loop starts seeking.
      await new Promise<void>((resolve) => {
        if (video.readyState >= 2) {
          resolve()
          return
        }
        const done = (): void => {
          video.removeEventListener('loadeddata', done)
          video.removeEventListener('error', done)
          resolve()
        }
        video.addEventListener('loadeddata', done)
        video.addEventListener('error', done)
        setTimeout(done, 5000)
      })

      const spacing = duration < 10 ? 1 : 2
      const times: number[] = []
      for (let t = 0; t < duration; t += spacing) times.push(t)
      // `AVAssetImageGenerator.maximumSize = 120×68` — a bounding box, aspect kept.
      const scale = Math.min(120 / natW, 68 / natH, 1)
      const thumbW = Math.max(1, Math.round(natW * scale))
      const thumbH = Math.max(1, Math.round(natH * scale))
      const canvas = document.createElement('canvas')
      canvas.width = thumbW
      canvas.height = thumbH
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('no 2d context')

      const data: FilmstripData = { spacing, thumbW, thumbH, thumbs: [], done: false }
      filmCache.set(mediaRef, data)
      notifyFilm(mediaRef)

      for (const t of times) {
        let landed = await seekElement(video, t)
        if (!landed) landed = await seekElement(video, t)
        if (!landed) break
        ctx.drawImage(video, 0, 0, thumbW, thumbH)
        data.thumbs.push(canvas.toDataURL('image/jpeg', 0.78))
        notifyFilm(mediaRef)
      }
      data.done = true
      if (!data.thumbs.length) filmCache.delete(mediaRef)
    } finally {
      // Release the decoder and the Range connection; a retry remakes its own element.
      video.pause()
      video.removeAttribute('src')
      try {
        video.load()
      } catch {
        /* detached already */
      }
    }
  })()
    .catch(() => {
      /* partial strips stay; an empty one is dropped for the next mount to retry */
    })
    .finally(() => {
      filmLoads.delete(mediaRef)
      notifyFilm(mediaRef)
    })
  filmLoads.set(mediaRef, load)
}

function useFilmstrip(mediaRef: string): FilmstripData | null {
  const [data, setData] = useState<FilmstripData | null>(() => filmCache.get(mediaRef) ?? null)
  useEffect(() => {
    setData(filmCache.get(mediaRef) ?? null)
    ensureFilmstrip(mediaRef)
    return subscribeFilm(mediaRef, () => setData(filmCache.get(mediaRef) ?? null))
  }, [mediaRef])
  return data
}

function ClipFilmstrip({ clip, fps }: { clip: Clip; fps: number }): JSX.Element {
  const [ref, box] = useBox()
  const data = useFilmstrip(clip.mediaRef)

  const tiles: JSX.Element[] = []
  if (data && data.thumbs.length && box.w > STRIP_MIN && box.h > STRIP_MIN) {
    const aspect = data.thumbW / data.thumbH
    const tileW = Math.max(1, box.h * aspect)
    const startSec = clip.trimStartFrame / fps
    const durSec = sourceFramesConsumed(clip) / fps
    const spacing = data.spacing
    const maxCoveredSec = (data.thumbs.length - 1) * spacing + spacing
    for (let k = 0, x = 0; x < box.w && k < MAX_TILES; k++, x += tileW) {
      const timeSec = startSec + (x / box.w) * durSec
      if (timeSec > maxCoveredSec) break
      // Uniform spacing → the nearest thumbnail is an index away. Tails that have
      // not been extracted yet stay empty (Swift: "unfilled tiles remain empty").
      const index = Math.round(timeSec / spacing)
      if (index < 0 || index >= data.thumbs.length) break
      tiles.push(
        <img
          key={k}
          src={data.thumbs[index]}
          alt=""
          draggable={false}
          style={{ left: `${x}px`, width: `${tileW}px` }}
        />
      )
    }
  }

  return (
    <div className="tl-clip-viz" ref={ref}>
      <div className="tl-filmstrip">{tiles}</div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// image clips — the source tiled across the body
// ---------------------------------------------------------------------------

function ClipImageTiles({ clip }: { clip: Clip }): JSX.Element {
  const [ref, box] = useBox()
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void media
      .url(clip.mediaRef)
      .then((u) => {
        if (live) setUrl(u)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [clip.mediaRef])

  const tiles = url && box.w > STRIP_MIN && box.h > STRIP_MIN
  return (
    <div className="tl-clip-viz" ref={ref}>
      {tiles ? (
        <div className="tl-imgtiles" style={{ backgroundImage: `url("${url}")` }} />
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// dispatcher
// ---------------------------------------------------------------------------

export interface ClipVisualProps {
  clip: Clip
  fps: number
  /** The clip's rendered width — `usesCompactRendering` gates the body below 8px. */
  width: number
}

/** The clip's body content, mounted under the 16px label bar (or null when there is none). */
export function ClipVisual({ clip, fps, width }: ClipVisualProps): JSX.Element | null {
  if (width < COMPACT_MIN_WIDTH) return null
  switch (clip.mediaType) {
    case 'audio':
      return <ClipWaveform clip={clip} fps={fps} />
    case 'video':
      return <ClipFilmstrip clip={clip} fps={fps} />
    case 'image':
      return <ClipImageTiles clip={clip} />
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// out-of-sync offset badge
// ---------------------------------------------------------------------------

/**
 * `EditorViewModel.linkGroupOffsets()` — out-of-sync frame offsets per clip id;
 * in-sync and unlinked clips are absent. Link groups plus multicam angle clusters
 * (the multicam *mic* path from `DeadAirMaskResolver` has no renderer role here).
 */
export function linkGroupOffsets(
  timeline: Timeline | null | undefined,
  multicamGroups: MulticamGroup[] | undefined
): Map<string, number> {
  const out = new Map<string, number>()
  if (!timeline) return out
  const fps = timeline.fps || 30

  const membersByGroup = new Map<string, Map<string, MulticamMember>>()
  for (const group of multicamGroups ?? []) {
    const byRef = new Map<string, MulticamMember>()
    for (const member of group.members) byRef.set(member.mediaRef, member)
    membersByGroup.set(group.id, byRef)
  }

  const byGroup = new Map<string, Array<{ id: string; start: number }>>()
  const mcByGroup = new Map<string, Array<{ id: string; start: number; lo: number; hi: number }>>()
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      const member = clip.multicamGroupId
        ? membersByGroup.get(clip.multicamGroupId)?.get(clip.mediaRef)
        : undefined
      if (clip.multicamGroupId && member) {
        const list = mcByGroup.get(clip.multicamGroupId) ?? []
        list.push({
          id: clip.id,
          // `MulticamSource.Member.anchorFrame(of:fps:)`
          start: clip.startFrame - clip.trimStartFrame - Math.round(member.sync.offsetSeconds * fps),
          lo: clip.startFrame,
          hi: clip.startFrame + clip.durationFrames
        })
        mcByGroup.set(clip.multicamGroupId, list)
      }
      if (!clip.linkGroupId) continue
      const list = byGroup.get(clip.linkGroupId) ?? []
      list.push({ id: clip.id, start: clip.startFrame - clip.trimStartFrame })
      byGroup.set(clip.linkGroupId, list)
    }
  }

  const offsetsOf = (entries: Array<{ id: string; start: number }>): void => {
    if (entries.length <= 1) return
    let ref = Number.POSITIVE_INFINITY
    for (const e of entries) if (e.start < ref) ref = e.start
    for (const e of entries) if (e.start !== ref) out.set(e.id, e.start - ref)
  }
  for (const entries of byGroup.values()) offsetsOf(entries)

  for (const entries of mcByGroup.values()) {
    if (entries.length <= 1) continue
    // Timeline ranges that overlap form one sync cluster — Swift sorts by
    // range.lowerBound and flushes when a range starts past the cluster's end.
    const sorted = [...entries].sort((a, b) => a.lo - b.lo)
    let cluster: typeof entries = []
    let clusterEnd = Number.NEGATIVE_INFINITY
    const flush = (): void => {
      offsetsOf(cluster)
      cluster = []
    }
    for (const entry of sorted) {
      if (entry.lo >= clusterEnd) flush()
      cluster.push(entry)
      clusterEnd = Math.max(clusterEnd, entry.hi)
    }
    flush()
  }
  return out
}
