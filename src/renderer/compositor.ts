/**
 * Frame compositor — port of `Compositing/FrameRenderer.swift`.
 *
 * Per layer: source raster → crop → effects (source-pixel space) → edge rounding →
 * transform → opacity, stacked bottom→top with track 0 on top. Text clips run their
 * own path (raster → fill mode → rotation → opacity) exactly like `composedTextLayer`.
 *
 * The same code serves the on-screen preview and the `render:frame` round-trip that
 * backs `inspect_timeline`, `capture_frame` and `inspect_color`.
 */
import type { Clip, Crop, ProjectFile, Timeline, Track, Transform, RGBA, BlendMode, ClipTransition } from '@shared/model'
import { clipEnd, defaultCrop, defaultTransform } from '@shared/model'
import { hasTilt } from '@shared/tilt'
import { media } from './media'
import { applyEffects } from './grade'
import { rasterizeText } from './text'
import { drawTiltedLayer } from './tilt'

export interface CompositeOptions {
  doc: ProjectFile
  timeline: Timeline
  frame: number
  ctx: CanvasRenderingContext2D
  outW: number
  outH: number
  includeText?: boolean
  /** Draw only this clip's layer, fitted into the output (no transform/blend). */
  clipId?: string
  /** Draw a rule-of-thirds grid. */
  grid?: boolean
  /** Guard against pathological nesting. */
  depth?: number
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
const smoothstep = (t: number): number => t * t * (3 - 2 * t)

const COMPOSITE: Record<BlendMode, GlobalCompositeOperation> = {
  normal: 'source-over',
  darken: 'darken',
  multiply: 'multiply',
  colorBurn: 'color-burn',
  lighten: 'lighten',
  screen: 'screen',
  colorDodge: 'color-dodge',
  overlay: 'overlay',
  softLight: 'soft-light',
  hardLight: 'hard-light',
  difference: 'difference',
  exclusion: 'exclusion',
  hue: 'hue',
  saturation: 'saturation',
  color: 'color',
  luminosity: 'luminosity'
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w))
  c.height = Math.max(1, Math.round(h))
  return c
}

// ---------------------------------------------------------------------------
// sampled clip state
// ---------------------------------------------------------------------------

function samplePairTrack(
  track: { keyframes: { frame: number; value: { a: number; b: number }; interpolationOut: string }[] },
  rel: number,
  fallback: { a: number; b: number }
): { a: number; b: number } {
  const kfs = track.keyframes
  if (!kfs.length) return fallback
  if (kfs.length === 1) return kfs[0].value
  if (rel <= kfs[0].frame) return kfs[0].value
  const last = kfs[kfs.length - 1]
  if (rel >= last.frame) return last.value
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]
    const b = kfs[i + 1]
    if (rel >= a.frame && rel <= b.frame) {
      const span = b.frame - a.frame
      const t = span <= 0 ? 0 : (rel - a.frame) / span
      const eased = a.interpolationOut === 'smooth' ? smoothstep(t) : a.interpolationOut === 'hold' ? 0 : t
      return { a: a.value.a + (b.value.a - a.value.a) * eased, b: a.value.b + (b.value.b - a.value.b) * eased }
    }
  }
  return last.value
}

/** Exported for `keyframes.valueAt`, so a stamped number is sampled exactly as the preview draws it. */
export function sampleNumberTrack(
  track: { keyframes: { frame: number; value: number; interpolationOut: string }[] } | undefined,
  rel: number,
  fallback: number
): number {
  if (!track?.keyframes.length) return fallback
  const kfs = track.keyframes
  if (kfs.length === 1) return kfs[0].value
  if (rel <= kfs[0].frame) return kfs[0].value
  const last = kfs[kfs.length - 1]
  if (rel >= last.frame) return last.value
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]
    const b = kfs[i + 1]
    if (rel >= a.frame && rel <= b.frame) {
      const span = b.frame - a.frame
      const t = span <= 0 ? 0 : (rel - a.frame) / span
      const eased = a.interpolationOut === 'smooth' ? smoothstep(t) : a.interpolationOut === 'hold' ? 0 : t
      return a.value + (b.value - a.value) * eased
    }
  }
  return last.value
}

/** `Clip.transformAt` */
export function transformAt(clip: Clip, frame: number): Transform {
  const rel = frame - clip.startFrame
  const base = clip.transform ?? defaultTransform()
  let width = base.width
  let height = base.height
  if (clip.scaleTrack?.keyframes?.length) {
    const s = samplePairTrack(clip.scaleTrack, rel, { a: base.width, b: base.height })
    width = s.a
    height = s.b
  }
  let centerX = base.centerX
  let centerY = base.centerY
  if (clip.positionTrack?.keyframes?.length) {
    const p = samplePairTrack(clip.positionTrack, rel, { a: base.centerX - width / 2, b: base.centerY - height / 2 })
    centerX = p.a + width / 2
    centerY = p.b + height / 2
  } else {
    centerX = base.centerX
    centerY = base.centerY
  }
  return {
    ...base,
    centerX,
    centerY,
    width,
    height,
    rotation: sampleNumberTrack(clip.rotationTrack, rel, base.rotation)
  }
}

/** `Clip.cropAt` */
export function cropAt(clip: Clip, frame: number): Crop {
  const rel = frame - clip.startFrame
  if (!clip.cropTrack?.keyframes?.length) return clip.crop ?? defaultCrop()
  const kfs = clip.cropTrack.keyframes
  if (kfs.length === 1) return kfs[0].value
  if (rel <= kfs[0].frame) return kfs[0].value
  const last = kfs[kfs.length - 1]
  if (rel >= last.frame) return last.value
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]
    const b = kfs[i + 1]
    if (rel >= a.frame && rel <= b.frame) {
      const span = b.frame - a.frame
      const t = span <= 0 ? 0 : (rel - a.frame) / span
      const eased = a.interpolationOut === 'smooth' ? smoothstep(t) : a.interpolationOut === 'hold' ? 0 : t
      const mix = (x: number, y: number): number => x + (y - x) * eased
      return { left: mix(a.value.left, b.value.left), top: mix(a.value.top, b.value.top), right: mix(a.value.right, b.value.right), bottom: mix(a.value.bottom, b.value.bottom) }
    }
  }
  return last.value
}

/** `Clip.fadeMultiplier` */
export function fadeMultiplier(clip: Clip, frame: number, inOriginFrame = clip.startFrame): number {
  const rel = frame - clip.startFrame
  if (frame < inOriginFrame || rel > clip.durationFrames) return 0
  let inMul = 1
  if (clip.fadeInFrames > 0) {
    // `inOriginFrame` is the first frame the clip is visible at: normally startFrame, but
    // a transition draws it earlier out of its head handle and the fade has to start with
    // it there, or it would restart from zero mid-dissolve.
    const t = Math.min(1, Math.max(0, (frame - inOriginFrame) / clip.fadeInFrames))
    inMul = clip.fadeInInterpolation === 'smooth' ? smoothstep(t) : t
  }
  let outMul = 1
  if (clip.fadeOutFrames > 0) {
    const t = Math.min(1, (clip.durationFrames - rel) / clip.fadeOutFrames)
    outMul = clip.fadeOutInterpolation === 'smooth' ? smoothstep(t) : t
  }
  return Math.min(inMul, outMul)
}

/** `Clip.opacityAt` */
export function opacityAt(clip: Clip, frame: number, inOriginFrame = clip.startFrame): number {
  const rel = frame - clip.startFrame
  const base = clamp01(sampleNumberTrack(clip.opacityTrack, rel, clip.opacity ?? 1))
  if (clip.mediaType === 'audio') return base
  if (!clip.fadeInFrames && !clip.fadeOutFrames) return base
  return clamp01(base * fadeMultiplier(clip, frame, inOriginFrame))
}

const isIdentityCrop = (c: Crop): boolean =>
  !c.left && !c.top && !c.right && !c.bottom

/** `Clip.volumeAt` — linear gain at `frame`, including fade envelopes. */
export function volumeAt(clip: Clip, frame: number): number {
  const rel = frame - clip.startFrame
  const kf = sampleNumberTrack(clip.volumeTrack, rel, 0)
  const gain = clip.volumeTrack?.keyframes?.length ? Math.pow(10, kf / 20) : 1
  return Math.max(0, (clip.volume ?? 1) * gain * fadeMultiplier(clip, frame))
}

// ---------------------------------------------------------------------------
// source rasters
// ---------------------------------------------------------------------------

interface SourceRaster {
  canvas: HTMLCanvasElement
  natW: number
  natH: number
}

const MAX_SOURCE_EDGE = 2048

/** Frames → source seconds for a clip at the timeline frame. */
export function sourceSeconds(clip: Clip, frame: number, fps: number): number {
  const rel = frame - clip.startFrame
  return Math.max(0, (clip.trimStartFrame + rel * (clip.speed || 1)) / Math.max(1, fps))
}

async function rasterForClip(
  clip: Clip,
  frame: number,
  timeline: Timeline,
  doc: ProjectFile,
  depth: number
): Promise<SourceRaster | null> {
  if (depth > 6) return null

  if (clip.mediaType === 'generator') {
    const canvas = makeCanvas(timeline.width, timeline.height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.fillStyle = '#202227'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    return { canvas, natW: canvas.width, natH: canvas.height }
  }

  if (clip.sourceClipType === 'sequence' || clip.mediaType === 'sequence') {
    const nested = doc.timelines.find((t) => t.id === clip.mediaRef)
    if (!nested) return null
    const canvas = makeCanvas(nested.width, nested.height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    await compositeInto({
      doc,
      timeline: nested,
      frame: Math.max(0, frame - clip.startFrame),
      ctx,
      outW: canvas.width,
      outH: canvas.height,
      includeText: true,
      depth: depth + 1
    })
    return { canvas, natW: canvas.width, natH: canvas.height }
  }

  if (clip.mediaType === 'image') {
    const img = await media.image(clip.mediaRef)
    if (!img) return null
    const natW = img.naturalWidth
    const natH = img.naturalHeight
    const scale = Math.min(1, MAX_SOURCE_EDGE / Math.max(natW, natH))
    const canvas = makeCanvas(natW * scale, natH * scale)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return { canvas, natW: canvas.width, natH: canvas.height }
  }

  if (clip.mediaType === 'video' || clip.mediaType === 'caption' || clip.mediaType === 'text') {
    const video = await media.video(clip.mediaRef)
    if (!video) return null
    const fps = timeline.fps || 30
    const t = sourceSeconds(clip, frame, fps)
    // Frame-accurate seek. Asking for the frame's exact start time is a coin flip: the
    // browser derives each frame's presentation time by multiplying PTS × timebase, which
    // can land an ULP either side of `k/fps` — just below it, the previous frame shows.
    // A millisecond inside the frame clears that, and is nowhere near the next boundary.
    const seekTo = t + 1 / 1000
    if (Math.abs(video.currentTime - seekTo) > 1 / 240) await media.seek(video, seekTo)
    const natW = video.videoWidth
    const natH = video.videoHeight
    if (!natW || !natH) return null
    const scale = Math.min(1, MAX_SOURCE_EDGE / Math.max(natW, natH))
    const canvas = makeCanvas(natW * scale, natH * scale)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    return { canvas, natW: canvas.width, natH: canvas.height }
  }

  return null
}

// ---------------------------------------------------------------------------
// edge rounding
// ---------------------------------------------------------------------------

function applyEdgeRounding(canvas: HTMLCanvasElement, rounding: number, softness: number): void {
  if (!(rounding > 0)) return
  const w = canvas.width
  const h = canvas.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return
  const radius = clamp01(rounding) * 0.5 * Math.min(w, h)
  const feather = clamp01(softness) * radius
  const inset = feather
  ctx.save()
  ctx.globalCompositeOperation = 'destination-in'
  if (feather > 0.5) ctx.filter = `blur(${feather}px)`
  ctx.fillStyle = '#fff'
  ctx.beginPath()
  const x = inset
  const y = inset
  const rw = Math.max(1, w - inset * 2)
  const rh = Math.max(1, h - inset * 2)
  const r = Math.max(0.01, radius - inset)
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + rw, y, x + rw, y + rh, r)
  ctx.arcTo(x + rw, y + rh, x, y + rh, r)
  ctx.arcTo(x, y + rh, x, y, r)
  ctx.arcTo(x, y, x + rw, y, r)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
  ctx.filter = 'none'
}

// ---------------------------------------------------------------------------
// layer drawing
// ---------------------------------------------------------------------------

interface LayerPlacement {
  /** position of the cropped raster inside the output canvas */
  dx: number
  dy: number
  dw: number
  dh: number
}

function transformRect(t: Transform, outW: number, outH: number): { x: number; y: number; w: number; h: number } {
  return {
    x: (t.centerX - t.width / 2) * outW,
    y: (t.centerY - t.height / 2) * outH,
    w: t.width * outW,
    h: t.height * outH
  }
}

function placeCropped(
  rect: { x: number; y: number; w: number; h: number },
  originX: number,
  originY: number,
  natW: number,
  natH: number,
  sw: number,
  sh: number
): LayerPlacement {
  return {
    dx: rect.x + (originX / Math.max(1, natW)) * rect.w,
    dy: rect.y + (originY / Math.max(1, natH)) * rect.h,
    dw: (sw / Math.max(1, natW)) * rect.w,
    dh: (sh / Math.max(1, natH)) * rect.h
  }
}

function drawPlaced(
  target: CanvasRenderingContext2D,
  raster: HTMLCanvasElement,
  placement: LayerPlacement,
  clip: Clip,
  t: Transform,
  alpha: number,
  wipe?: { dir: 'left' | 'right'; amount: number }
): void {
  const outW = target.canvas.width
  const outH = target.canvas.height
  target.save()
  target.globalAlpha = clamp01(alpha)
  target.globalCompositeOperation = clip.textFillMode === 'inverted' && clip.mediaType !== 'video'
    ? 'difference'
    : (clip.blendMode ? COMPOSITE[clip.blendMode] : 'source-over')

  if (wipe) {
    // `dir` is the direction of travel: 'left' enters from the right edge and sweeps
    // left, 'right' enters from the left edge (FFmpeg's wipeleft/wiperight naming).
    // Either way the incoming clip starts at zero and reaches full width, so the reveal
    // hands over cleanly to the clip's own frames at the cut.
    target.beginPath()
    const w = placement.dw * Math.max(0, wipe.amount)
    const x = wipe.dir === 'left' ? placement.dx + placement.dw - w : placement.dx
    target.rect(x, 0, w, outH)
    target.clip()
  }

  // Text tilt is a projective warp, not a cosine squash (`TextTiltGeometry` +
  // `CIPerspectiveTransform`). The warp bakes Z rotation and flips too, so it takes
  // over the whole transform when either axis is tilted; video keeps the cosine
  // approximation (the original only projects text).
  if ((clip.mediaType === 'text' || clip.mediaType === 'caption') && hasTilt(t)) {
    const rect = { x: placement.dx, y: placement.dy, w: placement.dw, h: placement.dh }
    if (drawTiltedLayer(target, raster, rect, t, outW, outH)) {
      target.restore()
      return
    }
  }

  const cx = t.centerX * outW
  const cy = t.centerY * outH
  target.translate(cx, cy)
  target.rotate((t.rotation * Math.PI) / 180)
  const sx = (t.flipHorizontal ? -1 : 1) * Math.max(0.02, Math.cos((t.rotationY * Math.PI) / 180))
  const sy = (t.flipVertical ? -1 : 1) * Math.max(0.02, Math.cos((t.rotationX * Math.PI) / 180))
  target.scale(sx, sy)
  target.translate(-cx, -cy)

  target.drawImage(raster, placement.dx, placement.dy, placement.dw, placement.dh)
  target.restore()
}

// ---------------------------------------------------------------------------
// transitions
// ---------------------------------------------------------------------------

interface TransitionState {
  outgoing?: { type: ClipTransition['type']; t: number; color?: RGBA }
  /**
   * `lead` > 0 means the incoming clip is being drawn *before* its start frame, using
   * its head handle — `lead` is how many frames early it is presented.
   */
  incoming?: { type: ClipTransition['type']; t: number; color?: RGBA; lead: number }
  /**
   * Frame the incoming clip's own fade-in counts from: the window's first frame, and it
   * outlives the window. Anchored at `startFrame` instead, the fade would start over the
   * moment the dissolve ends and snap back from opaque to transparent.
   */
  fadeAnchor?: number
}

/**
 * Transition windows for the clips on one track, driven by each clip's `transitionOut`.
 *
 * Two shapes, mirroring what an NLE does with handles:
 *
 * - **overlap** — the next clip already starts before this one ends: the window is the
 *   tail of that overlap, capped at `durationFrames`. Both clips are on screen normally.
 * - **adjacent** — the next clip starts exactly where this one ends: the window is the
 *   last `durationFrames` of the outgoing clip and the incoming clip is drawn early over
 *   it, borrowing `trimStartFrame` frames of head handle. `lead` is clamped to that
 *   handle (and to either clip's length), so the preview and the exporter — which
 *   extends the incoming clip backwards by the same amount — agree frame for frame.
 *
 * A gap between the clips is a hard cut, and a pair with no head handle is skipped
 * rather than frozen, exactly like an editor reporting "insufficient media".
 */
function transitionState(track: Track, frame: number): Map<string, TransitionState> {
  const out = new Map<string, TransitionState>()
  const clips = track.clips
  for (let i = 0; i < clips.length - 1; i++) {
    const a = clips[i]
    const b = clips[i + 1]
    const tr = a.transitionOut
    if (!tr || tr.durationFrames <= 0) continue
    const endA = clipEnd(a)
    const startB = b.startFrame
    if (startB > endA) continue // gap → hard cut

    const durA = endA - a.startFrame
    const durB = clipEnd(b) - startB
    const overlap = endA - startB // 0 when the clips only abut
    // The transition covers the incoming clip's first frames of existence. When the two
    // clips merely abut, that has to be reached by pulling this clip backwards over its
    // neighbour — for footage only its head handle (trimStartFrame) can supply those
    // frames; stills, text and generators are still there before their own start.
    const headHandle = b.mediaType === 'video' || b.mediaType === 'caption'
      ? (b.trimStartFrame ?? 0)
      : Number.POSITIVE_INFINITY
    const lead = overlap > 0 ? 0 : Math.min(tr.durationFrames, durA, durB, headHandle)
    const tail = overlap > 0 ? Math.min(tr.durationFrames, overlap, durB) : 0
    const w0 = startB - lead
    const w1 = startB + tail
    if (w1 <= w0 || frame < w0) continue

    if (frame >= w1) {
      // The transition itself is over, but this clip's fade-in still counts from w0.
      const entry = out.get(b.id) ?? {}
      out.set(b.id, { ...entry, fadeAnchor: w0 })
      continue
    }

    const t = clamp01((frame - w0) / (w1 - w0))
    out.set(a.id, { ...(out.get(a.id) ?? {}), outgoing: { type: tr.type, t, color: tr.color } })
    out.set(b.id, {
      ...(out.get(b.id) ?? {}),
      incoming: { type: tr.type, t, color: tr.color, lead },
      fadeAnchor: w0,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// main entry
// ---------------------------------------------------------------------------

/** Composites one timeline frame into `ctx`. */
export async function compositeInto(opts: CompositeOptions): Promise<void> {
  const { ctx, outW, outH, timeline, frame, doc } = opts
  const depth = opts.depth ?? 0

  ctx.save()
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, outW, outH)
  ctx.restore()

  if (opts.clipId) {
    const found = findClip(timeline, opts.clipId)
    if (found) await drawClipIsolated(opts, found.clip, depth)
  } else {
    // Track 0 renders on top → iterate last track first.
    for (let ti = timeline.tracks.length - 1; ti >= 0; ti--) {
      const track = timeline.tracks[ti]
      if (track.hidden || track.type === 'audio' || !track.clips.length) continue
      const transitions = transitionState(track, frame)
      for (const clip of track.clips) {
        if (clip.mediaType === 'audio') continue
        const state = transitions.get(clip.id)
        const onScreen = frame >= clip.startFrame && frame < clipEnd(clip)
        // An adjacent transition draws the incoming clip over its predecessor's last
        // frames — before its own startFrame — using the head handle.
        const leading = !onScreen && (state?.incoming?.lead ?? 0) > 0
        if (!onScreen && !leading) continue
        if ((clip.mediaType === 'text' || clip.mediaType === 'caption') && opts.includeText === false) continue
        await drawClip(opts, clip, state, depth)
        // dipToColor's fill sits between the outgoing and incoming clip of the pair.
        if (state?.outgoing?.type === 'dipToColor') drawDipColor(opts, state.outgoing)
      }
    }
  }

  if (opts.grid) drawGrid(ctx, outW, outH)
}

function findClip(timeline: Timeline, clipId: string): { track: Track; clip: Clip } | null {
  for (const track of timeline.tracks) {
    const clip = track.clips.find((c) => c.id === clipId)
    if (clip) return { track, clip }
  }
  return null
}

function drawGrid(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.save()
  ctx.strokeStyle = 'rgba(255,255,255,0.25)'
  ctx.lineWidth = 1
  for (let i = 1; i < 3; i++) {
    ctx.beginPath()
    ctx.moveTo((w * i) / 3, 0)
    ctx.lineTo((w * i) / 3, h)
    ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(0, (h * i) / 3)
    ctx.lineTo(w, (h * i) / 3)
    ctx.stroke()
  }
  ctx.restore()
}

async function drawClipIsolated(opts: CompositeOptions, clip: Clip, depth: number): Promise<void> {
  const { ctx, outW, outH, timeline, doc, frame } = opts
  if (clip.mediaType === 'text' || clip.mediaType === 'caption') {
    const rel = frame - clip.startFrame
    const raster = rasterizeText(clip, timeline.width, timeline.height, { relFrame: rel })
    if (!raster) return
    const scale = Math.min(outW / raster.w, outH / raster.h)
    ctx.drawImage(raster.canvas, (outW - raster.w * scale) / 2, (outH - raster.h * scale) / 2, raster.w * scale, raster.h * scale)
    return
  }

  const built = await buildVisualLayer(clip, frame, timeline, doc, depth)
  if (!built) return
  const scale = Math.min(outW / built.layer.width, outH / built.layer.height)
  const w = built.layer.width * scale
  const h = built.layer.height * scale
  ctx.drawImage(built.layer, (outW - w) / 2, (outH - h) / 2, w, h)
}

async function buildVisualLayer(
  clip: Clip,
  frame: number,
  timeline: Timeline,
  doc: ProjectFile,
  depth: number
): Promise<{ layer: HTMLCanvasElement; natW: number; natH: number; originX: number; originY: number } | null> {
  const source = await rasterForClip(clip, frame, timeline, doc, depth)
  if (!source) return null

  const crop = cropAt(clip, frame)
  let layer = source.canvas
  let originX = 0
  let originY = 0

  if (!isIdentityCrop(crop)) {
    const sx = clamp01(crop.left) * source.natW
    const sy = clamp01(crop.top) * source.natH
    const sw = Math.max(1, (1 - clamp01(crop.left) - clamp01(crop.right)) * source.natW)
    const sh = Math.max(1, (1 - clamp01(crop.top) - clamp01(crop.bottom)) * source.natH)
    const cropped = makeCanvas(sw, sh)
    const cctx = cropped.getContext('2d', { willReadFrequently: true })
    if (!cctx) return null
    cctx.drawImage(source.canvas, sx, sy, sw, sh, 0, 0, cropped.width, cropped.height)
    layer = cropped
    originX = sx
    originY = sy
  }

  // Effects run in source-pixel space: after crop, before placement.
  await applyEffects(layer, clip.effects, frame - clip.startFrame)
  applyEdgeRounding(layer, clip.edgeRounding ?? 0, clip.edgeSoftness ?? 0)

  return { layer, natW: source.natW, natH: source.natH, originX, originY }
}

async function drawClip(opts: CompositeOptions, clip: Clip, transition: TransitionState | undefined, depth: number): Promise<void> {
  const { ctx, outW, outH, timeline, doc, frame } = opts

  // The window's first frame is where this clip becomes visible, so its fade-in counts
  // from there rather than from startFrame: anchored at startFrame it would be clamped to
  // 0 across the head-handle frames (hiding the clip the transition dissolves in) and then
  // snap back to 0 the moment the dissolve ends.
  const incoming = transition?.incoming
  const fadeOrigin = transition?.fadeAnchor ?? clip.startFrame
  let alpha = opacityAt(clip, frame, fadeOrigin)
  if (alpha <= 0) return
  let wipe: { dir: 'left' | 'right'; amount: number } | undefined

  if (incoming) {
    const { type, t } = incoming
    if (type === 'crossDissolve') alpha *= t
    else if (type === 'dipToColor') alpha *= clamp01(t * 2 - 1)
    else wipe = { dir: type === 'wipeLeft' ? 'left' : 'right', amount: t }
  }
  // The outgoing clip is never faded: it is drawn *before* the incoming one and has to
  // stay opaque as the base the incoming clip dissolves over — fading both would leak
  // the layers underneath through the pair.

  if (alpha <= 0) return

  const isText = clip.mediaType === 'text' || clip.mediaType === 'caption'
  if (isText) {
    await drawTextClip(opts, clip, alpha, wipe)
    return
  }

  const built = await buildVisualLayer(clip, frame, timeline, doc, depth)
  if (!built) return
  const t = transformAt(clip, frame)
  const rect = transformRect(t, outW, outH)
  const placement = placeCropped(rect, built.originX, built.originY, built.natW, built.natH, built.layer.width, built.layer.height)
  drawPlaced(ctx, built.layer, placement, clip, t, alpha, wipe)
}

/**
 * dipToColor's fill colour, drawn between the outgoing and incoming clips so the dip
 * covers the outgoing clip and is itself covered by the incoming one. It ramps over the
 * first half of the window and then holds, so the incoming clip is the only thing that
 * has to reach full opacity for the cut to be clean.
 */
function drawDipColor(opts: CompositeOptions, outgoing: NonNullable<TransitionState['outgoing']>): void {
  const color = outgoing.color ?? { r: 0, g: 0, b: 0, a: 1 }
  const amount = Math.min(1, Math.max(0, outgoing.t * 2))
  if (amount <= 0) return
  opts.ctx.save()
  opts.ctx.globalAlpha = clamp01(amount * color.a)
  opts.ctx.fillStyle = `rgba(${Math.round(color.r * 255)},${Math.round(color.g * 255)},${Math.round(color.b * 255)},1)`
  opts.ctx.fillRect(0, 0, opts.outW, opts.outH)
  opts.ctx.restore()
}

async function drawTextClip(opts: CompositeOptions, clip: Clip, alpha: number, wipe?: { dir: 'left' | 'right'; amount: number }): Promise<void> {
  const { ctx, outW, outH, timeline, frame } = opts
  const rel = frame - clip.startFrame
  const t = transformAt(clip, frame)
  const rect = transformRect(t, outW, outH)
  const mode = clip.textFillMode ?? 'color'

  const place = (raster: HTMLCanvasElement): LayerPlacement => ({
    dx: rect.x,
    dy: rect.y,
    dw: rect.w,
    dh: rect.h
  })

  if (mode === 'footage') {
    const stencil = rasterizeText(clip, timeline.width, timeline.height, { stencil: true, relFrame: rel })
    if (!stencil) return
    const box = makeCanvas(stencil.w, stencil.h)
    const bctx = box.getContext('2d', { willReadFrequently: true })
    if (!bctx) return
    const style = clip.textStyle
    bctx.fillStyle = style ? `rgba(${Math.round(style.color.r * 255)},${Math.round(style.color.g * 255)},${Math.round(style.color.b * 255)},${style.color.a})` : '#000'
    bctx.fillRect(0, 0, box.width, box.height)

    // Copy the frame underneath the text box, then keep it only inside the glyphs.
    const src = makeCanvas(stencil.w, stencil.h)
    const sctx = src.getContext('2d', { willReadFrequently: true })
    if (!sctx) return
    sctx.drawImage(ctx.canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, box.width, box.height)
    sctx.globalCompositeOperation = 'destination-in'
    sctx.drawImage(stencil.canvas, 0, 0)

    bctx.drawImage(src, 0, 0)
    const clipCopy: Clip = { ...clip, textFillMode: 'color' }
    drawPlaced(ctx, box, place(box), clipCopy, t, alpha, wipe)
    return
  }

  const flat = mode === 'inverted'
  const raster = rasterizeText(clip, timeline.width, timeline.height, { relFrame: rel, ...(flat ? { flat: true } : {}) })
  if (!raster) return
  const clipCopy: Clip = flat ? { ...clip, blendMode: 'difference' } : clip
  drawPlaced(ctx, raster.canvas, place(raster.canvas), clipCopy, t, alpha, wipe)
}
