/**
 * PreviewOverlay — the preview canvas's tool overlay, ported from the original's
 * `TransformOverlayView`, `PreviewContainerView`'s simultaneous tap gesture, and
 * `PreviewHitTester`.
 *
 * The layer sits exactly on the measured canvas rect (which already has the timeline's
 * aspect, so `videoContentRect`'s aspect-fit collapses to identity — the formula is
 * still applied so the mapping stays correct if the container ever differs). View→model
 * is therefore a plain fraction of it, exactly as in Swift.
 *
 * Overlay priority in the original is chroma > crop > caption > transform, and this file
 * implements all four as the same mutually exclusive `else if` chain Swift uses — each
 * higher branch unmounts the ones below, and click-to-select is off while any of them is
 * up: **chroma** (the key-color sampler: a crosshair catcher over the canvas), **crop**
 * (the Inspector's Crop toggle), **caption** (the Captions tab's live sample, rendered by
 * `CaptionPreviewOverlay`), then transform as the `else` branch, which renders whenever a
 * non-audio-track clip is selected.
 *
 * Gestures copy the original's shape: SwiftUI's `DragGesture` fires past a 10 px
 * threshold and reports translation *from the gesture start*, so a press that never
 * moves 10 px is a tap (→ click-to-select, which the simultaneous gesture resolved to
 * anyway: selecting the already-selected clip is a no-op). Every live value is computed
 * from the stashed start transform plus the total translation — never incrementally —
 * with `Snap.thresholdPixels = 8` edge/center snapping and guides.
 *
 * Writes follow this renderer's drag idiom (`Timeline`'s `commitDrag`): nothing is
 * written while the pointer is down. The compositor is fed a preview-only clip patch
 * through `onOverride` (so the frame you see moves live without touching the document
 * or the undo history), and exactly one tool call lands on release — keyframe-aware
 * like the Inspector (`set_keyframes` while the property's track is live, otherwise
 * `set_clip_properties`), so one gesture is one undo step.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AnimPair, Clip, Crop, Timeline, Transform } from '@shared/model'
import { quadContains, textTiltCorners, type TiltQuad } from '@shared/tilt'
import { useStore, useTimeline } from './store'
import { CaptionPreviewOverlay } from './CaptionPreview'
import { cropAt, transformAt } from './compositor'
import { containsFrame, hasActiveKeyframes, upsertRow, valueAt } from './keyframes'
import { expandToLinkGroup } from './TimelineMenu'

/** `Snap.thresholdPixels` — the only snap distance the original uses. */
const SNAP_PX = 8
/** `Transform` minimum dimension (normalized): the rect can never invert or vanish. */
const MIN_SIZE = 0.05
/** SwiftUI `DragGesture` default `minimumDistance`. */
const DRAG_THRESHOLD = 10

type Corner = 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight'
const CORNERS: Corner[] = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight']
/** The crop overlay's rule-of-thirds guides. */
const THIRDS = [1 / 3, 2 / 3]

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * What Preview should fake in the compositor while a gesture is out — a preview-only
 * patch, never a document write. `kf` covers the keyframe-active case where the static
 * field is masked by the track (the very case `set_clip_properties` documents as
 * "motion keyframes override static transform while active").
 */
export interface OverlayOverride {
  clipId: string
  transform?: Transform
  /** Preview-only crop — the crop overlay's live drag. */
  crop?: Crop
  /** Keyframed position/scale/crop replaces the sample under the current frame (preview only). */
  kf?: { property: 'position' | 'scale' | 'crop'; value: AnimPair | Crop }[]
}

const isTextClip = (c: Clip): boolean => c.mediaType === 'text' || c.mediaType === 'caption'

/**
 * The media types the original accepts for crop (`supportsKeyframes(.crop)`:
 * video, image, lottie, sequence — never text/audio/subtitles). `generator` is this
 * build's lottie-like type.
 */
const CROP_TYPES = ['video', 'image', 'generator', 'sequence']
export const isCropEligible = (c: Clip): boolean => CROP_TYPES.includes(c.mediaType)

/** `PreviewHitTester.videoContentRect` / `TransformOverlayView.videoContentRect`. */
function videoContentRect(w: number, h: number, timeline: Timeline): Rect {
  if (w <= 0 || h <= 0 || timeline.width <= 0 || timeline.height <= 0) return { x: 0, y: 0, w: 0, h: 0 }
  const videoAspect = timeline.width / timeline.height
  const viewAspect = w / h
  let rw: number
  let rh: number
  if (viewAspect > videoAspect) {
    rh = h
    rw = h * videoAspect
  } else {
    rw = w
    rh = w / videoAspect
  }
  return { x: (w - rw) / 2, y: (h - rh) / 2, w: rw, h: rh }
}

/** `Transform.topLeft` — the model stores centers; the view works off corners. */
function topLeftOf(t: Transform): AnimPair {
  return { a: t.centerX - t.width / 2, b: t.centerY - t.height / 2 }
}

/** `Transform.snapToBoundary`. */
function snapToBoundary(value: number, threshold: number): number {
  if (Math.abs(value) < threshold) return 0
  if (Math.abs(value - 1) < threshold) return 1
  return value
}

/** `Transform.snapToCanvasEdges(threshold:)` — left wins over right, top over bottom. */
function snapToCanvasEdges(t: Transform, threshold: number): void {
  const tl = topLeftOf(t)
  const snappedLeft = snapToBoundary(tl.a, threshold)
  if (snappedLeft !== tl.a) {
    t.centerX -= tl.a - snappedLeft
  } else {
    const snappedRight = snapToBoundary(tl.a + t.width, threshold)
    if (snappedRight !== tl.a + t.width) t.centerX -= tl.a + t.width - snappedRight
  }

  const tl2 = topLeftOf(t)
  const snappedTop = snapToBoundary(tl2.b, threshold)
  if (snappedTop !== tl2.b) {
    t.centerY -= tl2.b - snappedTop
  } else {
    const snappedBottom = snapToBoundary(tl2.b + t.height, threshold)
    if (snappedBottom !== tl2.b + t.height) t.centerY -= tl2.b + t.height - snappedBottom
  }
}

/** `Transform.snapCenterToCanvasCenter(thresholdH:thresholdV:)` — returns the guides. */
function snapCenterToCanvasCenter(
  t: Transform,
  thresholdH: number,
  thresholdV: number
): { x: boolean; y: boolean } {
  let x = false
  let y = false
  if (Math.abs(t.centerX - 0.5) < thresholdH) {
    t.centerX = 0.5
    x = true
  }
  if (Math.abs(t.centerY - 0.5) < thresholdV) {
    t.centerY = 0.5
    y = true
  }
  return { x, y }
}

/** `TransformOverlayMath.movedTransform` — translate, edge-snap (axis-aligned only), center-snap. */
function movedTransform(
  start: Transform,
  translationX: number,
  translationY: number,
  w: number,
  h: number
): { transform: Transform; guides: { x: boolean; y: boolean } } {
  if (w <= 0 || h <= 0) return { transform: { ...start }, guides: { x: false, y: false } }
  const moved: Transform = {
    ...start,
    centerX: start.centerX + translationX / w,
    centerY: start.centerY + translationY / h
  }
  const hasTilt = start.rotationX !== 0 || start.rotationY !== 0
  if (start.rotation === 0 && !hasTilt) {
    // Note: the original passes one horizontal threshold for *both* axes here.
    snapToCanvasEdges(moved, SNAP_PX / w)
  }
  const guides = snapCenterToCanvasCenter(moved, SNAP_PX / w, SNAP_PX / h)
  return { transform: moved, guides }
}

/** `TransformOverlayView.resizedTransform` — exact port, including the aspect re-derivation. */
function resizedTransform(
  start: Transform,
  corner: Corner,
  translationX: number,
  translationY: number,
  w: number,
  h: number,
  mediaCanvasAspect: number | null,
  rotated: boolean
): Transform {
  if (w <= 0 || h <= 0) return { ...start }
  const dx = translationX / w
  const dy = translationY / h
  const tl = topLeftOf(start)
  let left = tl.a
  let top = tl.b
  let right = left + start.width
  let bottom = top + start.height

  if (corner === 'topLeft') {
    left += dx
    top += dy
  } else if (corner === 'topRight') {
    right += dx
    top += dy
  } else if (corner === 'bottomLeft') {
    left += dx
    bottom += dy
  } else {
    right += dx
    bottom += dy
  }

  // Stop the dragged edge at the opposite edge so the rect can never invert.
  if (corner === 'topLeft') {
    left = Math.min(left, right - MIN_SIZE)
    top = Math.min(top, bottom - MIN_SIZE)
  } else if (corner === 'topRight') {
    right = Math.max(right, left + MIN_SIZE)
    top = Math.min(top, bottom - MIN_SIZE)
  } else if (corner === 'bottomLeft') {
    left = Math.min(left, right - MIN_SIZE)
    bottom = Math.max(bottom, top + MIN_SIZE)
  } else {
    right = Math.max(right, left + MIN_SIZE)
    bottom = Math.max(bottom, top + MIN_SIZE)
  }

  if (mediaCanvasAspect !== null) {
    const nw = right - left
    const nh = bottom - top
    const widthFromHeight = nh * mediaCanvasAspect
    if (nw >= widthFromHeight) {
      const adjustedH = nw / mediaCanvasAspect
      if (corner === 'topLeft' || corner === 'topRight') top = bottom - adjustedH
      else bottom = top + adjustedH
    } else {
      const adjustedW = nh * mediaCanvasAspect
      if (corner === 'topLeft' || corner === 'bottomLeft') left = right - adjustedW
      else right = left + adjustedW
    }
  }

  // Canvas-edge snap operates on axis-aligned coordinates — skip it under rotation.
  if (!rotated) {
    const snapH = SNAP_PX / w
    const snapV = SNAP_PX / h
    const movesLeft = corner === 'topLeft' || corner === 'bottomLeft'
    const movesTop = corner === 'topLeft' || corner === 'topRight'
    const snappedH = snapToBoundary(movesLeft ? left : right, snapH)
    const snappedV = snapToBoundary(movesTop ? top : bottom, snapV)

    if (snappedH !== (movesLeft ? left : right)) {
      if (movesLeft) left = snappedH
      else right = snappedH
      if (mediaCanvasAspect !== null) {
        if (movesTop) top = bottom - (right - left) / mediaCanvasAspect
        else bottom = top + (right - left) / mediaCanvasAspect
      }
    } else if (snappedV !== (movesTop ? top : bottom)) {
      if (movesTop) top = snappedV
      else bottom = snappedV
      if (mediaCanvasAspect !== null) {
        if (movesLeft) left = right - (bottom - top) * mediaCanvasAspect
        else right = left + (bottom - top) * mediaCanvasAspect
      }
    }
  }

  return {
    ...start,
    centerX: (left + right) / 2,
    centerY: (top + bottom) / 2,
    width: Math.max(MIN_SIZE, right - left),
    height: Math.max(MIN_SIZE, bottom - top)
  }
}

/**
 * `TransformOverlayView.textScale(from:corner:start:startScale:videoRect:)` — text has no
 * `fontScale` on the tool door (the tool schema predates it), so the port's equivalent is
 * a uniform box factor folded into `fontSize` on commit (with the same auto-fit refit the
 * original's `applyTextStyle(fitToContent: true)` performs). The factor itself — the
 * geometric mean of the axis ratios, floored at 0.05 — is the original's.
 */
function textScaleFactor(
  start: Transform,
  corner: Corner,
  translationX: number,
  translationY: number,
  w: number,
  h: number,
  startScale: number
): number {
  if (w <= 0 || h <= 0 || start.width <= 0 || start.height <= 0) return startScale
  const dx = translationX / w
  const dy = translationY / h
  const wSign = corner === 'topLeft' || corner === 'bottomLeft' ? -1 : 1
  const hSign = corner === 'topLeft' || corner === 'topRight' ? -1 : 1
  const wRatio = Math.max(0.01, (start.width + wSign * dx) / start.width)
  const hRatio = Math.max(0.01, (start.height + hSign * dy) / start.height)
  return Math.max(MIN_SIZE, startScale * Math.sqrt(wRatio * hRatio))
}

/** The clip's frame in overlay space — `TransformOverlayView.clipFrame`. */
function clipFrameOf(t: Transform, vr: Rect): Rect {
  const tl = topLeftOf(t)
  return { x: vr.x + tl.a * vr.w, y: vr.y + tl.b * vr.h, w: t.width * vr.w, h: t.height * vr.h }
}

/** `Crop.minimumVisibleFraction` — the window can never shrink past 5% of the source. */
const MIN_VIS = 0.05

/** `CropOverlayView.clipLocal` — counter-rotate screen deltas into the clip's own axes. */
function clipLocal(dx: number, dy: number, rotation: number): { x: number; y: number } {
  const r = (rotation * Math.PI) / 180
  const c = Math.cos(r)
  const s = Math.sin(r)
  return { x: dx * c + dy * s, y: -dx * s + dy * c }
}

/**
 * `CropOverlayView.pannedCrop` — the window slides inside the source; its size never
 * changes and aspect locking never applies to a pan. Deltas are normalized by the
 * unrotated clip box (not the crop box) and clamped so the window can't leave the source.
 */
function pannedCrop(start: Crop, dx: number, dy: number, clipW: number, clipH: number): Crop {
  if (clipW <= 0 || clipH <= 0) return start
  const ndx = dx / clipW
  const ndy = dy / clipH
  const visW = 1 - start.left - start.right
  const visH = 1 - start.top - start.bottom
  const L = Math.max(0, Math.min(start.left + ndx, 1 - visW))
  const T = Math.max(0, Math.min(start.top + ndy, 1 - visH))
  return { left: L, top: T, right: 1 - visW - L, bottom: 1 - visH - T }
}

/**
 * `CropOverlayView.resizedCrop` — free mode. The corner opposite the dragged one is the
 * anchor; each inset clamps to `[0, 1 − 0.05 − opposite]`, which is what keeps both
 * visible fractions ≥ 5% and the full frame reachable.
 */
function resizedCrop(start: Crop, corner: Corner, dx: number, dy: number, clipW: number, clipH: number): Crop {
  if (clipW <= 0 || clipH <= 0) return start
  const ndx = dx / clipW
  const ndy = dy / clipH
  let L = start.left
  let T = start.top
  let R = start.right
  let B = start.bottom
  if (corner === 'topLeft') {
    L += ndx
    T += ndy
  } else if (corner === 'topRight') {
    R -= ndx
    T += ndy
  } else if (corner === 'bottomLeft') {
    L += ndx
    B -= ndy
  } else {
    R -= ndx
    B -= ndy
  }
  L = Math.max(0, Math.min(L, 1 - MIN_VIS - R))
  R = Math.max(0, Math.min(R, 1 - MIN_VIS - L))
  T = Math.max(0, Math.min(T, 1 - MIN_VIS - B))
  B = Math.max(0, Math.min(B, 1 - MIN_VIS - T))
  return { left: L, top: T, right: R, bottom: B }
}

/**
 * `CropOverlayView.resizedCropLocked` — fixed-ratio mode. `aspectN` is the required
 * visW/visH *in source units* (target pixel aspect ÷ source aspect). The axis that moved
 * further — in width-equivalent units — drives the size; the opposite corner stays pinned;
 * when there isn't even room for the 5% minimum the drag is a total no-op, not a clamp.
 */
function resizedCropLocked(
  start: Crop,
  corner: Corner,
  dx: number,
  dy: number,
  clipW: number,
  clipH: number,
  aspectN: number
): Crop {
  if (clipW <= 0 || clipH <= 0) return start
  const ndx = dx / clipW
  const ndy = dy / clipH
  const L = start.left
  const T = start.top
  const R = start.right
  const B = start.bottom
  const startVisW = 1 - L - R
  const startVisH = 1 - T - B

  // Sign follows the handle's moving edges.
  const widthDelta = corner === 'topLeft' || corner === 'bottomLeft' ? -ndx : ndx
  const heightDelta = corner === 'topLeft' || corner === 'topRight' ? -ndy : ndy

  const sFromW = startVisW + widthDelta
  const sFromH = aspectN * (startVisH + heightDelta)
  let s = Math.abs(widthDelta) > Math.abs(heightDelta * aspectN) ? sFromW : sFromH

  // Visible width must fit the source after applying the aspect on both axes.
  const sMaxFromX = corner === 'topRight' || corner === 'bottomRight' ? 1 - L : 1 - R
  const sMaxFromY = corner === 'bottomLeft' || corner === 'bottomRight' ? aspectN * (1 - T) : aspectN * (1 - B)
  const sMax = Math.min(sMaxFromX, sMaxFromY)
  const sMin = Math.max(MIN_VIS, MIN_VIS * aspectN)
  if (sMax < sMin) return start
  s = Math.min(Math.max(s, sMin), sMax)

  const newVisW = s
  const newVisH = s / aspectN
  let newL = L
  let newT = T
  let newR = R
  let newB = B
  if (corner === 'topLeft') {
    newL = 1 - R - newVisW
    newT = 1 - B - newVisH
  } else if (corner === 'topRight') {
    newR = 1 - L - newVisW
    newT = 1 - B - newVisH
  } else if (corner === 'bottomLeft') {
    newL = 1 - R - newVisW
    newB = 1 - T - newVisH
  } else {
    newR = 1 - L - newVisW
    newB = 1 - T - newVisH
  }
  return { left: newL, top: newT, right: newR, bottom: newB }
}

/**
 * `PreviewHitTester.videoHit` — un-project the point about the clip center, then test
 * against the *cropped* rect. Tilt (`rotationX/Y`) is not modelled in the hit test here
 * (the original projects text quads through `TextTiltGeometry`); rotation is.
 */
function videoHit(clip: Clip, frame: number, p: { x: number; y: number }, vr: Rect, useCrop: boolean): boolean {
  const t = transformAt(clip, frame)
  const r = clipFrameOf(t, vr)
  if (r.w <= 0 || r.h <= 0) return false
  // Text with X/Y tilt is hit-tested against its projected quad
  // (`TextTiltGeometry.corners`), exactly like the original; every other clip keeps
  // the rotation-only test.
  if (isTextClip(clip) && (t.rotationX !== 0 || t.rotationY !== 0)) {
    const pivot = { x: r.x + r.w / 2, y: r.y + r.h / 2 }
    return quadContains(textTiltCorners(r, pivot, t, vr.w, vr.h), p)
  }
  const crop = useCrop ? cropAt(clip, frame) : { left: 0, top: 0, right: 0, bottom: 0 }
  const rad = (t.rotation * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const dx = p.x - (r.x + r.w / 2)
  const dy = p.y - (r.y + r.h / 2)
  const lx = dx * c + dy * s
  const ly = -dx * s + dy * c
  const halfW = r.w / 2
  const halfH = r.h / 2
  const left = -halfW + crop.left * r.w
  const right = halfW - crop.right * r.w
  const top = -halfH + crop.top * r.h
  const bottom = halfH - crop.bottom * r.h
  return lx >= left && lx <= right && ly >= top && ly <= bottom
}

/** `PreviewHitTester.clipID(at:)` — text wins over everything; video: track 0 first. */
function hitClipId(
  timeline: Timeline,
  frame: number,
  p: { x: number; y: number },
  vr: Rect
): string | null {
  if (vr.w <= 0 || vr.h <= 0) return null
  const visible = (clip: Clip): boolean =>
    containsFrame(clip, frame) && Number(valueAt(clip, 'opacity', frame)) > 0.01

  let topText: string | null = null
  for (const track of timeline.tracks) {
    if (track.hidden) continue
    for (const clip of track.clips) {
      if (!isTextClip(clip) || !visible(clip)) continue
      if (videoHit(clip, frame, p, vr, false)) topText = clip.id
    }
  }
  if (topText) return topText

  for (const track of timeline.tracks) {
    if (track.hidden || track.type === 'audio') continue
    for (const clip of track.clips) {
      if (isTextClip(clip) || clip.mediaType === 'audio' || !visible(clip)) continue
      if (videoHit(clip, frame, p, vr, true)) return clip.id
    }
  }
  return null
}

/** `EditorViewModel.mediaCanvasAspect(for:)` — source aspect ÷ canvas aspect, or nil. */
function sourceDims(
  clip: Clip,
  timeline: Timeline,
  manifestEntries: { id: string; sourceWidth?: number; sourceHeight?: number }[],
  timelines: Timeline[]
): { w: number; h: number } | null {
  const entry = manifestEntries.find((e) => e.id === clip.mediaRef)
  if (entry && entry.sourceWidth && entry.sourceHeight) return { w: entry.sourceWidth, h: entry.sourceHeight }
  if (clip.sourceClipType === 'sequence') {
    const child = timelines.find((t) => t.id === clip.mediaRef)
    if (child && child.width > 0 && child.height > 0) return { w: child.width, h: child.height }
  }
  return null
}

function mediaCanvasAspectFor(
  clip: Clip,
  timeline: Timeline,
  manifestEntries: { id: string; sourceWidth?: number; sourceHeight?: number }[],
  timelines: Timeline[]
): number | null {
  const dims = sourceDims(clip, timeline, manifestEntries, timelines)
  if (!dims || timeline.width <= 0 || timeline.height <= 0) return null
  return dims.w / dims.h / (timeline.width / timeline.height)
}

/**
 * Preview-only: hand the compositor a timeline whose clip carries the in-flight
 * gesture values. Keyframed position/scale is masked by its track, so the patch
 * replaces the keyframe under the current frame — the same "one sample wins" write
 * `upsertRow` does for the real commit.
 */
export function applyOverlayOverride(
  timeline: Timeline,
  override: OverlayOverride,
  frame: number
): Timeline {
  return {
    ...timeline,
    tracks: timeline.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => {
        if (clip.id !== override.clipId) return clip
        const next: Clip = { ...clip }
        if (override.transform) next.transform = { ...override.transform }
        if (override.crop) next.crop = { ...override.crop }
        if (override.kf) {
          const rel = frame - clip.startFrame
          for (const kf of override.kf) {
            const swap = <T,>(track: { keyframes: { frame: number; value: T; interpolationOut: 'linear' | 'hold' | 'smooth' }[] } | undefined): { keyframes: { frame: number; value: T; interpolationOut: 'linear' | 'hold' | 'smooth' }[] } => {
              const existing = track?.keyframes ?? []
              const keep = existing.filter((k) => k.frame !== rel)
              const interp = existing.find((k) => k.frame === rel)?.interpolationOut ?? 'smooth'
              return { keyframes: [...keep, { frame: rel, value: kf.value as T, interpolationOut: interp }].sort((a, b) => a.frame - b.frame) }
            }
            if (kf.property === 'position') next.positionTrack = swap(clip.positionTrack) as Clip['positionTrack']
            else if (kf.property === 'scale') next.scaleTrack = swap(clip.scaleTrack) as Clip['scaleTrack']
            else next.cropTrack = swap(clip.cropTrack) as Clip['cropTrack']
          }
        }
        return next
      })
    }))
  }
}

interface Gesture {
  kind: 'move' | 'resize'
  corner: Corner | null
  clip: Clip
  x0: number
  y0: number
  start: Transform
  active: boolean
  live: Transform
  guides: { x: boolean; y: boolean }
}

/** `CropOverlayView`'s two `DragGesture`s — pan the window, or resize from one corner. */
interface CropGesture {
  kind: 'cropPan' | 'cropResize'
  corner: Corner | null
  clip: Clip
  x0: number
  y0: number
  start: Crop
  active: boolean
  live: Crop
}

export function PreviewOverlay(props: {
  canvasRef: { current: HTMLCanvasElement | null }
  onOverride: (o: OverlayOverride | null) => void
}): JSX.Element | null {
  const { canvasRef, onOverride } = props
  const timeline = useTimeline()
  const selection = useStore((s) => s.selection)
  const playhead = useStore((s) => s.playhead)
  const slipPreview = useStore((s) => s.slipPreview)
  const cropEditing = useStore((s) => s.cropEditing)
  const cropAspect = useStore((s) => s.cropAspect)
  const chromaSampling = useStore((s) => s.chromaSampling)
  const setChromaSampling = useStore((s) => s.setChromaSampling)
  // `PreviewContainerView`: `isTimeline && editor.captionPreviewEnabled ? config : nil`.
  const captionEnabled = useStore((s) => s.captionPreviewEnabled)
  const captionConfig = useStore((s) => s.captionPreview)
  const run = useStore((s) => s.run)
  const manifest = useStore((s) => s.snapshot?.manifest ?? null)
  const doc = useStore((s) => s.snapshot?.doc ?? null)
  const [box, setBox] = useState<Rect | null>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [cropGesture, setCropGesture] = useState<CropGesture | null>(null)

  // Measure the canvas inside `.preview-stage` — the overlay is exactly the canvas
  // (letterboxing lives in the canvas's own max-width/max-height constraints).
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const stage = canvas?.parentElement
    if (!canvas || !stage) return
    const measure = (): void => {
      const c = canvas.getBoundingClientRect()
      const s = stage.getBoundingClientRect()
      const next = { x: c.left - s.left, y: c.top - s.top, w: c.width, h: c.height }
      setBox((prev) => (prev && prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h ? prev : next))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(canvas)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [canvasRef])

  // A gesture never outlives the component (window blur mid-drag, unmount).
  useEffect(
    () => () => {
      onOverride(null)
    },
    [onOverride]
  )

  // `TransformOverlayView.selectedClip` — first selected clip in non-audio-track order.
  const selectedClip: Clip | null = (() => {
    if (!timeline || selection.length === 0) return null
    for (const track of timeline.tracks) {
      if (track.type === 'audio') continue
      for (const clip of track.clips) if (selection.includes(clip.id)) return clip
    }
    return null
  })()

  const frame = Math.round(playhead)
  const baseTransform = selectedClip && timeline ? transformAt(selectedClip, frame) : null
  const vr = timeline && box ? videoContentRect(box.w, box.h, timeline) : null
  const aspects =
    timeline && manifest && doc
      ? { entries: manifest.entries, timelines: doc.timelines }
      : null
  const aspect =
    selectedClip && timeline && aspects
      ? mediaCanvasAspectFor(selectedClip, timeline, aspects.entries, aspects.timelines)
      : null

  // ---- crop mode (CropOverlayView) -------------------------------------------------
  // `CropOverlayView.selectedClip`: the single crop-eligible clip in the selection —
  // while the toggle is off this is null and the transform layer below owns the canvas.
  const cropClip: Clip | null = (() => {
    if (!timeline || !cropEditing) return null
    let found: Clip | null = null
    for (const track of timeline.tracks) {
      if (track.type === 'audio') continue
      for (const clip of track.clips) {
        if (!selection.includes(clip.id) || !isCropEligible(clip)) continue
        if (found) return null // more than one → the toggle was never enabled
        found = clip
      }
    }
    return found
  })()
  const cropTransform = cropClip && timeline ? transformAt(cropClip, frame) : null
  const cropBase = cropClip ? cropAt(cropClip, frame) : null
  const clipRect = cropTransform && vr ? clipFrameOf(cropTransform, vr) : null
  const shownCrop = cropGesture ? cropGesture.live : cropBase
  // `EditorViewModel.cropAspectLock.pixelAspect ÷ source aspect` — null for Freeform and
  // for Original (both have no pixel target), and whenever the source dims are unknown.
  const cropLockAspect: number | null = (() => {
    if (cropAspect.kind !== 'fixed' || !cropClip || !timeline || !aspects) return null
    const dims = sourceDims(cropClip, timeline, aspects.entries, aspects.timelines)
    if (!dims || dims.w <= 0 || dims.h <= 0) return null
    return cropAspect.w / cropAspect.h / (dims.w / dims.h)
  })()

  const cropBegin = (e: React.PointerEvent, kind: CropGesture['kind'], corner: Corner | null): void => {
    if (!cropClip || !cropBase) return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    setCropGesture({
      kind,
      corner,
      clip: cropClip,
      x0: e.clientX,
      y0: e.clientY,
      start: { ...cropBase },
      active: false,
      live: { ...cropBase }
    })
  }

  const cropMove = (e: React.PointerEvent): void => {
    const g = cropGesture
    if (!g || !clipRect || !cropTransform) return
    const dx = e.clientX - g.x0
    const dy = e.clientY - g.y0
    if (!g.active && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    // `writeCrop` refuses to write while the crop track is live but the playhead has
    // left the clip — Swift's gesture goes dead there, so this one does too.
    if (hasActiveKeyframes(g.clip, 'crop') && !containsFrame(g.clip, frame)) return
    const local = clipLocal(dx, dy, cropTransform.rotation)
    const live =
      g.kind === 'cropPan'
        ? pannedCrop(g.start, local.x, local.y, clipRect.w, clipRect.h)
        : cropLockAspect !== null
          ? resizedCropLocked(g.start, g.corner!, local.x, local.y, clipRect.w, clipRect.h, cropLockAspect)
          : resizedCrop(g.start, g.corner!, local.x, local.y, clipRect.w, clipRect.h)
    const next: CropGesture = { ...g, active: true, live }
    setCropGesture(next)
    onOverride(makeCropOverride(next))
  }

  const cropFinish = (e: React.PointerEvent, cancelled: boolean): void => {
    const g = cropGesture
    setCropGesture(null)
    onOverride(null)
    if (!g) return
    try {
      ;(e.currentTarget as Element).releasePointerCapture(e.pointerId)
    } catch {
      /* pointer already released */
    }
    // Unlike the transform layer there is no tap-to-select here: the original's crop
    // gestures are plain DragGestures with no simultaneous tap beside them.
    if (g.active && !cancelled) void commitCrop(g)
  }

  const begin = (e: React.PointerEvent, kind: 'move' | 'resize', corner: Corner | null): void => {
    if (!selectedClip || !baseTransform || !timeline) return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    setGesture({
      kind,
      corner,
      clip: selectedClip,
      x0: e.clientX,
      y0: e.clientY,
      start: { ...baseTransform },
      active: false,
      live: { ...baseTransform },
      guides: { x: false, y: false }
    })
  }

  const move = (e: React.PointerEvent): void => {
    const g = gesture
    if (!g || !vr) return
    const dx = e.clientX - g.x0
    const dy = e.clientY - g.y0
    if (!g.active && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    let live: Transform
    let guides = { x: false, y: false }
    if (g.kind === 'move') {
      const out = movedTransform(g.start, dx, dy, vr.w, vr.h)
      live = out.transform
      guides = out.guides
    } else if (isTextClip(g.clip) && !hasActiveKeyframes(g.clip, 'scale')) {
      const startScale = g.clip.textStyle?.fontScale ?? 1
      const factor = textScaleFactor(g.start, g.corner!, dx, dy, vr.w, vr.h, startScale) / startScale
      live = {
        ...g.start,
        width: Math.max(MIN_SIZE * g.start.width, g.start.width * factor),
        height: Math.max(MIN_SIZE * g.start.height, g.start.height * factor)
      }
    } else {
      live = resizedTransform(g.start, g.corner!, dx, dy, vr.w, vr.h, aspect, g.start.rotation !== 0)
    }
    const next: Gesture = { ...g, active: true, live, guides }
    setGesture(next)
    onOverride(makeOverride(next))
  }

  const finish = (e: React.PointerEvent, cancelled: boolean): void => {
    const g = gesture
    setGesture(null)
    onOverride(null)
    if (!g) return
    try {
      ;(e.currentTarget as Element).releasePointerCapture(e.pointerId)
    } catch {
      /* pointer already released */
    }
    if (!g.active) {
      // Under 10 px: SwiftUI's DragGesture never fired and the simultaneous tap
      // selected — narrowing a multi-selection to this clip's link group.
      if (!cancelled) selectClip(g.clip.id)
      return
    }
    if (!cancelled) void commitGesture(g)
  }

  const selectClip = (id: string): void => {
    if (!timeline) return
    const ids = expandToLinkGroup(timeline, [id])
    const cur = useStore.getState().selection
    if (ids.length === cur.length && ids.every((x) => cur.includes(x))) return
    useStore.getState().select(ids)
  }

  // Click-to-select on the canvas itself — `PreviewContainerView`'s SpatialTapGesture.
  // A miss does nothing: the original never deselects from the preview.
  const tapDown = useRef<{ x: number; y: number } | null>(null)
  const onTapDown = (e: React.PointerEvent): void => {
    tapDown.current = { x: e.clientX, y: e.clientY }
  }
  const onTapUp = (e: React.PointerEvent): void => {
    const down = tapDown.current
    tapDown.current = null
    if (!down || !timeline || !vr) return
    // `PreviewContainerView`'s tap guard: while crop mode is up the canvas never
    // selects, and while a caption preview is published its `allowsHitTesting(
    // captionPreview == nil)` has the same effect; while the sampler is armed it never
    // reaches here at all (its own catcher sits above this one), but keep the store's
    // truth authoritative.
    const st = useStore.getState()
    if (cropEditing || st.chromaSampling || (st.captionPreviewEnabled && st.captionPreview)) return
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) >= DRAG_THRESHOLD) return
    const canvas = canvasRef.current
    if (!canvas) return
    const r = canvas.getBoundingClientRect()
    const p = { x: e.clientX - r.left, y: e.clientY - r.top }
    const hit = hitClipId(timeline, frame, p, vr)
    if (hit) selectClip(hit)
  }

  // The key-color sampler — `ChromaKeySamplerOverlayView` — is a transparent
  // full-canvas catcher with a crosshair cursor (unlike `getCol`'s `setNeedsDisplay`
  // there is no crosshair to invalidate: CSS owns it and the unmount clears it). A tap
  // inside the content rect reads the composited 9×9 patch under it — the preview has
  // the armed clip's chroma effect disabled via `applyChromaArmPatch`, so the pixels
  // are the un-keyed frame the original's full-res re-render would give it.
  const sampleDown = useRef<{ x: number; y: number } | null>(null)
  const sampleAt = (x: number, y: number): void => {
    const clipId = useStore.getState().chromaSampling
    const canvas = canvasRef.current
    if (!clipId || !canvas || !vr || !box) return
    const r = canvas.getBoundingClientRect()
    const rx = x - r.left
    const ry = y - r.top
    if (rx < vr.x || rx > vr.x + vr.w || ry < vr.y || ry > vr.y + vr.h) {
      beep() // `getCol`'s "outside the rect … return beep()"
      return
    }
    // View point → backing store: `box` and the canvas element are the same rect, so
    // it is a plain scale (identity when the canvas already has the timeline's aspect,
    // the normal case); `vr` above is what makes the *tap* legal, not where pixels live.
    const px = (rx / box.w) * canvas.width
    const py = (ry / box.h) * canvas.height
    const cx = Math.min(Math.max(0, Math.round(px)), canvas.width - 1)
    const cy = Math.min(Math.max(0, Math.round(py)), canvas.height - 1)
    const x0 = Math.max(0, cx - 4)
    const y0 = Math.max(0, cy - 4)
    const x1 = Math.min(canvas.width, cx + 5)
    const y1 = Math.min(canvas.height, cy + 5)
    let data: Uint8ClampedArray
    try {
      const ctx2d = canvas.getContext('2d')
      if (!ctx2d) throw new Error('no 2d context')
      data = ctx2d.getImageData(x0, y0, x1 - x0, y1 - y0).data
    } catch {
      beep()
      return
    }
    // `CIAreaAverage` over the same patch, then NSColor's HSV — the same hue the
    // preview kernel keys on (`grade.ts`'s key.chroma), red = 0.
    let rs = 0
    let gs = 0
    let bs = 0
    for (let i = 0; i < data.length; i += 4) {
      rs += data[i]
      gs += data[i + 1]
      bs += data[i + 2]
    }
    const n = data.length / 4
    const mr = rs / n / 255
    const mg = gs / n / 255
    const mb = bs / n / 255
    const mx = Math.max(mr, mg, mb)
    const mn = Math.min(mr, mg, mb)
    const d = mx - mn
    const sat = mx > 0 ? d / mx : 0
    if (sat < 0.12) {
      beep() // "hsvS < 0.12 … return beep()" — stays armed
      return
    }
    let hue = 0
    if (d > 1e-9) {
      if (mx === mr) hue = ((mg - mb) / d) % 6
      else if (mx === mg) hue = (mb - mr) / d + 2
      else hue = (mr - mg) / d + 4
      hue /= 6
      if (hue < 0) hue += 1
    }
    // Swift clears `chromaKeySamplingClipId` before the write, then one door commits
    // enabled + keyHue + tolerance + softness: `apply_effect`'s single `perform` is
    // that one undo step, and `spill` keeps whatever value the effect already had
    // (or the descriptor default when the effect is created fresh).
    setChromaSampling(null)
    void run('apply_effect', {
      clipIds: [clipId],
      effects: [{ type: 'key.chroma', enabled: true, params: { keyHue: hue, tolerance: 0.15, softness: 0.1 } }]
    })
  }

  if (!timeline || !box || !vr || slipPreview) {
    if (gesture || cropGesture) {
      // Slip preview opened underneath us — drop the gesture without committing.
      setGesture(null)
      setCropGesture(null)
      onOverride(null)
    }
    return null
  }

  // An agent can change the selection mid-drag; the gesture box follows its own clip.
  const shown =
    gesture && selectedClip && gesture.clip.id === selectedClip.id ? gesture.live : baseTransform

  // `TransformOverlayView.tiltOverlay`: a selected text clip with X/Y tilt is outlined
  // by its projected quad, with handles on the projected corners. The pivot is the
  // clip box's centre, matching `TextTiltGeometry.corners` in the renderer.
  const tiltQuad: TiltQuad | null = (() => {
    if (!selectedClip || !shown || !isTextClip(selectedClip)) return null
    if (shown.rotationX === 0 && shown.rotationY === 0) return null
    const rect = {
      x: vr.x + (shown.centerX - shown.width / 2) * vr.w,
      y: vr.y + (shown.centerY - shown.height / 2) * vr.h,
      w: shown.width * vr.w,
      h: shown.height * vr.h
    }
    const pivot = { x: vr.x + shown.centerX * vr.w, y: vr.y + shown.centerY * vr.h }
    return textTiltCorners(rect, pivot, shown, vr.w, vr.h)
  })()
  const tiltPoint = (corner: Corner): { x: number; y: number } | null => {
    if (!tiltQuad) return null
    return corner === 'topLeft' ? tiltQuad.topLeft
      : corner === 'topRight' ? tiltQuad.topRight
        : corner === 'bottomLeft' ? tiltQuad.bottomLeft
          : tiltQuad.bottomRight
  }

  // Crop overlay geometry: the group IS the clip box (rotated about its center), so the
  // crop's source-space insets map straight across it as percentages.
  const cw = shownCrop ? Math.max(0, 1 - shownCrop.left - shownCrop.right) : 0
  const ch = shownCrop ? Math.max(0, 1 - shownCrop.top - shownCrop.bottom) : 0
  const pct = (v: number): string => `${v * 100}%`
  const cL = shownCrop ? pct(shownCrop.left) : '0%'
  const cT = shownCrop ? pct(shownCrop.top) : '0%'
  const cW = pct(cw)
  const cH = pct(ch)
  const cR = shownCrop ? pct(shownCrop.left + cw) : '100%'
  const cB = shownCrop ? pct(shownCrop.top + ch) : '100%'

  // `PreviewContainerView`: `isTimeline && editor.captionPreviewEnabled ? config : nil`
  // (the port has no preview-tab switch, so only the two store fields gate the branch).
  const caption = captionEnabled && captionConfig ? captionConfig : null

  return (
    <div
      className="pv-overlay"
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
    >
      <div
        className="pv-catcher"
        onPointerDown={onTapDown}
        onPointerUp={onTapUp}
      />
      {chromaSampling ? (
        // `ChromaKeySamplerOverlayView`'s body: a transparent catcher over the whole
        // canvas (the original's `contentShape(Rectangle())`); the crosshair comes
        // from `.km-catcher` and dies with the unmount.
        <div
          className="km-catcher"
          onPointerDown={(e) => {
            sampleDown.current = { x: e.clientX, y: e.clientY }
            try {
              ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
            } catch {
              /* pointer capture unavailable */
            }
          }}
          onPointerUp={(e) => {
            const d = sampleDown.current
            sampleDown.current = null
            if (!d) return
            if (Math.hypot(e.clientX - d.x, e.clientY - d.y) >= DRAG_THRESHOLD) return
            sampleAt(e.clientX, e.clientY)
          }}
        />
      ) : cropEditing ? (
        cropClip &&
        clipRect &&
        cropTransform &&
        shownCrop && (
          <div
            className="cr-group"
            style={{
              left: clipRect.x,
              top: clipRect.y,
              width: clipRect.w,
              height: clipRect.h,
              transform: `rotate(${cropTransform.rotation}deg)`
            }}
            onPointerMove={cropMove}
            onPointerUp={(e) => cropFinish(e, false)}
            onPointerCancel={(e) => cropFinish(e, true)}
          >
            {/* Dim = clip rect minus crop rect: four bands, drawn in unrotated clip
                space inside the group Swift rotates as a whole. */}
            <span className="cr-dim" style={{ left: 0, top: 0, width: '100%', height: cT }} />
            <span className="cr-dim" style={{ left: 0, top: cB, width: '100%', bottom: 0 }} />
            <span className="cr-dim" style={{ left: 0, top: cT, width: cL, height: cH }} />
            <span className="cr-dim" style={{ left: cR, top: cT, right: 0, height: cH }} />
            {/* Rule-of-thirds guides across the crop rect. */}
            {THIRDS.map((f) => (
              <span
                key={`v${f}`}
                className="cr-third cr-third-v"
                style={{ left: pct((shownCrop.left ?? 0) + cw * f), top: cT, height: cH }}
              />
            ))}
            {THIRDS.map((f) => (
              <span
                key={`h${f}`}
                className="cr-third cr-third-h"
                style={{ top: pct((shownCrop.top ?? 0) + ch * f), left: cL, width: cW }}
              />
            ))}
            <div className="cr-border" style={{ left: cL, top: cT, width: cW, height: cH }} />
            <div
              className="cr-pan"
              style={{ left: cL, top: cT, width: cW, height: cH }}
              onPointerDown={(e) => cropBegin(e, 'cropPan', null)}
            />
            {CORNERS.map((c) => (
              <span
                key={c}
                className="cr-handle"
                style={{
                  left: c === 'topLeft' || c === 'bottomLeft' ? cL : cR,
                  top: c === 'topLeft' || c === 'topRight' ? cT : cB
                }}
                onPointerDown={(e) => cropBegin(e, 'cropResize', c)}
              />
            ))}
          </div>
        )
      ) : caption ? (
        <CaptionPreviewOverlay
          config={caption}
          size={{ w: box.w, h: box.h }}
          canvasW={timeline.width}
          canvasH={timeline.height}
        />
      ) : (
        selectedClip &&
        shown && (
          <>
            {tiltQuad ? (
              <>
                <svg className="pv-quad" width={box.w} height={box.h}>
                  <polygon
                    points={[tiltQuad.topLeft, tiltQuad.topRight, tiltQuad.bottomRight, tiltQuad.bottomLeft]
                      .map((p) => `${p.x},${p.y}`)
                      .join(' ')}
                    onPointerDown={(e) => begin(e, 'move', null)}
                    onPointerMove={move}
                    onPointerUp={(e) => finish(e, false)}
                    onPointerCancel={(e) => finish(e, true)}
                  />
                </svg>
                {CORNERS.map((c) => {
                  const pt = tiltPoint(c)
                  if (!pt) return null
                  return (
                    <span
                      key={c}
                      className={`pv-handle pv-${c === 'topLeft' ? 'tl' : c === 'topRight' ? 'tr' : c === 'bottomLeft' ? 'bl' : 'br'}`}
                      style={{ left: pt.x, top: pt.y }}
                      onPointerDown={(e) => begin(e, 'resize', c)}
                    />
                  )
                })}
              </>
            ) : (
              <div
                className="pv-box"
                style={{
                  left: vr.x + (shown.centerX - shown.width / 2) * vr.w,
                  top: vr.y + (shown.centerY - shown.height / 2) * vr.h,
                  width: shown.width * vr.w,
                  height: shown.height * vr.h,
                  transform: `rotate(${shown.rotation}deg)`
                }}
                onPointerDown={(e) => begin(e, 'move', null)}
                onPointerMove={move}
                onPointerUp={(e) => finish(e, false)}
                onPointerCancel={(e) => finish(e, true)}
              >
                {CORNERS.map((c) => (
                  <span
                    key={c}
                    className={`pv-handle pv-${c === 'topLeft' ? 'tl' : c === 'topRight' ? 'tr' : c === 'bottomLeft' ? 'bl' : 'br'}`}
                    onPointerDown={(e) => begin(e, 'resize', c)}
                  />
                ))}
              </div>
            )}
            {gesture?.guides.x && (
              <div
                className="pv-guide pv-guide-v"
                style={{ left: vr.x + vr.w / 2 - 0.5, top: vr.y, height: vr.h }}
              />
            )}
            {gesture?.guides.y && (
              <div
                className="pv-guide pv-guide-h"
                style={{ left: vr.x, top: vr.y + vr.h / 2 - 0.5, width: vr.w }}
              />
            )}
          </>
        )
      )}
    </div>
  )
}

/** The live override handed to Preview while a crop gesture is out. */
function makeCropOverride(g: CropGesture): OverlayOverride {
  // A live crop track masks the static field, so the keyframed case carries the row
  // under the playhead — what `writeCrop`'s upsert branch would write.
  const kf = hasActiveKeyframes(g.clip, 'crop')
    ? [{ property: 'crop' as const, value: g.live }]
    : undefined
  return { clipId: g.clip.id, crop: g.live, kf }
}

/**
 * One crop gesture → one tool call on release — `commitCrop`'s "Change Crop" slot.
 * `writeCrop`: a live crop track takes an upserted row under the playhead (and refuses
 * silently once the playhead has left the clip — the gesture dies before commit, in
 * `cropMove`), anything else takes the static field.
 */
async function commitCrop(g: CropGesture): Promise<void> {
  const run = useStore.getState().run
  const frame = Math.round(useStore.getState().playhead)
  if (hasActiveKeyframes(g.clip, 'crop')) {
    if (!containsFrame(g.clip, frame)) return
    await run('set_keyframes', {
      clipId: g.clip.id,
      property: 'crop',
      keyframes: upsertRow(g.clip, 'crop', frame, g.live)
    })
    return
  }
  // `set_clip_properties.crop` is partial (omitted edges keep their values) and clears
  // crop keyframes — both harmless here: the track is inactive and all four are given.
  await run('set_clip_properties', { clipIds: [g.clip.id], crop: g.live })
}

/** The live override handed to Preview while a gesture is out. */
function makeOverride(g: Gesture): OverlayOverride {
  const { clip, kind, live } = g
  const kf: NonNullable<OverlayOverride['kf']> = []
  if (kind === 'move' && hasActiveKeyframes(clip, 'position')) {
    kf.push({ property: 'position', value: { a: live.centerX - live.width / 2, b: live.centerY - live.height / 2 } })
  }
  if (kind === 'resize') {
    if (hasActiveKeyframes(clip, 'scale')) kf.push({ property: 'scale', value: { a: live.width, b: live.height } })
    // The anchored rect's center moved with it. Text takes the fontSize/auto-fit path
    // instead (the tool refits the box itself), so its static center is left alone.
    if (hasActiveKeyframes(clip, 'position') && !(isTextClip(clip) && !hasActiveKeyframes(clip, 'scale'))) {
      kf.push({ property: 'position', value: { a: live.centerX - live.width / 2, b: live.centerY - live.height / 2 } })
    }
  }
  return { clipId: clip.id, transform: live, kf: kf.length ? kf : undefined }
}

/**
 * One gesture → one tool call on release, mirroring the Inspector's `animWrite`:
 * a live keyframe track takes an upserted row under the playhead (`set_keyframes`),
 * anything else takes the static field. Text folds the factor into `fontSize`
 * (`update_text` auto-fits the box, which is the original's `fitToContent: true`).
 */
async function commitGesture(g: Gesture): Promise<void> {
  const run = useStore.getState().run
  const frame = Math.round(useStore.getState().playhead)
  const clip = g.clip
  if (g.kind === 'move') {
    if (hasActiveKeyframes(clip, 'position')) {
      const value = { a: g.live.centerX - g.live.width / 2, b: g.live.centerY - g.live.height / 2 }
      await run('set_keyframes', {
        clipId: clip.id,
        property: 'position',
        keyframes: upsertRow(clip, 'position', frame, value)
      })
      return
    }
    await run('set_clip_properties', {
      clipIds: [clip.id],
      transform: { centerX: g.live.centerX, centerY: g.live.centerY }
    })
    return
  }
  // Resize: the anchored rect grew away from its fixed corner, so the CENTER moved
  // too (`resizedTransform` derives it from the anchored edges) — the original's
  // `commitTransform` writes position and size together.
  const posKeyframed = hasActiveKeyframes(clip, 'position')
  const sizeKeyframed = hasActiveKeyframes(clip, 'scale')

  if (isTextClip(clip) && !sizeKeyframed) {
    // `applyTextStyle(fitToContent: true)` → `update_text` refits the box (x anchor
    // preserved); no position write, exactly as the original's text branch.
    const startFs = clip.textStyle?.fontSize ?? 48
    const factor = g.live.width / g.start.width
    const fontSize = Math.min(300, Math.max(12, Math.round(startFs * factor * 10) / 10))
    await run('update_text', { clipIds: [clip.id], style: { fontSize } })
    return
  }

  if (!posKeyframed && !sizeKeyframed) {
    // The common case: static position + static size in ONE call = one undo step.
    await run('set_clip_properties', {
      clipIds: [clip.id],
      transform: { centerX: g.live.centerX, centerY: g.live.centerY, width: g.live.width, height: g.live.height }
    })
    return
  }

  // A live keyframe track forces one call per property (`set_keyframes` takes a single
  // property), so resizing a keyframed clip lands two undo steps where the original's
  // grouped commit landed one — a rare edge accepted for tool-door parity.
  if (posKeyframed) {
    const value = { a: g.live.centerX - g.live.width / 2, b: g.live.centerY - g.live.height / 2 }
    await run('set_keyframes', {
      clipId: clip.id,
      property: 'position',
      keyframes: upsertRow(clip, 'position', frame, value)
    })
  } else {
    await run('set_clip_properties', {
      clipIds: [clip.id],
      transform: { centerX: g.live.centerX, centerY: g.live.centerY }
    })
  }
  if (sizeKeyframed) {
    await run('set_keyframes', {
      clipId: clip.id,
      property: 'scale',
      keyframes: upsertRow(clip, 'scale', frame, { a: g.live.width, b: g.live.height })
    })
  } else {
    await run('set_clip_properties', {
      clipIds: [clip.id],
      transform: { width: g.live.width, height: g.live.height }
    })
  }
}

/** `NSSound.beep()` — the sampler's refusal cue (gray pixel / outside the content). */
function beep(): void {
  try {
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AC) return
    const ctx = new AC()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'square'
    osc.frequency.value = 784
    gain.gain.value = 0.03
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.07)
    osc.onended = () => {
      void ctx.close()
    }
  } catch {
    /* no audio device — the refusal is silent */
  }
}

/**
 * The arm-time side of `toggleChromaKeySampling`: Swift pauses and temporarily
 * disables the clip's `key.chroma` so the sampler reads the *un-keyed* frame — but it
 * only ever snapshots that disable (`dragBefore`, reverted or superseded without an
 * undo entry). This is the same idea as a preview-only gesture override: Preview feeds
 * the compositor a patched timeline while `chromaSampling` is set, and the document
 * never sees it — the single `apply_effect` on commit is the whole undo story.
 */
export function applyChromaArmPatch(timeline: Timeline, clipId: string): Timeline {
  let touched = false
  const tracks = timeline.tracks.map((tr) => {
    const clip = tr.clips.find((c) => c.id === clipId)
    if (!clip || !clip.effects?.some((e) => e.type === 'key.chroma')) return tr
    touched = true
    return {
      ...tr,
      clips: tr.clips.map((c) =>
        c.id !== clipId || !c.effects
          ? c
          : { ...c, effects: c.effects.map((e) => (e.type === 'key.chroma' ? { ...e, enabled: false } : e)) }
      )
    }
  })
  return touched ? { ...timeline, tracks } : timeline
}
