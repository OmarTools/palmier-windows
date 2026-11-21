/**
 * Timeline-scoped tools: frame inspection, timeline creation/switching, markers, project settings.
 */
import {
  ToolOutput, ok, err, validateUnknownKeys, optInt, optBool, optString,
  optEnum, requireString, parseColor, colorToHex, ToolError
} from '../helpers'
import { store, evenSize, qualityShortEdge, parseAspectRatio } from '../../store'
import * as ops from '../../ops'
import { renderTimelineFrame } from '../../framebridge'
import {
  makeTimeline, makeTrack, newId, ID_PREFIXES, clipEnd, Clip, Timeline, RGBA, TimelineMarker
} from '@shared/model'

const MAX_SAMPLE_FRAMES = 12
const DEFAULT_SAMPLE_FRAMES = 6

export const inspectTimeline = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  validateUnknownKeys(args, ['startFrame', 'endFrame', 'maxFrames', 'depth'])
  const startFrame = optInt(args, 'startFrame') ?? 0
  const endFrame = optInt(args, 'endFrame')
  const maxFrames = Math.min(MAX_SAMPLE_FRAMES, Math.max(1, optInt(args, 'maxFrames') ?? DEFAULT_SAMPLE_FRAMES))
  const depth = optEnum(args, 'depth', ['summary', 'full'] as const) ?? 'summary'

  const timeline = store.activeTimeline()
  const total = ops.timelineEnd(timeline)
  if (startFrame < 0) throw new ToolError('startFrame must be >= 0.')

  let frames: number[]
  if (endFrame === undefined) {
    frames = [Math.min(startFrame, Math.max(0, total - 1))]
  } else {
    if (endFrame <= startFrame) throw new ToolError('endFrame must be greater than startFrame.')
    const clampedEnd = Math.min(endFrame, Math.max(startFrame + 1, total))
    const count = Math.min(maxFrames, clampedEnd - startFrame)
    if (count <= 0) throw new ToolError(`No frames in [${startFrame}, ${endFrame}).`)
    frames = []
    for (let i = 0; i < count; i++) {
      frames.push(Math.round(startFrame + ((clampedEnd - startFrame - 1) * i) / Math.max(1, count - 1)))
    }
  }

  const results: Record<string, unknown>[] = []
  for (const frame of frames) {
    const dataUrl = await renderTimelineFrame({
      timelineId: timeline.id, frame, grid: true,
      width: Math.min(960, timeline.width), height: Math.round((Math.min(960, timeline.width) * timeline.height) / timeline.width)
    })
    results.push({
      frame,
      timecode: ops.timecode(frame, timeline.fps),
      seconds: Math.round((frame / timeline.fps) * 1000) / 1000,
      image: dataUrl,
      visibleClips: visibleClipsAt(timeline, frame)
    })
  }

  return ok({
    timelineId: timeline.id,
    fps: timeline.fps,
    width: timeline.width,
    height: timeline.height,
    totalFrames: total,
    frames: results,
    // depth:'full' — the complete serialized timeline (every track, every clip with
    // all fields: transform, effects, keyframes, text, animation, transitions). The
    // answer to "I need to reason about the exact state" without writing a helper.
    ...(depth === 'full' ? { timeline: JSON.parse(JSON.stringify(timeline)) as unknown } : {}),
    note: depth === 'full'
      ? 'timeline carries the complete serialized timeline (all clip fields). Each frame is the composited image with a 0–1 grid.'
      : 'Each frame is the composited timeline image with a 0–1 coordinate grid; visibleClips lists clip ids top-down (track 0 first). Pass depth:"full" for the complete serialized timeline.'
  })
}

/** Top-down (track 0 = topmost) list of clips present at a frame. */
function visibleClipsAt(timeline: Timeline, frame: number): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  timeline.tracks.forEach((track, index) => {
    if (track.hidden) return
    for (const clip of track.clips) {
      if (frame >= clip.startFrame && frame < clipEnd(clip)) {
        out.push({
          clipId: clip.id, track: track.id, trackIndex: index,
          type: clip.mediaType, startFrame: clip.startFrame, endFrame: clipEnd(clip)
        })
      }
    }
  })
  return out
}

// ---------------------------------------------------------------------------

export const createTimeline = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['name', 'from'])
  const name = optString(args, 'name')
  const from = optString(args, 'from')

  return store.perform('Create Timeline', () => {
    let source: Timeline | undefined
    if (from) {
      source = store.timelineById(from)
      if (!source) throw new ToolError(`Unknown timelineId: ${from}`)
    }
    const active = store.activeTimeline()

    let created: Timeline
    if (source) {
      // Full copy — every id is new (the versioning primitive).
      const copy = structuredClone(source)
      const remap = new Map<string, string>()
      copy.id = newId(ID_PREFIXES.timeline)
      copy.name = name ?? `${source.name} copy`
      for (const track of copy.tracks) {
        const oldTrackId = track.id
        track.id = newId(ID_PREFIXES.track)
        remap.set(oldTrackId, track.id)
        for (const clip of track.clips) clip.id = newId(ID_PREFIXES.clip)
      }
      void remap
      created = copy
    } else {
      created = makeTimeline({
        id: newId(ID_PREFIXES.timeline),
        name: name ?? `Timeline ${store.doc.timelines.length + 1}`,
        fps: active.fps, width: active.width, height: active.height
      })
      created.tracks = [
        makeTrack({ id: newId(ID_PREFIXES.track), type: 'video', name: 'V1' }),
        makeTrack({ id: newId(ID_PREFIXES.track), type: 'audio', name: 'A1' })
      ]
    }

    store.doc.timelines.push(created)
    store.doc.activeTimelineId = created.id
    store.doc.openTimelineIds ??= []
    store.doc.openTimelineIds.push(created.id)

    return ok({
      timelineId: created.id,
      name: created.name,
      fps: created.fps,
      width: created.width,
      height: created.height,
      trackCount: created.tracks.length,
      totalFrames: ops.timelineEnd(created),
      duplicated: !!source,
      activeTimelineId: created.id
    })
  })
}

export const setActiveTimeline = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['timelineId'])
  const timelineId = requireString(args, 'timelineId')
  const tl = store.setActiveTimeline(timelineId)
  return ok({
    activeTimelineId: tl.id, name: tl.name, fps: tl.fps,
    width: tl.width, height: tl.height, totalFrames: ops.timelineEnd(tl),
    note: 'Re-read get_timeline — every read/edit tool now targets this timeline.'
  })
}

// ---------------------------------------------------------------------------

const MARKER_STATUS_VALUES = ['open', 'review', 'resolved'] as const

/**
 * `timelineMarkerDict` from `ToolExecutor+Timeline.swift` — the receipt shape for
 * manage_markers and the get_timeline `markers` projection. Colors are upper-case
 * `#RRGGBBAA`.
 */
export function markerDict(m: TimelineMarker): Record<string, unknown> {
  return {
    markerId: m.id,
    name: m.name,
    startFrame: m.startFrame,
    endFrame: m.startFrame + m.durationFrames,
    durationFrames: m.durationFrames,
    color: colorToHex(m.color, true).toUpperCase(),
    comment: m.comment,
    status: m.status
  }
}

/** Marker frames always sort by (startFrame, id), as `changeTimelineMarkers` does. */
function sortMarkers(markers: TimelineMarker[]): void {
  markers.sort((a, b) => (a.startFrame - b.startFrame) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** `validatedTimelineMarker`: trim the name (stored trimmed), enforce name/comment/frames limits. */
function validateMarker(marker: TimelineMarker): void {
  const name = marker.name.trim()
  if (!name || [...name].length > 120 || /[\p{Cc}]/u.test(name) || name.includes('\u2028') || name.includes('\u2029')) {
    throw new ToolError('Marker names must be non-empty single lines of at most 120 characters.')
  }
  if ([...marker.comment].length > 4000) {
    throw new ToolError('Marker comments must be at most 4000 characters.')
  }
  const components = [marker.color.r, marker.color.g, marker.color.b, marker.color.a]
  if (
    marker.startFrame < 0 || marker.durationFrames < 0 ||
    !Number.isSafeInteger(marker.startFrame + marker.durationFrames) ||
    !components.every((c) => Number.isFinite(c) && c >= 0 && c <= 1)
  ) {
    throw new ToolError('Marker frames must be non-negative integer ranges and every ID must exist.')
  }
  marker.name = name
}

/** `firstNonFiniteNumberPath`: any non-finite number anywhere in the args, path-prefixed. */
function firstNonFinitePath(value: unknown, path: string): string | undefined {
  if (typeof value === 'number' && !Number.isFinite(value)) return path
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = firstNonFinitePath(value[i], `${path}[${i}]`)
      if (hit) return hit
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const hit = firstNonFinitePath(v, `${path}.${k}`)
      if (hit) return hit
    }
  }
  return undefined
}

/** Decode `args` the way `decodeToolArgs` + `ManageMarkersInput` do, in declaration order. */
function decodeMarkerArgs(args: Record<string, unknown>): {
  action: string; markerId?: string; name?: string; startFrame?: number;
  durationFrames?: number; color?: string; comment?: string; status?: string;
} {
  validateUnknownKeys(args, ['action', 'markerId', 'name', 'startFrame', 'durationFrames', 'color', 'comment', 'status'], 'manage_markers')

  // decodeToolArgs scans for non-finite numbers before decoding any field.
  const badPath = firstNonFinitePath(args, 'manage_markers')
  if (badPath) throw new ToolError(`${badPath}: value must be finite`)

  const str = (key: string, required: boolean): string | undefined => {
    const v = args[key]
    if (v === undefined || v === null) {
      if (required) {
        if (v === null) throw new ToolError(`manage_markers.${key}: missing required String value`)
        throw new ToolError(`manage_markers: missing required field '${key}'`)
      }
      return undefined
    }
    if (typeof v !== 'string') throw new ToolError(`manage_markers.${key}: expected String, got something else`)
    return v
  }
  const int = (key: string): number | undefined => {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'number') throw new ToolError(`manage_markers.${key}: expected Int, got something else`)
    if (!Number.isInteger(v)) throw new ToolError(`manage_markers.${key}: expected Int, got something else`)
    return v
  }

  // Declaration order of ManageMarkersInput: action, markerId, name, startFrame,
  // durationFrames, color, comment, status.
  const action = str('action', true)!
  const markerId = str('markerId', false)
  const name = str('name', false)
  const startFrame = int('startFrame')
  const durationFrames = int('durationFrames')
  const color = str('color', false)
  const comment = str('comment', false)
  const status = str('status', false)
  return { action, markerId, name, startFrame, durationFrames, color, comment, status }
}

export const manageMarkers = (args: Record<string, unknown>): ToolOutput => {
  const input = decodeMarkerArgs(args)

  // status is validated before the action switch, exactly as in the original.
  const status = input.status === undefined
    ? undefined
    : (MARKER_STATUS_VALUES as readonly string[]).includes(input.status)
      ? input.status as (typeof MARKER_STATUS_VALUES)[number]
      : (() => { throw new ToolError('status must be open, review, or resolved.') })()

  if (!['create', 'update', 'delete'].includes(input.action)) {
    throw new ToolError('action must be create, update, or delete.')
  }
  const action = input.action as 'create' | 'update' | 'delete'
  const label = action === 'create' ? 'Add Marker (Agent)' : action === 'update' ? 'Change Marker (Agent)' : 'Delete Marker (Agent)'

  return ok(store.perform(label, () => {
    const timeline = store.activeTimeline()

    if (action === 'delete') {
      if (input.markerId === undefined) throw new ToolError('delete requires markerId.')
      const idx = timeline.markers.findIndex((m) => m.id === input.markerId)
      // An unknown id surfaces as the generic frames/ids message (invalidRange catch).
      if (idx === -1) throw new ToolError('Marker frames must be non-negative integer ranges and every ID must exist.')
      timeline.markers.splice(idx, 1)
      sortMarkers(timeline.markers)
      return { deletedMarkerId: input.markerId }
    }

    if (action === 'update') {
      const hasPatch = input.name !== undefined || input.startFrame !== undefined ||
        input.durationFrames !== undefined || input.color !== undefined ||
        input.comment !== undefined || input.status !== undefined
      if (input.markerId === undefined || !hasPatch) {
        throw new ToolError('update requires markerId and at least one field to change.')
      }
      const idx = timeline.markers.findIndex((m) => m.id === input.markerId)
      if (idx === -1) throw new ToolError(`Unknown markerId '${input.markerId}'.`)
      const before = JSON.stringify(timeline.markers)
      const marker = timeline.markers[idx]
      if (input.name !== undefined) marker.name = input.name
      if (input.startFrame !== undefined) marker.startFrame = input.startFrame
      if (input.durationFrames !== undefined) marker.durationFrames = input.durationFrames
      if (input.color !== undefined) marker.color = parseColor(input.color, 'color')
      if (input.comment !== undefined) marker.comment = input.comment
      if (status !== undefined) marker.status = status
      validateMarker(marker)
      sortMarkers(timeline.markers)
      // `changeTimelineMarkers` returns an empty receipt (→ noOp, no undo) when
      // the validated marker equals the stored one.
      if (JSON.stringify(timeline.markers) === before) return { noOp: true }
      return { updated: markerDict(marker) }
    }

    // create
    if (input.name === undefined || input.startFrame === undefined) {
      throw new ToolError('create requires name and startFrame.')
    }
    const marker: TimelineMarker = {
      id: newId(ID_PREFIXES.marker),
      name: input.name,
      startFrame: input.startFrame,
      durationFrames: input.durationFrames ?? 0,
      color: input.color !== undefined ? parseColor(input.color, 'color') : { r: 0, g: 0.478, b: 1, a: 1 },
      comment: input.comment ?? '',
      status: status ?? 'open'
    }
    validateMarker(marker)
    timeline.markers.push(marker)
    sortMarkers(timeline.markers)
    return { created: markerDict(marker) }
  }))
}

// ---------------------------------------------------------------------------

export const setProjectSettings = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['fps', 'width', 'height', 'aspectRatio', 'quality'])
  const fps = optInt(args, 'fps')
  const width = optInt(args, 'width')
  const height = optInt(args, 'height')
  const aspectRatio = optString(args, 'aspectRatio')
  const quality = optEnum(args, 'quality', ['720p', '1080p', '2K', '4K'] as const)

  if (fps !== undefined && (fps < 1 || fps > 120)) throw new ToolError('fps must be between 1 and 120.')
  const exactRes = width !== undefined || height !== undefined
  if (exactRes && (width === undefined || height === undefined)) {
    throw new ToolError('width and height must be provided together for an exact resolution.')
  }
  if (exactRes && (aspectRatio !== undefined || quality !== undefined)) {
    throw new ToolError('Explicit width/height cannot be combined with aspectRatio or quality.')
  }
  if (exactRes && (width! < 2 || height! < 2)) throw new ToolError('width and height must be at least 2 pixels.')

  return ok(store.perform('Change Project Settings', () => {
    const before = store.doc.timelines.map((t) => ({ id: t.id, fps: t.fps, width: t.width, height: t.height }))
    const changes: string[] = []

    // --- resolution -------------------------------------------------------
    if (exactRes || aspectRatio || quality) {
      for (const timeline of store.doc.timelines) {
        let nw = width ?? timeline.width
        let nh = height ?? timeline.height
        if (aspectRatio) {
          const r = parseAspectRatio(aspectRatio)
          if (!r) throw new ToolError(`Invalid aspectRatio '${aspectRatio}'. Expected width:height, e.g. '16:9'.`)
          const shortEdge = qualityShortEdge(quality) ?? Math.min(timeline.width, timeline.height)
          if (r.w >= r.h) { nh = shortEdge; nw = Math.round((shortEdge * r.w) / r.h) }
          else { nw = shortEdge; nh = Math.round((shortEdge * r.h) / r.w) }
        } else if (quality) {
          const shortEdge = qualityShortEdge(quality)!
          const ar = timeline.width / timeline.height
          if (ar >= 1) { nh = shortEdge; nw = Math.round(shortEdge * ar) }
          else { nw = shortEdge; nh = Math.round(shortEdge / ar) }
        }
        nw = evenSize(nw); nh = evenSize(nh)
        if (nw !== timeline.width || nh !== timeline.height) {
          refitTransforms(timeline, timeline.width, timeline.height, nw, nh)
          timeline.width = nw
          timeline.height = nh
          changes.push(`${timeline.name}: ${nw}×${nh}`)
        }
      }
    }

    // --- fps --------------------------------------------------------------
    if (fps !== undefined && fps > 0) {
      for (const timeline of store.doc.timelines) {
        if (timeline.fps === fps) continue
        const factor = fps / timeline.fps
        rescaleTimelineFrames(timeline, factor)
        timeline.fps = fps
        changes.push(`${timeline.name}: ${fps} fps`)
      }
      const viewStates = store.doc.viewStates
      if (viewStates) {
        for (const vs of Object.values(viewStates)) {
          if (typeof vs.playheadFrame === 'number') vs.playheadFrame = Math.round(vs.playheadFrame * (fps / (before[0]?.fps ?? fps)))
        }
      }
    }

    for (const t of store.doc.timelines) t.settingsConfigured = true

    if (!changes.length) throw new ToolError('No changes requested — pass fps, width/height, aspectRatio, or quality.')

    const active = store.activeTimeline()
    return {
      changed: changes,
      settings: store.doc.timelines.map((t) => ({
        timelineId: t.id, name: t.name, fps: t.fps, width: t.width, height: t.height,
        aspectRatio: `${t.width}:${t.height}`
      })),
      totalFrames: ops.timelineEnd(active),
      note: 'Frame positions were rescaled on fps change; transforms were re-fitted on resolution change.'
    }
  }))
}

/** Scale every stored frame number by `factor` (fps change), re-clamping so clips never overlap. */
function rescaleTimelineFrames(timeline: Timeline, factor: number): void {
  if (factor === 1) return
  const scale = (n: number) => Math.round(n * factor)

  for (const track of timeline.tracks) {
    const sorted = [...track.clips].sort((a, b) => a.startFrame - b.startFrame)
    for (const clip of sorted) {
      clip.startFrame = Math.max(0, scale(clip.startFrame))
      clip.durationFrames = Math.max(1, scale(clip.durationFrames))
      clip.trimStartFrame = scale(clip.trimStartFrame)
      clip.trimEndFrame = scale(clip.trimEndFrame)
      clip.fadeInFrames = scale(clip.fadeInFrames)
      clip.fadeOutFrames = scale(clip.fadeOutFrames)
      rescaleKeyframes(clip, factor)
      clampFades(clip)
    }
    // re-clamp so rounding never leaves overlapping clips
    sorted.sort((a, b) => a.startFrame - b.startFrame)
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]
      const cur = sorted[i]
      const prevEnd = prev.startFrame + prev.durationFrames
      if (cur.startFrame < prevEnd) {
        const overlap = prevEnd - cur.startFrame
        cur.startFrame = prevEnd
        cur.durationFrames = Math.max(1, cur.durationFrames - overlap)
      }
    }
    track.clips = sorted
  }

  for (const marker of timeline.markers) {
    marker.startFrame = scale(marker.startFrame)
    marker.durationFrames = marker.durationFrames > 0 ? Math.max(1, scale(marker.durationFrames)) : 0
  }
}

function rescaleKeyframes(clip: Clip, factor: number): void {
  const scaleTrack = (track: { keyframes: { frame: number }[] } | undefined) => {
    if (!track) return
    for (const kf of track.keyframes) kf.frame = Math.round(kf.frame * factor)
    track.keyframes.sort((a, b) => a.frame - b.frame)
  }
  scaleTrack(clip.opacityTrack as any)
  scaleTrack(clip.positionTrack as any)
  scaleTrack(clip.scaleTrack as any)
  scaleTrack(clip.rotationTrack as any)
  scaleTrack(clip.cropTrack as any)
  scaleTrack(clip.volumeTrack as any)
  for (const effect of clip.effects ?? []) {
    for (const param of Object.values(effect.params)) {
      if (param.track) scaleTrack(param.track as any)
    }
  }
  clampKeyframesToDuration(clip)
}

export function clampKeyframesToDuration(clip: Clip): void {
  const clampTrack = <T extends { keyframes: { frame: number }[] }>(track: T | undefined, allowLast: boolean): T | undefined => {
    if (!track) return track
    const kept = track.keyframes.filter((k) => k.frame >= 0 && k.frame < clip.durationFrames)
    if (allowLast && kept.length) {
      const last = kept[kept.length - 1]
      if (last.frame > clip.durationFrames - 1) last.frame = Math.max(0, clip.durationFrames - 1)
    }
    track.keyframes = kept
    return track.keyframes.length ? track : (undefined as unknown as T)
  }
  clip.opacityTrack = clampTrack(clip.opacityTrack, false) as any
  clip.positionTrack = clampTrack(clip.positionTrack, false) as any
  clip.scaleTrack = clampTrack(clip.scaleTrack, false) as any
  clip.rotationTrack = clampTrack(clip.rotationTrack, false) as any
  clip.cropTrack = clampTrack(clip.cropTrack, false) as any
  clip.volumeTrack = clampTrack(clip.volumeTrack, false) as any
  if (!clip.opacityTrack) delete (clip as any).opacityTrack
  if (!clip.positionTrack) delete (clip as any).positionTrack
  if (!clip.scaleTrack) delete (clip as any).scaleTrack
  if (!clip.rotationTrack) delete (clip as any).rotationTrack
  if (!clip.cropTrack) delete (clip as any).cropTrack
  if (!clip.volumeTrack) delete (clip as any).volumeTrack
}

export function clampFades(clip: Clip): void {
  clip.fadeInFrames = Math.max(0, Math.min(clip.fadeInFrames, clip.durationFrames))
  clip.fadeOutFrames = Math.max(0, Math.min(clip.fadeOutFrames, clip.durationFrames - clip.fadeInFrames))
}

/** Keep on-screen pixel framing when the canvas aspect changes. */
function refitTransforms(timeline: Timeline, oldW: number, oldH: number, newW: number, newH: number): void {
  const oldAspect = oldW / oldH
  const newAspect = newW / newH
  if (Math.abs(oldAspect - newAspect) < 1e-6) return
  const widthScale = oldAspect / newAspect
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.mediaType === 'text' || clip.mediaType === 'caption') continue
      clip.transform.width *= widthScale
      clip.transform.centerX = 0.5 + (clip.transform.centerX - 0.5) * widthScale
    }
  }
}

export { err }
