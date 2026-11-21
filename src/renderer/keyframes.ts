/**
 * Keyframes — the UI half of `set_keyframes`.
 *
 * `AnimatableProperty`, `Clip.supportsKeyframes(for:)`, `hasActiveKeyframes`,
 * `keyframeFrames(for:)` and the lane list are ports of `Models/Keyframe.swift`;
 * `laneTarget` / `laneNavTargets` / `valueAt` are `EditorViewModel+Keyframes.swift`
 * (the Swift `navigationCache` is dropped — a track's target list is built per call
 * here, which is the same work without the invalidation bookkeeping).
 *
 * Frames are **absolute timeline frames** in this module, exactly like the Swift API —
 * `keyframeFrames(for:)` maps its clip-relative offsets through `toAbs`. The
 * `set_keyframes` tool takes clip-relative rows, so `rowsFor` / `upsertRow` /
 * `removeRow` are the only things that touch the offset, and every write they build
 * replaces one property's whole track: one UI edit, one MCP undo entry.
 */
import {
  clipEnd,
  type AnimPair,
  type Clip,
  type ClipType,
  type Crop,
  type Interpolation,
  type KeyframeTrack,
  type Timeline,
  type Track
} from '@shared/model'
import { cropAt, sampleNumberTrack, transformAt } from './compositor'

export type AnimatableProperty = 'opacity' | 'position' | 'scale' | 'rotation' | 'crop' | 'blur' | 'volume'

/**
 * `set_keyframes`' `property` argument names the gain track **`volumeDb`** (the same
 * spelling `set_clip_properties` uses); `AnimatableProperty`, and Swift's enum, call it
 * `volume`. Everything else is spelled identically on both sides.
 */
export function toolProperty(property: AnimatableProperty): string {
  return property === 'volume' ? 'volumeDb' : property
}

/** `AnimatableProperty.visualLaneOrder` — the lanes' order, top to bottom. */
export const LANE_ORDER: readonly AnimatableProperty[] = ['position', 'scale', 'rotation', 'opacity', 'blur', 'crop']

export const PROPERTY_LABEL: Record<AnimatableProperty, string> = {
  opacity: 'Opacity',
  position: 'Position',
  scale: 'Scale',
  rotation: 'Rotation',
  crop: 'Crop',
  blur: 'Blur',
  volume: 'Volume'
}

/** The visual half of `ClipType` — the set `mcp/helpers.isVisual` answers with. */
function isVisual(type: ClipType): boolean {
  return type === 'video' || type === 'image' || type === 'sequence' || type === 'text' || type === 'caption' || type === 'generator'
}

/** `Clip.supportsKeyframes(for:)`. */
export function supportsKeyframes(clip: Clip, property: AnimatableProperty): boolean {
  switch (property) {
    case 'volume':
      return clip.mediaType === 'audio'
    case 'position':
    case 'rotation':
    case 'opacity':
    case 'blur':
      return isVisual(clip.mediaType)
    case 'scale':
      return (
        clip.mediaType === 'video' ||
        clip.mediaType === 'image' ||
        clip.mediaType === 'sequence' ||
        clip.mediaType === 'text' ||
        clip.mediaType === 'caption' ||
        clip.mediaType === 'generator'
      )
    case 'crop':
      return (
        clip.mediaType === 'video' ||
        clip.mediaType === 'image' ||
        clip.mediaType === 'sequence' ||
        clip.mediaType === 'generator'
      )
  }
}

/** `AnimatableProperty.lanes(for:)` — audio tracks never carry lanes (volume has its own button). */
export function lanesForTrack(track: Track): AnimatableProperty[] {
  if (track.type === 'audio') return []
  return LANE_ORDER.filter((property) => track.clips.some((clip) => supportsKeyframes(clip, property)))
}

type AnyTrack = KeyframeTrack<number> | KeyframeTrack<AnimPair> | KeyframeTrack<Crop>

function blurParam(clip: Clip): { value?: number; track?: KeyframeTrack<number> } | undefined {
  return clip.effects?.find((e) => e.type === 'blur.gaussian')?.params.radius
}

/** Static blur radius — `ToolExecutor.staticBlurRadius`: text and caption clips keep it on the style. */
function staticBlurRadius(clip: Clip): number {
  if (clip.mediaType === 'text' || clip.mediaType === 'caption') return clip.textStyle?.blur ?? 0
  return blurParam(clip)?.value ?? 0
}

/** The clip's track for a property, if it is populated. */
export function keyframeTrackOf(clip: Clip, property: AnimatableProperty): AnyTrack | undefined {
  switch (property) {
    case 'opacity':
      return clip.opacityTrack
    case 'position':
      return clip.positionTrack
    case 'scale':
      return clip.scaleTrack
    case 'rotation':
      return clip.rotationTrack
    case 'crop':
      return clip.cropTrack
    case 'volume':
      return clip.volumeTrack
    case 'blur': {
      const track = blurParam(clip)?.track
      return track && track.keyframes.length ? track : undefined
    }
  }
}

/** `Clip.keyframeFrames(for:)` — absolute timeline frames, ascending. */
export function keyframeFrames(clip: Clip, property: AnimatableProperty): number[] {
  const track = keyframeTrackOf(clip, property)
  if (!track) return []
  return track.keyframes.map((kf) => clip.startFrame + kf.frame)
}

/** `Clip.hasActiveKeyframes(for:)`. */
export function hasActiveKeyframes(clip: Clip, property: AnimatableProperty): boolean {
  const track = keyframeTrackOf(clip, property)
  return !!track && track.keyframes.length > 0
}

export function hasKeyframeAt(clip: Clip, property: AnimatableProperty, frame: number): boolean {
  return keyframeFrames(clip, property).includes(frame)
}

/** `Clip.contains(timelineFrame:)` — half-open, like the original. */
export function containsFrame(clip: Clip, frame: number): boolean {
  return frame >= clip.startFrame && frame < clipEnd(clip)
}

/** `EditorViewModel.keyframeLaneTarget` — the clip under `frame` that the property can ride. */
export function laneTarget(track: Track | undefined | null, property: AnimatableProperty, frame: number): Clip | undefined {
  return track?.clips.find((clip) => containsFrame(clip, frame) && supportsKeyframes(clip, property))
}

export interface LaneNavTarget {
  clipId: string
  /** absolute timeline frame */
  frame: number
}

/** `cachedKeyframeLaneNavigationTargets` — every keyframe of every eligible clip on the track. */
export function laneNavTargets(track: Track | undefined | null, property: AnimatableProperty): LaneNavTarget[] {
  if (!track) return []
  const out: LaneNavTarget[] = []
  for (const clip of track.clips) {
    if (!supportsKeyframes(clip, property)) continue
    for (const frame of keyframeFrames(clip, property)) out.push({ clipId: clip.id, frame })
  }
  out.sort((a, b) => (a.frame === b.frame ? (a.clipId < b.clipId ? -1 : a.clipId > b.clipId ? 1 : 0) : a.frame - b.frame))
  return out
}

/**
 * `keyframeLaneNavigationTargets(around:)` — the pair either side of `frame`.
 *
 * Both neighbours are **strictly** off the playhead, the way Swift's binary search
 * lands: `previousIndex` is the last target *before* `frame` and `nextIndex` the first
 * one *after* it, so a keyframe sitting exactly under the playhead is neither — ‹ steps
 * past it instead of re-selecting it, and › does not hand back the frame you are on.
 */
export function navAround(targets: LaneNavTarget[], frame: number): { prev: LaneNavTarget | null; next: LaneNavTarget | null } {
  let prev: LaneNavTarget | null = null
  let next: LaneNavTarget | null = null
  for (const target of targets) {
    if (target.frame < frame) prev = target
    else if (target.frame > frame) {
      next = target
      break
    }
    // frame === playhead: neither neighbour — keep walking to the next target.
  }
  return { prev, next }
}

export type PropertyValue = number | AnimPair | Crop

/** `Clip.volume` is linear gain; every keyframe and field on the UI side is dB. */
export function volumeDb(clip: Clip): number {
  return Math.max(-60, Math.min(15, 20 * Math.log10(Math.max(1e-4, clip.volume))))
}

/**
 * The value a stamp would capture at `frame` — the same sampling the preview
 * composites with (`transformAt` / `cropAt` / `sampleNumberTrack`), so what you see
 * is what the keyframe keeps.
 */
export function valueAt(clip: Clip, property: AnimatableProperty, frame: number): PropertyValue {
  const rel = frame - clip.startFrame
  switch (property) {
    case 'opacity':
      return sampleNumberTrack(clip.opacityTrack, rel, clip.opacity)
    case 'rotation':
      return sampleNumberTrack(clip.rotationTrack, rel, clip.transform.rotation)
    case 'volume':
      return sampleNumberTrack(clip.volumeTrack, rel, volumeDb(clip))
    case 'blur':
      return sampleNumberTrack(blurParam(clip)?.track, rel, staticBlurRadius(clip))
    case 'position': {
      const t = transformAt(clip, frame)
      return { a: t.centerX - t.width / 2, b: t.centerY - t.height / 2 }
    }
    case 'scale': {
      const t = transformAt(clip, frame)
      return { a: t.width, b: t.height }
    }
    case 'crop':
      return cropAt(clip, frame)
  }
}

/** One line for a lane header / field read-out. Position reads in canvas pixels, like `ScrubbableNumberField`. */
export function formatValue(property: AnimatableProperty, value: PropertyValue, timeline?: Timeline | null): string {
  switch (property) {
    case 'opacity':
      return (value as number).toFixed(2)
    case 'rotation':
      return `${Math.round(value as number)}°`
    case 'volume':
      return `${(value as number).toFixed(1)} dB`
    case 'blur':
      return `${Math.round(value as number)}px`
    case 'position': {
      const p = value as AnimPair
      return `${Math.round(p.a * (timeline?.width ?? 1920))}, ${Math.round(p.b * (timeline?.height ?? 1080))}`
    }
    case 'scale': {
      const p = value as AnimPair
      return `${Math.round(p.a * 100)}%`
    }
    case 'crop': {
      const c = value as Crop
      return [c.top, c.right, c.bottom, c.left].map((n) => Math.round(n * 100)).join('/')
    }
  }
}

/** `[rel, …values, interp]` — the exact row shape `parseKeyframeRows` expects. */
function rowOf(property: AnimatableProperty, rel: number, value: PropertyValue, interp: Interpolation): unknown[] {
  switch (property) {
    case 'position':
    case 'scale': {
      const p = value as AnimPair
      return [rel, p.a, p.b, interp]
    }
    case 'crop': {
      const c = value as Crop
      return [rel, c.top, c.right, c.bottom, c.left, interp]
    }
    default:
      return [rel, value as number, interp]
  }
}

/** The clip's whole track, as replacement rows. */
export function rowsFor(clip: Clip, property: AnimatableProperty): unknown[][] {
  const track = keyframeTrackOf(clip, property)
  if (!track) return []
  return track.keyframes.map((kf) => rowOf(property, kf.frame, kf.value, kf.interpolationOut))
}

/** Add or replace the keyframe at `frame` (absolute) — `upsertKeyframe`, one row swap. */
export function upsertRow(clip: Clip, property: AnimatableProperty, frame: number, value: PropertyValue): unknown[][] {
  const rel = frame - clip.startFrame
  const existing = keyframeTrackOf(clip, property)
  const interp = existing?.keyframes.find((kf) => kf.frame === rel)?.interpolationOut ?? 'smooth'
  const rest = rowsFor(clip, property).filter((row) => row[0] !== rel)
  const rows = [...rest, rowOf(property, rel, value, interp)]
  rows.sort((a, b) => (a[0] as number) - (b[0] as number))
  return rows
}

/** Drop the keyframe at `frame` (absolute); an empty result clears the track. */
export function removeRow(clip: Clip, property: AnimatableProperty, frame: number): unknown[][] {
  const rel = frame - clip.startFrame
  return rowsFor(clip, property).filter((row) => row[0] !== rel)
}

/**
 * Slide a keyframe along its clip — `TimelineInputController`'s `KeyframeDrag`. The row's
 * value and interpolation ride along untouched; only its offset changes.
 */
export function moveRow(clip: Clip, property: AnimatableProperty, from: number, to: number): unknown[][] {
  const fromRel = from - clip.startFrame
  const toRel = to - clip.startFrame
  const rows = rowsFor(clip, property)
  const index = rows.findIndex((row) => row[0] === fromRel)
  if (index === -1) return rows
  const moved = [toRel, ...rows[index].slice(1)]
  const out = rows.filter((_, i) => i !== index)
  out.push(moved)
  out.sort((a, b) => (a[0] as number) - (b[0] as number))
  return out
}
