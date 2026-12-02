/**
 * Clip & track MCP tools — port of `ToolExecutor+Clips.swift`, `ToolExecutor+Layout.swift`
 * and `ToolExecutor+Sync.swift`, on top of the pure engines in `src/main/ops.ts`.
 *
 * Every mutating tool validates everything up front and then runs its whole body inside
 * ONE `store.perform(action, work)` call, so a call is always a single undo step and any
 * late `ToolError` rolls the document back (no partial state).
 *
 * Result shape is consistent across tools: `{ clips: ClipRow[], summary }` plus
 * tool-specific extras (`delta` info, counts, receipts…). Clip rows are post-mutation so
 * the agent can keep editing without re-reading `get_timeline`.
 */
import {
  ToolOutput, ToolError, ok, validateUnknownKeys,
  requireString, optString, optInt, optNumber, optBool, optEnum, reqEnum,
  optStringArray, optObject, parseColor,
  resolveClips, newClipId, zoneTrackIndex, isVisual,
  store, clipEnd,
  Clip, Timeline, Track, KeyframeTrack, AnimPair, Crop, Effect
} from '../helpers'
import * as ops from '../../ops'
import {
  BlendMode, Interpolation, Transform, ID_PREFIXES, newId, normalizeTrackName,
  defaultTransform, defaultCrop, makeClip,
  ClipType, TimelineMarker, Keyframe, MediaManifestEntry, MulticamGroup,
  ClipTransition, TransitionType
} from '@shared/model'
import { EFFECT_CANONICAL_ORDER } from '@shared/effects'
import { getSettings } from '../../settings'

// ---------------------------------------------------------------------------
// shared vocabulary
// ---------------------------------------------------------------------------

/** Every blend mode accepted by `set_clip_properties` (mirrors `BlendMode.allCases`). */
const BLEND_MODE_LIST: readonly BlendMode[] = [
  'normal', 'darken', 'multiply', 'colorBurn', 'lighten', 'screen', 'colorDodge',
  'overlay', 'softLight', 'hardLight', 'difference', 'exclusion',
  'hue', 'saturation', 'color', 'luminosity'
]

const KEYFRAME_PROPERTIES = ['volumeDb', 'opacity', 'rotation', 'position', 'scale', 'crop', 'blur'] as const
type KeyframeProperty = (typeof KEYFRAME_PROPERTIES)[number]

const KEYFRAME_INTERPS = ['linear', 'hold', 'smooth'] as const
const FADE_INTERPS = ['linear', 'smooth'] as const

const VOLUME_FLOOR_DB = -60
const VOLUME_CEILING_DB = 15
const STILL_DEFAULT_SECONDS = 5

export interface ClipRow {
  clipId: string
  trackId: string
  trackIndex: number
  type: ClipType
  mediaRef: string
  startFrame: number
  endFrame: number
  durationFrames: number
  linkGroupId?: string
}

interface FrameRange { start: number; end: number }

// ---------------------------------------------------------------------------
// small shared helpers
// ---------------------------------------------------------------------------

/** Run a helper inside a nested-object path so its error message carries the path prefix. */
function inPath<T>(path: string, fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    if (e instanceof ToolError && !e.message.startsWith(path)) throw new ToolError(`${path}: ${e.message}`)
    throw e
  }
}

function requireEntry(args: unknown, path: string): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ToolError(`${path} must be an object`)
  return args as Record<string, unknown>
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new ToolError(`Missing or empty '${label}' array`)
  if (!value.length) throw new ToolError(`Missing or empty '${label}' array`)
  return value
}

const zoneOf = (type: ClipType): 'audio' | 'visual' => (type === 'audio' ? 'audio' : 'visual')

/** Asset/track compatibility: equal types, both visual — or an audio-capable source on an audio track. */
function trackAccepts(srcType: ClipType, hasAudio: boolean, trackType: ClipType): boolean {
  if (trackType === 'audio') {
    if (srcType === 'audio') return true
    if ((srcType === 'video' || srcType === 'sequence') && hasAudio) return true
    return false
  }
  return isVisual(srcType) && srcType !== 'audio'
}

function tracksCompatible(a: ClipType, b: ClipType): boolean {
  return a === b || (isVisual(a) && isVisual(b))
}

function trackLabel(track: Track, index: number): string {
  return track.name ?? `${track.type === 'audio' ? 'A' : 'V'}${index + 1}`
}

function locate(timeline: Timeline, clipId: string): { track: Track; trackIndex: number; clip: Clip } {
  for (let i = 0; i < timeline.tracks.length; i++) {
    const track = timeline.tracks[i]
    const clip = track.clips.find((c) => c.id === clipId)
    if (clip) return { track, trackIndex: i, clip }
  }
  throw new ToolError(`Unknown clipId: ${clipId}`)
}

function peek(timeline: Timeline, clipId: string): { track: Track; trackIndex: number; clip: Clip } | undefined {
  for (let i = 0; i < timeline.tracks.length; i++) {
    const track = timeline.tracks[i]
    const clip = track.clips.find((c) => c.id === clipId)
    if (clip) return { track, trackIndex: i, clip }
  }
  return undefined
}

function rowAt(timeline: Timeline, trackIndex: number, clip: Clip): ClipRow {
  const row: ClipRow = {
    clipId: clip.id,
    trackId: timeline.tracks[trackIndex].id,
    trackIndex,
    type: clip.mediaType,
    mediaRef: clip.mediaRef,
    startFrame: clip.startFrame,
    endFrame: clipEnd(clip),
    durationFrames: clip.durationFrames
  }
  if (clip.linkGroupId) row.linkGroupId = clip.linkGroupId
  return row
}

export function rowsFor(timeline: Timeline, clipIds: string[]): ClipRow[] {
  const out: ClipRow[] = []
  const seen = new Set<string>()
  for (const id of clipIds) {
    if (seen.has(id)) continue
    seen.add(id)
    const hit = peek(timeline, id)
    if (hit) out.push(rowAt(timeline, hit.trackIndex, hit.clip))
  }
  out.sort((a, b) => a.trackIndex - b.trackIndex || a.startFrame - b.startFrame)
  return out
}

/** Every clip sharing a link group with any of `clipIds`, plus the inputs themselves. */
function expandLinkGroups(timeline: Timeline, clipIds: string[]): string[] {
  const groups = new Set<string>()
  for (const id of clipIds) {
    const hit = peek(timeline, id)
    if (hit?.clip.linkGroupId) groups.add(hit.clip.linkGroupId)
  }
  const out = new Set(clipIds)
  if (groups.size) {
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (clip.linkGroupId && groups.has(clip.linkGroupId)) out.add(clip.id)
      }
    }
  }
  return [...out]
}

/** Clips sharing `clipId`'s link group, excluding itself. */
export function partnerIds(timeline: Timeline, clipId: string): string[] {
  const hit = peek(timeline, clipId)
  const gid = hit?.clip.linkGroupId
  if (!gid) return []
  const out: string[] = []
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.linkGroupId === gid && clip.id !== clipId) out.push(clip.id)
    }
  }
  return out
}

export function mergeRanges(ranges: FrameRange[]): FrameRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start)
  const out: FrameRange[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end)
    else out.push({ start: r.start, end: r.end })
  }
  return out
}

/**
 * `EditorViewModel.rippleTimelineMarkers` — the UserDefaults-backed switch that decides
 * whether a ripple edit carries markers with it. It reads the live settings, so flipping
 * the toggle (toolbar / Edit menu) is the entire gate: no tool call, no document change.
 */
function markersRippleEnabled(): boolean {
  return getSettings().editor.rippleTimelineMarkers
}

/** Open a gap: markers at/after `atFrame` move right, ranges spanning it grow. */
export function rippleMarkersOpen(timeline: Timeline, atFrame: number, by: number): void {
  if (by === 0) return
  if (!markersRippleEnabled()) return
  for (const marker of timeline.markers) {
    if (marker.startFrame >= atFrame) marker.startFrame += by
    else if (marker.durationFrames > 0 && marker.startFrame + marker.durationFrames > atFrame) {
      marker.durationFrames += by
    }
  }
}

/**
 * Close ranges — port of `RippleEngine.rippleMarkers(_:closing:)`.
 * A frame inside a removed range collapses to the range's start (not the whole
 * preceding shift), point markers inside a removed range are dropped, and range
 * markers that would collapse to nothing are dropped too.
 */
export function rippleMarkersClose(timeline: Timeline, ranges: FrameRange[]): void {
  if (!markersRippleEnabled()) return
  const merged = mergeRanges(ranges.filter((r) => r.end > r.start))
  if (!merged.length) return
  const map = (frame: number): number => {
    let mapped = frame
    for (const r of merged) {
      if (r.end <= frame) mapped -= r.end - r.start
      else if (r.start < frame) mapped -= frame - r.start
    }
    return Math.max(0, mapped)
  }
  const next: TimelineMarker[] = []
  for (const marker of timeline.markers) {
    const isRange = marker.durationFrames > 0
    const start = map(marker.startFrame)
    if (!isRange) {
      const dropped = merged.some((r) => marker.startFrame >= r.start && marker.startFrame < r.end)
      if (dropped) continue
      next.push({ ...marker, startFrame: start })
      continue
    }
    const end = map(marker.startFrame + marker.durationFrames)
    if (end <= start) continue
    next.push({ ...marker, startFrame: start, durationFrames: end - start })
  }
  timeline.markers = next
}

/** Split `clipId` (and its linked group) at a timeline frame; right halves regroup. */
function splitClipAt(timeline: Timeline, clipId: string, atFrame: number): string[] {
  const lead = peek(timeline, clipId)
  if (!lead) return []
  const clip = lead.clip
  if (atFrame <= clip.startFrame || atFrame >= clipEnd(clip)) return []
  const memberIds = clip.linkGroupId ? [clip.id, ...partnerIds(timeline, clip.id)] : [clip.id]
  const rights: string[] = []
  for (const id of memberIds) {
    const hit = peek(timeline, id)
    if (!hit) continue
    if (atFrame <= hit.clip.startFrame || atFrame >= clipEnd(hit.clip)) continue
    const parts = ops.splitClip(hit.clip, atFrame)
    if (!parts) continue
    const [left, right] = parts
    const idx = hit.track.clips.indexOf(hit.clip)
    hit.track.clips[idx] = left
    hit.track.clips.push(right)
    ops.sortClips(hit.track)
    rights.push(right.id)
  }
  if (clip.linkGroupId && memberIds.length > 1 && rights.length) {
    const newGroup = newId(ID_PREFIXES.group)
    for (const rid of rights) {
      const hit = peek(timeline, rid)
      if (hit) hit.clip.linkGroupId = newGroup
    }
  }
  return rights
}

function hasLinkedGroup(timeline: Timeline, clipId: string): boolean {
  const hit = peek(timeline, clipId)
  return !!hit?.clip.linkGroupId
}

// ---------------------------------------------------------------------------
// clip sources (assets + nested timelines)
// ---------------------------------------------------------------------------

interface ResolvedSource {
  ref: string
  type: ClipType
  /** source length in seconds; 0 = unknown / unbounded still */
  durationSeconds: number
  hasAudio: boolean
  width?: number
  height?: number
  isStill: boolean
  isSequence: boolean
}

function nestedTimelineRefs(timeline: Timeline): string[] {
  const out: string[] = []
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (store.timelineById(clip.mediaRef)) out.push(clip.mediaRef)
    }
  }
  return out
}

function resolveSource(ref: string, path: string): ResolvedSource {
  const entry = store.manifest.entries.find((e) => e.id === ref)
  if (entry) {
    if ((entry.type as string) === 'subtitle') {
      throw new ToolError(`${path}: '${ref}' is a subtitle file and can't be placed as a clip. Use add_captions with subtitleMediaRef to place its cues as captions.`)
    }
    return {
      ref,
      type: entry.type,
      durationSeconds: entry.duration ?? 0,
      hasAudio: entry.type === 'audio' || entry.hasAudio === true,
      width: entry.sourceWidth,
      height: entry.sourceHeight,
      isStill: entry.type === 'image',
      isSequence: false
    }
  }
  const child = store.timelineById(ref)
  if (!child) throw new ToolError(`${path}: media asset or timeline not found: ${ref}`)

  // cycle check: the child must not reach itself or the timeline being edited
  const destination = store.activeTimeline()
  const seen = new Set<string>()
  const stack = [child.id]
  while (stack.length) {
    const id = stack.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    if (id !== child.id && id === destination.id) {
      throw new ToolError(`${path}: nesting timeline '${child.name}' would create a cycle (it already contains '${destination.name}').`)
    }
    const tl = store.timelineById(id)
    if (!tl) continue
    for (const next of nestedTimelineRefs(tl)) {
      if (next === child.id) {
        throw new ToolError(`${path}: nesting timeline '${child.name}' would create a cycle (it already nests itself).`)
      }
      stack.push(next)
    }
  }
  const clips = child.tracks.reduce((n, t) => n + t.clips.length, 0)
  if (!clips) throw new ToolError(`${path}: timeline '${child.name}' is empty — nothing to place.`)
  const hasAudio = child.tracks.some((t) => t.type === 'audio' && t.clips.length > 0)
  return {
    ref,
    type: 'sequence',
    durationSeconds: ops.timelineEnd(child) / Math.max(1, child.fps),
    hasAudio,
    width: child.width,
    height: child.height,
    isStill: false,
    isSequence: true
  }
}

/** `source`/`endFrame`/`durationFrames` → (trimStart, duration) in project frames. */
function resolvePlacement(
  src: ResolvedSource,
  fps: number,
  opts: { durationFrames?: number; source?: number[]; path: string; framesLabel: string }
): { trimStart: number; duration: number } {
  const { path, framesLabel } = opts
  if (opts.durationFrames !== undefined && opts.source !== undefined) {
    throw new ToolError(`${path}: set source OR ${framesLabel}, not both — source picks a span of the asset, ${framesLabel} an exact timeline length.`)
  }
  const sourceLen = Math.trunc(src.durationSeconds * fps)

  if (opts.source !== undefined) {
    const source = opts.source
    if (source.length !== 2) {
      throw new ToolError(`${path}: source must be [startSeconds, endSeconds] (got ${source.length} element${source.length === 1 ? '' : 's'})`)
    }
    if (!(src.durationSeconds > 0) && !src.isStill) {
      throw new ToolError(`${path}: source needs a known source length; this asset has none. Use ${framesLabel}.`)
    }
    const start = Math.max(source[0], 0)
    const end = src.isStill ? source[1] : Math.min(source[1], src.durationSeconds)
    if (!(end > start)) {
      throw new ToolError(`${path}: source end (${source[1]}) must be greater than start (${source[0]})${src.isStill ? '' : `; source is ${src.durationSeconds}s`}.`)
    }
    const trimStart = Math.trunc(start * fps)
    const duration = Math.max(1, Math.trunc(end * fps) - trimStart)
    return { trimStart, duration }
  }

  if (opts.durationFrames !== undefined) {
    const d = opts.durationFrames
    if (d < 1) throw new ToolError(`${path}: ${framesLabel} must span at least 1 frame`)
    if (!src.isStill && sourceLen > 0 && d > sourceLen) {
      throw new ToolError(`${path}: ${framesLabel} spans ${d} frames but the source is only ${sourceLen}.`)
    }
    return { trimStart: 0, duration: d }
  }

  if (src.isStill) return { trimStart: 0, duration: Math.max(1, Math.trunc(STILL_DEFAULT_SECONDS * fps)) }
  if (sourceLen <= 0) {
    throw new ToolError(`${path}: ${framesLabel} is required for this asset — its source length is unknown.`)
  }
  return { trimStart: 0, duration: sourceLen }
}

function tailTrim(src: ResolvedSource, fps: number, trimStart: number, duration: number): number {
  const sourceLen = Math.trunc(src.durationSeconds * fps)
  if (sourceLen <= 0) return 0
  return Math.max(0, sourceLen - trimStart - duration)
}

/** Letterbox-fit transform for a freshly placed clip (matches the app's `fitTransform`). */
function fitTransformFor(src: ResolvedSource, timeline: Timeline): Transform {
  const t = defaultTransform()
  if (!src.width || !src.height || timeline.width <= 0 || timeline.height <= 0) return t
  const canvasAspect = timeline.width / timeline.height
  const relative = (src.width / src.height) / canvasAspect
  if (!Number.isFinite(relative) || relative <= 0 || Math.abs(relative - 1) < 0.01) return t
  if (relative > 1) {
    t.width = 1
    t.height = 1 / relative
  } else {
    t.width = relative
    t.height = 1
  }
  return t
}

function makePlacementClip(
  src: ResolvedSource,
  timeline: Timeline,
  placement: { startFrame: number; duration: number; trimStart: number; trimEnd: number },
  linkGroupId?: string
): Clip {
  const clip = makeClip({
    id: newClipId(),
    mediaRef: src.ref,
    startFrame: placement.startFrame,
    durationFrames: placement.duration,
    mediaType: src.type,
    sourceClipType: src.type,
    trimStartFrame: placement.trimStart,
    trimEndFrame: placement.trimEnd,
    transform: fitTransformFor(src, timeline)
  })
  if (linkGroupId) clip.linkGroupId = linkGroupId
  return clip
}

function makeLinkedAudioClip(
  src: ResolvedSource,
  startFrame: number,
  duration: number,
  trimStart: number,
  trimEnd: number,
  linkGroupId: string
): Clip {
  return makeClip({
    id: newClipId(),
    mediaRef: src.ref,
    startFrame,
    durationFrames: duration,
    mediaType: 'audio',
    sourceClipType: src.type,
    trimStartFrame: trimStart,
    trimEndFrame: trimEnd,
    linkGroupId
  })
}

function shouldLinkAudio(src: ResolvedSource, trackType: ClipType): boolean {
  return trackType === 'video' && src.hasAudio && (src.type === 'video' || src.type === 'sequence')
}

/** First audio track free over [start, start+duration), else a new one below existing audio. */
function resolveOrCreateAudioTrack(timeline: Timeline, startFrame: number, duration: number): Track {
  for (const track of timeline.tracks) {
    if (track.type !== 'audio') continue
    const conflict = track.clips.some((c) => !(clipEnd(c) <= startFrame || c.startFrame >= startFrame + duration))
    if (!conflict) return track
  }
  return createLabeledTrack(timeline, timeline.tracks.length, 'audio')
}

function createLabeledTrack(timeline: Timeline, index: number, type: ClipType): Track {
  const label = ops.autoTrackLabel(timeline, type)
  const track = ops.createTrackAt(timeline, index, type)
  track.name = label
  return track
}

// ---------------------------------------------------------------------------
// manage_tracks
// ---------------------------------------------------------------------------

function resolveTrackSelector(
  entry: Record<string, unknown>,
  path: string,
  timeline: Timeline
): string {
  const hasId = typeof entry.trackId === 'string' && entry.trackId.length > 0
  const hasIndex = entry.index !== undefined && entry.index !== null
  if (hasId && hasIndex) throw new ToolError(`${path}: pass one current trackId or index`)
  if (hasId) {
    const id = entry.trackId as string
    if (!timeline.tracks.some((t) => t.id === id)) throw new ToolError(`${path}: unknown trackId: ${id}`)
    return id
  }
  if (hasIndex) {
    const idx = inPath(path, () => optInt(entry, 'index')) as number
    if (idx < 0 || idx >= timeline.tracks.length) {
      throw new ToolError(`${path}: track index ${idx} out of range (timeline has ${timeline.tracks.length} tracks)`)
    }
    return timeline.tracks[idx].id
  }
  throw new ToolError(`${path}: pass one current trackId or index`)
}

export const manageTracks = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['reorder', 'set', 'remove'], 'manage_tracks')
  const timeline = store.activeTimeline()
  const tracks = timeline.tracks

  const reorderRaw = args.reorder === undefined || args.reorder === null ? [] : args.reorder
  const setRaw = args.set === undefined || args.set === null ? [] : args.set
  const removeRaw = args.remove === undefined || args.remove === null ? [] : args.remove
  for (const [label, value] of [['reorder', reorderRaw], ['set', setRaw], ['remove', removeRaw]] as const) {
    if (!Array.isArray(value)) throw new ToolError(`${label}: expected an array.`)
  }

  interface ReorderOp { trackId: string; from: number; to: number }
  interface SetOp { trackId: string; muted?: boolean; hidden?: boolean; syncLocked?: boolean; includesName: boolean; name?: string }
  const reorders: ReorderOp[] = []
  const updates: SetOp[] = []
  const removeIds: string[] = []

  ;(reorderRaw as unknown[]).forEach((raw, i) => {
    const path = `reorder[${i}]`
    const entry = requireEntry(raw, path)
    validateUnknownKeys(entry, ['trackId', 'index', 'to'], path)
    if (typeof entry.to !== 'number' || !Number.isFinite(entry.to)) {
      throw new ToolError(`${path}: 'to' is required and must be an integer`)
    }
    const to = Math.trunc(entry.to)
    const id = resolveTrackSelector(entry, path, timeline)
    const from = tracks.findIndex((t) => t.id === id)
    if (from === -1) throw new ToolError(`${path}: unknown trackId: ${id}`)
    if (to < 0 || to >= tracks.length) {
      throw new ToolError(`${path}: destination index ${to} is out of range (timeline has ${tracks.length} tracks)`)
    }
    if (zoneOf(tracks[to].type) !== zoneOf(tracks[from].type)) {
      throw new ToolError(`${path}: destination index ${to} is outside the track's type zone`)
    }
    reorders.push({ trackId: id, from, to })
  })

  ;(setRaw as unknown[]).forEach((raw, i) => {
    const path = `set[${i}]`
    const entry = requireEntry(raw, path)
    validateUnknownKeys(entry, ['trackId', 'index', 'muted', 'hidden', 'syncLocked', 'name'], path)
    const muted = inPath(path, () => optBool(entry, 'muted'))
    const hidden = inPath(path, () => optBool(entry, 'hidden'))
    const syncLocked = inPath(path, () => optBool(entry, 'syncLocked'))
    const includesName = Object.prototype.hasOwnProperty.call(entry, 'name')
    let name: string | undefined
    if (includesName) {
      const rawName = entry.name
      if (typeof rawName !== 'string') throw new ToolError(`${path}.name must be a string`)
      if (rawName.length > 80 || (rawName.trim().length > 0 && normalizeTrackName(rawName) === undefined)) {
        throw new ToolError(`${path}.name must be one line of at most 80 characters`)
      }
      name = normalizeTrackName(rawName)
    }
    if (muted === undefined && hidden === undefined && syncLocked === undefined && !includesName) {
      throw new ToolError(`${path}: pass at least one of muted, hidden, syncLocked, name`)
    }
    updates.push({ trackId: resolveTrackSelector(entry, path, timeline), muted, hidden, syncLocked, includesName, name })
  })

  ;(removeRaw as unknown[]).forEach((raw, i) => {
    const path = `remove[${i}]`
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const entry = requireEntry(raw, path)
      validateUnknownKeys(entry, ['trackId', 'index'], path)
      removeIds.push(resolveTrackSelector(entry, path, timeline))
      return
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new ToolError(`${path} must be an integer index or a {trackId} object`)
    }
    const idx = Math.trunc(raw)
    if (idx < 0 || idx >= tracks.length) {
      throw new ToolError(`${path}: track index ${idx} out of range (timeline has ${tracks.length} tracks)`)
    }
    removeIds.push(tracks[idx].id)
  })

  if (!reorders.length && !updates.length && !removeIds.length) {
    throw new ToolError('Nothing to do — pass at least one of reorder, set, remove.')
  }

  const multicamTrackIds = new Set(
    tracks.filter((t) => t.clips.some((c) => c.multicamGroupId !== undefined)).map((t) => t.id)
  )
  if (removeIds.some((id) => multicamTrackIds.has(id))) {
    throw new ToolError("A multicam group's track can't be removed — delete the group's clips first (remove_clips) and the empty track prunes itself.")
  }
  if (updates.some((u) => multicamTrackIds.has(u.trackId) && u.syncLocked === false)) {
    throw new ToolError("Sync lock stays on for a multicam group's tracks — unlocking would let ripples shift the group's members apart.")
  }

  return store.perform('Manage Tracks (Agent)', () => {
    const receipts: Record<string, unknown>[] = []

    for (const r of reorders) {
      const from = tracks.findIndex((t) => t.id === r.trackId)
      if (from === -1) continue
      const [track] = tracks.splice(from, 1)
      const dest = Math.max(0, Math.min(r.to, tracks.length))
      tracks.splice(dest, 0, track)
      receipts.push({ op: 'reorder', trackId: r.trackId, from, to: dest, changed: from !== dest })
    }

    for (const u of updates) {
      const idx = tracks.findIndex((t) => t.id === u.trackId)
      if (idx === -1) continue
      const track = tracks[idx]
      const receipt: Record<string, unknown> = { op: 'set', trackId: u.trackId, index: idx }
      if (u.muted !== undefined) { track.muted = u.muted; receipt.muted = u.muted }
      if (u.hidden !== undefined) { track.hidden = u.hidden; receipt.hidden = u.hidden }
      if (u.syncLocked !== undefined) { track.syncLocked = u.syncLocked; receipt.syncLocked = u.syncLocked }
      if (u.includesName) { track.name = u.name; receipt.name = u.name ?? null }
      receipts.push(receipt)
    }

    for (const id of removeIds) {
      const idx = tracks.findIndex((t) => t.id === id)
      if (idx === -1) continue
      const track = tracks[idx]
      receipts.push({
        op: 'remove', trackId: id, index: idx, type: track.type,
        label: trackLabel(track, idx), clipsRemoved: track.clips.length
      })
      tracks.splice(idx, 1)
    }

    const order = tracks.map((t, i) => ({
      trackId: t.id,
      index: i,
      type: t.type,
      label: trackLabel(t, i),
      ...(t.name ? { name: t.name } : {}),
      ...(t.muted ? { muted: true } : {}),
      ...(t.hidden ? { hidden: true } : {}),
      ...(!t.syncLocked ? { syncLocked: false } : {})
    }))
    const summary = `Reordered ${reorders.length}, updated ${updates.length}, removed ${removeIds.length} track(s); ${tracks.length} track(s) remain.`
    return ok({ receipts, order, summary })
  })
}

// ---------------------------------------------------------------------------
// manage_clip_links
// ---------------------------------------------------------------------------

export const manageClipLinks = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['action', 'clipIds'], 'manage_clip_links')
  const action = reqEnum(args, 'action', ['link', 'unlink'] as const)
  const clipIds = optStringArray(args, 'clipIds') ?? []
  if (!clipIds.length) throw new ToolError('manage_clip_links.clipIds must be a non-empty array')
  for (const [i, id] of clipIds.entries()) {
    if (!id) throw new ToolError(`manage_clip_links.clipIds[${i}] must be a non-empty clip ID`)
  }

  const timeline = store.activeTimeline()
  resolveClips(timeline, clipIds) // validates every id exists

  if (action === 'link') {
    const targets = expandLinkGroups(timeline, clipIds)
    const targetClips = targets.map((id) => locate(timeline, id).clip)
    const mediaTypes = new Set(targetClips.map((c) => c.mediaType))
    const allGrouped = targetClips.every((c) => c.linkGroupId !== undefined)
    const singleGroup = allGrouped && new Set(targetClips.map((c) => c.linkGroupId)).size === 1
    if (targets.length < 2 || mediaTypes.size < 2 || singleGroup) {
      throw new ToolError('Link requires at least two clips of different media types that are not already one link group')
    }
    return store.perform('Link Clips (Agent)', () => {
      const groupId = newId(ID_PREFIXES.group)
      for (const id of targets) locate(timeline, id).clip.linkGroupId = groupId
      return ok({
        action,
        linkGroupId: groupId,
        clips: rowsFor(timeline, targets),
        summary: `Linked ${targets.length} clips into one group (${groupId}).`
      })
    })
  }

  const targets = expandLinkGroups(timeline, clipIds).filter((id) => hasLinkedGroup(timeline, id))
  if (!targets.length) throw new ToolError('None of the provided clips is linked')
  return store.perform('Unlink Clips (Agent)', () => {
    for (const id of targets) locate(timeline, id).clip.linkGroupId = undefined
    return ok({
      action,
      clips: rowsFor(timeline, targets),
      summary: `Unlinked ${targets.length} clip(s).`
    })
  })
}

// ---------------------------------------------------------------------------
// add_clips
// ---------------------------------------------------------------------------

interface AddSpec {
  path: string
  src: ResolvedSource
  explicitTrackIndex?: number
  startFrame: number
  trimStart: number
  duration: number
  trimEnd: number
}

export const addClips = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['entries'], 'add_clips')
  const rawEntries = (() => {
    try { return requireArray(args.entries, 'entries') } catch { throw new ToolError("Missing or empty 'entries' array") }
  })()
  const timeline = store.activeTimeline()
  const fps = timeline.fps

  const specs: AddSpec[] = []
  rawEntries.forEach((raw, i) => {
    const path = `entries[${i}]`
    const entry = requireEntry(raw, path)
    validateUnknownKeys(entry, ['mediaRef', 'trackIndex', 'startFrame', 'endFrame', 'source'], path)
    const mediaRef = inPath(path, () => requireString(entry, 'mediaRef'))
    const trackIndex = inPath(path, () => optInt(entry, 'trackIndex'))
    const startFrame = inPath(path, () => {
      if (entry.startFrame === undefined || entry.startFrame === null) throw new ToolError('Missing required argument: startFrame')
      return optInt(entry, 'startFrame') as number
    })
    if (startFrame < 0) throw new ToolError(`${path}: startFrame must be >= 0 (got ${startFrame})`)
    const endFrame = inPath(path, () => optInt(entry, 'endFrame'))
    let source: number[] | undefined
    if (entry.source !== undefined && entry.source !== null) {
      if (!Array.isArray(entry.source)) throw new ToolError(`${path}: source must be [startSeconds, endSeconds].`)
      source = entry.source.map((v, k) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${path}: source[${k}] must be a finite number.`)
        return v
      })
    }
    if (endFrame !== undefined && source !== undefined) {
      throw new ToolError(`${path}: endFrame and source are mutually exclusive — endFrame pins a timeline span, source picks a span of the asset.`)
    }
    if (endFrame !== undefined && endFrame <= startFrame) {
      throw new ToolError(`${path}: endFrame (${endFrame}) must be greater than startFrame (${startFrame})`)
    }

    const src = resolveSource(mediaRef, path)
    if (trackIndex !== undefined) {
      if (trackIndex < 0 || trackIndex >= timeline.tracks.length) {
        throw new ToolError(`${path}: track index ${trackIndex} out of range (0..${timeline.tracks.length - 1})`)
      }
      const targetType = timeline.tracks[trackIndex].type
      if (!trackAccepts(src.type, src.hasAudio, targetType)) {
        throw new ToolError(`${path}: asset type ${src.type} is not compatible with ${targetType} track at index ${trackIndex}`)
      }
    }

    const placement = resolvePlacement(src, fps, {
      durationFrames: endFrame !== undefined ? endFrame - startFrame : undefined,
      source,
      path,
      framesLabel: 'endFrame'
    })
    specs.push({
      path, src, explicitTrackIndex: trackIndex, startFrame,
      trimStart: placement.trimStart, duration: placement.duration,
      trimEnd: tailTrim(src, fps, placement.trimStart, placement.duration)
    })
  })

  const omitted = specs.filter((s) => s.explicitTrackIndex === undefined).length
  if (omitted !== 0 && omitted !== specs.length) {
    throw new ToolError(`Mixed trackIndex: ${omitted} of ${specs.length} entries omitted trackIndex. Either set it on every entry or omit it on every entry (to auto-create shared tracks).`)
  }
  const autoTracks = omitted === specs.length

  return store.perform(specs.length === 1 ? 'Add Clip (Agent)' : 'Add Clips (Agent)', () => {
    const createdIds: string[] = []
    let videoTrack: Track | undefined
    let audioTrack: Track | undefined

    const trackIdsBefore = new Set(timeline.tracks.map((t) => t.id))
    const nonEmptyBefore = new Set(timeline.tracks.filter((t) => t.clips.length > 0).map((t) => t.id))

    if (autoTracks) {
      // Video assets go on ONE new track BEHIND existing visuals; audio assets on ONE
      // new track below existing audio (firstFreeIndex — deliberate deviation from the
      // original, which dropped new video tracks on top at index 0). A video's
      // auto-linked audio uses the free-slot search (resolveOrCreateAudioTrack), not this track.
      if (specs.some((s) => s.src.type !== 'audio')) {
        const label = ops.autoTrackLabel(timeline, 'video')
        videoTrack = ops.createTrackAt(timeline, ops.firstFreeIndex('video', timeline), 'video')
        videoTrack.name = label
      }
      if (specs.some((s) => s.src.type === 'audio')) {
        const label = ops.autoTrackLabel(timeline, 'audio')
        audioTrack = ops.createTrackAt(timeline, ops.firstFreeIndex('audio', timeline), 'audio')
        audioTrack.name = label
      }
    }

    // Audio placements land first so a shared destination never has to be cleared twice
    // in the wrong order (mirrors Swift's `orderedIndices`).
    const ordered = specs
      .map((spec, i) => ({ spec, i }))
      .sort((a, b) => {
        const az = a.spec.src.type === 'audio' ? 0 : 1
        const bz = b.spec.src.type === 'audio' ? 0 : 1
        if (az !== bz) return az - bz
        if (a.spec.startFrame !== b.spec.startFrame) return a.spec.startFrame - b.spec.startFrame
        return a.i - b.i
      })

    for (const { spec } of ordered) {
      const isAudio = spec.src.type === 'audio'
      const target = isAudio
        ? (autoTracks ? audioTrack : timeline.tracks[spec.explicitTrackIndex as number])
        : (autoTracks ? videoTrack : timeline.tracks[spec.explicitTrackIndex as number])
      if (!target) throw new ToolError(`${spec.path}: destination track no longer exists`)

      const link = !isAudio && shouldLinkAudio(spec.src, target.type)
      const linkGroupId = link ? newId(ID_PREFIXES.group) : undefined

      ops.clearRegion(target, spec.startFrame, spec.startFrame + spec.duration)
      const clip = makePlacementClip(spec.src, timeline, {
        startFrame: spec.startFrame, duration: spec.duration,
        trimStart: spec.trimStart, trimEnd: spec.trimEnd
      }, linkGroupId)
      target.clips.push(clip)
      ops.sortClips(target)
      createdIds.push(clip.id)

      if (linkGroupId) {
        const dest = autoTracks && audioTrack ? audioTrack
          : resolveOrCreateAudioTrack(timeline, spec.startFrame, spec.duration)
        ops.clearRegion(dest, spec.startFrame, spec.startFrame + spec.duration)
        const audio = makeLinkedAudioClip(
          spec.src, spec.startFrame, spec.duration, spec.trimStart, spec.trimEnd, linkGroupId
        )
        dest.clips.push(audio)
        ops.sortClips(dest)
        createdIds.push(audio.id)
      }
    }

    // Prune only the tracks this call emptied (a track that already was empty survives).
    for (let i = timeline.tracks.length - 1; i >= 0; i--) {
      const track = timeline.tracks[i]
      if (!track.clips.length && nonEmptyBefore.has(track.id)) timeline.tracks.splice(i, 1)
    }

    const created: Record<string, unknown>[] = timeline.tracks
      .filter((t) => !trackIdsBefore.has(t.id))
      .map((t) => ({
        trackId: t.id,
        index: timeline.tracks.indexOf(t),
        label: trackLabel(t, timeline.tracks.indexOf(t)),
        type: t.type
      }))

    const notes: string[] = []
    if (created.length) {
      const visual = created.find((c) => c.type !== 'audio')
      if (visual) notes.push(`New track created at index ${visual.index} (behind existing visuals — track 0 renders on top).`)
      notes.push('Track indices shifted — re-read get_timeline before the next index-based call.')
    }
    const clips = rowsFor(timeline, createdIds)
    const visuals = specs.filter((s) => s.src.type !== 'audio').length
    const audios = specs.length - visuals
    return ok({
      clips,
      ...(created.length ? { createdTracks: created } : {}),
      ...(notes.length ? { notes } : {}),
      summary: `Added ${specs.length} clip${specs.length === 1 ? '' : 's'} (${visuals} visual, ${audios} audio) totalling ${specs.reduce((n, s) => n + s.duration, 0)} frames${created.length ? ` on ${created.length} new track(s)` : ''}.`
    })
  })
}

// ---------------------------------------------------------------------------
// insert_clips
// ---------------------------------------------------------------------------

export const insertClips = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['trackIndex', 'atFrame', 'entries'], 'insert_clips')
  const trackIndex = inPath('insert_clips', () => optInt(args, 'trackIndex') as number)
  const atFrame = inPath('insert_clips', () => optInt(args, 'atFrame') as number)
  const timeline = store.activeTimeline()
  const fps = timeline.fps

  if (trackIndex < 0 || trackIndex >= timeline.tracks.length) {
    throw new ToolError(`trackIndex ${trackIndex} out of range (0..${timeline.tracks.length - 1})`)
  }
  if (atFrame < 0) throw new ToolError(`atFrame must be >= 0 (got ${atFrame})`)
  const targetType = timeline.tracks[trackIndex].type

  let rawEntries: unknown[]
  try { rawEntries = requireArray(args.entries, 'entries') } catch { throw new ToolError("Missing or empty 'entries' array") }

  const specs: { src: ResolvedSource; duration: number; trimStart: number; trimEnd: number }[] = []
  rawEntries.forEach((raw, i) => {
    const path = `entries[${i}]`
    const entry = requireEntry(raw, path)
    validateUnknownKeys(entry, ['mediaRef', 'source', 'durationFrames'], path)
    const mediaRef = inPath(path, () => requireString(entry, 'mediaRef'))
    const durationFrames = inPath(path, () => optInt(entry, 'durationFrames'))
    let source: number[] | undefined
    if (entry.source !== undefined && entry.source !== null) {
      if (!Array.isArray(entry.source)) throw new ToolError(`${path}: source must be [startSeconds, endSeconds].`)
      source = entry.source.map((v, k) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${path}: source[${k}] must be a finite number.`)
        return v
      })
    }
    const src = resolveSource(mediaRef, path)
    if (!trackAccepts(src.type, src.hasAudio, targetType)) {
      throw new ToolError(`${path}: asset type ${src.type} is not compatible with ${targetType} track at index ${trackIndex}`)
    }
    const placement = resolvePlacement(src, fps, {
      durationFrames, source, path, framesLabel: 'durationFrames'
    })
    specs.push({
      src, duration: placement.duration, trimStart: placement.trimStart,
      trimEnd: tailTrim(src, fps, placement.trimStart, placement.duration)
    })
  })

  const total = specs.reduce((n, s) => n + s.duration, 0)

  return store.perform(specs.length === 1 ? 'Insert Clip (Agent)' : 'Insert Clips (Agent)', () => {
    const targetTrack = timeline.tracks[trackIndex]

    // Pin the linked-audio destination BEFORE pushing so the gap opens there too.
    const needsLinkedAudio = targetType === 'video' && specs.some((s) =>
      s.src.hasAudio && (s.src.type === 'video' || s.src.type === 'sequence')
    )
    const trackIdsBefore = new Set(timeline.tracks.map((t) => t.id))
    const linkedAudioTrack = needsLinkedAudio
      ? (timeline.tracks.find((t) => t.type === 'audio') ?? createLabeledTrack(timeline, timeline.tracks.length, 'audio'))
      : undefined

    const pushIndexes = new Set<number>([trackIndex])
    timeline.tracks.forEach((t, i) => { if (t.syncLocked) pushIndexes.add(i) })
    if (linkedAudioTrack) pushIndexes.add(timeline.tracks.indexOf(linkedAudioTrack))

    // Insert edit: split any clip straddling atFrame so its right half rides the ripple
    // (nothing is overwritten). Linked partners split at the same frame and regroup.
    for (const i of pushIndexes) {
      const straddler = timeline.tracks[i].clips.find((c) => c.startFrame < atFrame && atFrame < clipEnd(c))
      if (straddler) splitClipAt(timeline, straddler.id, atFrame)
    }

    ops.shiftTracks(timeline, [...pushIndexes], atFrame, total)
    rippleMarkersOpen(timeline, atFrame, total)

    const createdIds: string[] = []
    let cursor = atFrame
    for (const spec of specs) {
      ops.clearRegion(targetTrack, cursor, cursor + spec.duration)
      const link = targetType === 'video' && spec.src.hasAudio &&
        (spec.src.type === 'video' || spec.src.type === 'sequence')
      const linkGroupId = link ? newId(ID_PREFIXES.group) : undefined
      const clip = makePlacementClip(spec.src, timeline, {
        startFrame: cursor, duration: spec.duration,
        trimStart: spec.trimStart, trimEnd: spec.trimEnd
      }, linkGroupId)
      targetTrack.clips.push(clip)
      ops.sortClips(targetTrack)
      createdIds.push(clip.id)

      if (linkGroupId && linkedAudioTrack) {
        ops.clearRegion(linkedAudioTrack, cursor, cursor + spec.duration)
        const audio = makeLinkedAudioClip(
          spec.src, cursor, spec.duration, spec.trimStart, spec.trimEnd, linkGroupId
        )
        linkedAudioTrack.clips.push(audio)
        ops.sortClips(linkedAudioTrack)
        createdIds.push(audio.id)
      }
      cursor += spec.duration
    }

    const createdTracks = timeline.tracks
      .filter((t) => !trackIdsBefore.has(t.id))
      .map((t) => ({
        trackId: t.id,
        index: timeline.tracks.indexOf(t),
        label: trackLabel(t, timeline.tracks.indexOf(t)),
        type: t.type
      }))
    const notes: string[] = []
    if (createdTracks.length) {
      notes.push('Track indices shifted — re-read get_timeline before the next index-based call.')
    }
    return ok({
      clips: rowsFor(timeline, createdIds),
      trackIndex,
      atFrame,
      pushedFrames: total,
      ...(createdTracks.length ? { createdTracks } : {}),
      ...(notes.length ? { notes } : {}),
      summary: `Inserted ${specs.length} clip${specs.length === 1 ? '' : 's'} (${total} frames) at frame ${atFrame}; shifted ${pushIndexes.size} track(s) right by ${total} frames.`
    })
  })
}

// ---------------------------------------------------------------------------
// move_clips
// ---------------------------------------------------------------------------

export const moveClips = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['moves'], 'move_clips')
  let rawMoves: unknown[]
  try { rawMoves = requireArray(args.moves, 'moves') } catch { throw new ToolError("Missing or empty 'moves' array") }
  const timeline = store.activeTimeline()

  interface Move { clipId: string; toTrack?: number; toFrame?: number }
  const parsed: { clipId: string; toTrack?: number; toFrame?: number }[] = []
  rawMoves.forEach((raw, i) => {
    const path = `moves[${i}]`
    const entry = requireEntry(raw, path)
    validateUnknownKeys(entry, ['clipId', 'toTrack', 'toFrame'], path)
    const clipId = inPath(path, () => requireString(entry, 'clipId'))
    const toTrack = inPath(path, () => optInt(entry, 'toTrack'))
    const toFrame = inPath(path, () => optInt(entry, 'toFrame'))
    if (toTrack === undefined && toFrame === undefined) {
      throw new ToolError(`${path}: at least one of 'toTrack' or 'toFrame' is required`)
    }
    const hit = locate(timeline, clipId)
    if (toTrack !== undefined) {
      if (toTrack < 0 || toTrack >= timeline.tracks.length) {
        throw new ToolError(`${path}: toTrack ${toTrack} out of range (0..${timeline.tracks.length - 1})`)
      }
      const srcType = timeline.tracks[hit.trackIndex].type
      const destType = timeline.tracks[toTrack].type
      if (!tracksCompatible(destType, srcType)) {
        throw new ToolError(`${path}: toTrack ${toTrack} (${destType}) is incompatible with clip's ${srcType} source track`)
      }
    }
    if (toFrame !== undefined && toFrame < 0) {
      throw new ToolError(`${path}: toFrame must be >= 0 (got ${toFrame})`)
    }
    parsed.push({ clipId, toTrack, toFrame })
  })

  // Linked partners follow as the same start-frame delta (preserves L/J cuts).
  const seen = new Set(parsed.map((m) => m.clipId))
  const allMoves: Move[] = parsed.map((m) => ({ ...m }))
  for (const m of parsed) {
    if (m.toFrame === undefined) continue
    const hit = locate(timeline, m.clipId)
    const delta = m.toFrame - hit.clip.startFrame
    if (delta === 0) continue
    for (const pid of partnerIds(timeline, m.clipId)) {
      if (seen.has(pid)) continue
      seen.add(pid)
      const p = locate(timeline, pid)
      allMoves.push({ clipId: pid, toFrame: Math.max(0, p.clip.startFrame + delta) })
    }
  }

  interface ResolvedMove { clip: Clip; destTrack: Track; toFrame: number }
  const resolved: ResolvedMove[] = []
  const resolvedAt = new Map<string, number>()
  for (const m of allMoves) {
    const hit = locate(timeline, m.clipId)
    const destTrack = m.toTrack !== undefined ? timeline.tracks[m.toTrack] : hit.track
    const row: ResolvedMove = { clip: hit.clip, destTrack, toFrame: m.toFrame ?? hit.clip.startFrame }
    const at = resolvedAt.get(m.clipId)
    if (at === undefined) { resolvedAt.set(m.clipId, resolved.length); resolved.push(row) }
    else resolved[at] = row // last request for a clip wins
  }

  const violation = multicamMoveViolation(timeline, resolved.map((r) => ({
    clipId: r.clip.id,
    toTrack: timeline.tracks.indexOf(r.destTrack),
    toFrame: r.toFrame
  })))
  if (violation) throw new ToolError(violation)

  const nonEmptyBefore = new Set(timeline.tracks.filter((t) => t.clips.length > 0).map((t) => t.id))
  const trackCountBefore = timeline.tracks.length

  return store.perform(parsed.length === 1 ? 'Move Clip (Agent)' : 'Move Clips (Agent)', () => {
    // Pull every moved clip off its track first so destination clears never touch them.
    const movingIds = new Set(resolved.map((r) => r.clip.id))
    for (const track of timeline.tracks) {
      track.clips = track.clips.filter((c) => !movingIds.has(c.id))
    }
    // Trim / remove anything blocking each destination range.
    for (const r of resolved) {
      ops.clearRegion(r.destTrack, r.toFrame, r.toFrame + r.clip.durationFrames)
    }
    // Drop each clip at its exact target frame.
    for (const r of resolved) {
      r.clip.startFrame = Math.max(0, r.toFrame)
      r.destTrack.clips.push(r.clip)
      ops.sortClips(r.destTrack)
    }
    for (const track of timeline.tracks) ops.sortClips(track)

    // Prune only the tracks this call emptied (a track that already was empty survives).
    for (let i = timeline.tracks.length - 1; i >= 0; i--) {
      const track = timeline.tracks[i]
      if (!track.clips.length && nonEmptyBefore.has(track.id)) timeline.tracks.splice(i, 1)
    }

    const moved = resolved.map((r) => r.clip.id)
    const notes: string[] = []
    if (timeline.tracks.length !== trackCountBefore) {
      notes.push('Track indices shifted — re-read get_timeline before the next index-based call.')
    }
    return ok({
      clips: rowsFor(timeline, moved),
      ...(notes.length ? { notes } : {}),
      summary: `Moved ${resolved.length} clip${resolved.length === 1 ? '' : 's'}; destination overlaps were trimmed or split.`
    })
  })
}

// ---------------------------------------------------------------------------
// shared helpers for the tools below
// ---------------------------------------------------------------------------

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined || value === null) throw new ToolError(`${path}: expected object`)
  if (typeof value !== 'object' || Array.isArray(value)) throw new ToolError(`${path}: expected object`)
  return value as Record<string, unknown>
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const v of values) {
    if (seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

/** Present-but-not-a-finite-number field → typed error; absent → undefined. */
function optFinite(args: Record<string, unknown>, key: string, path: string): number | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${path}.${key} must be a number (got ${JSON.stringify(v)})`)
  return v
}

function optFiniteInt(args: Record<string, unknown>, key: string, path: string): number | undefined {
  const v = optFinite(args, key, path)
  return v === undefined ? undefined : Math.trunc(v)
}

const linearFromDb = (db: number): number =>
  db > VOLUME_FLOOR_DB ? Math.pow(10, Math.min(db, VOLUME_CEILING_DB) / 20) : 0

const visibleWidthFraction = (c: Crop): number => Math.max(0, 1 - c.left - c.right)
const visibleHeightFraction = (c: Crop): number => Math.max(0, 1 - c.top - c.bottom)
const MIN_VISIBLE_FRACTION = 0.05

// --- multicam guard rails (port of EditorViewModel's multicam*Violation) ---

function multicamGroupNames(): Map<string, string> {
  const out = new Map<string, string>()
  for (const g of store.doc.multicamGroups ?? []) out.set(g.id, g.name)
  return out
}

function multicamName(groupId: string): string {
  return multicamGroupNames().get(groupId) ?? 'Multicam'
}

export function multicamClipsOf(timeline: Timeline, groupId: string): Clip[] {
  const out: Clip[] = []
  for (const track of timeline.tracks) {
    for (const c of track.clips) if (c.multicamGroupId === groupId) out.push(c)
  }
  return out
}

/** A ripple that moves some but not all of a multicam group's tracks desyncs the group. */
function multicamAtomicityViolation(timeline: Timeline, shiftingTrackIds: Set<string>): string | undefined {
  const groupTracks = new Map<string, Set<string>>()
  for (const track of timeline.tracks) {
    const gids = new Set(track.clips.map((c) => c.multicamGroupId).filter((g): g is string => !!g))
    for (const gid of gids) {
      const set = groupTracks.get(gid) ?? new Set<string>()
      set.add(track.id)
      groupTracks.set(gid, set)
    }
  }
  for (const [gid, trackIds] of groupTracks) {
    const moving = [...trackIds].filter((id) => shiftingTrackIds.has(id))
    if (!moving.length || moving.length === trackIds.size) continue
    const stranded = timeline.tracks
      .map((track, i) => ({ track, i }))
      .filter(({ track }) => !shiftingTrackIds.has(track.id) && trackIds.has(track.id))
      .map(({ track, i }) => trackLabel(track, i))
    return `Can't shift part of multicam group "${multicamName(gid)}" — ${stranded.join(', ')} would stay behind and desync.`
  }
  return undefined
}

export function multicamManualRippleViolation(
  timeline: Timeline,
  shiftingTrackIds: Set<string>,
  atFrame: number
): string | undefined {
  const atomic = multicamAtomicityViolation(timeline, shiftingTrackIds)
  if (atomic) return atomic
  for (const track of timeline.tracks) {
    if (!shiftingTrackIds.has(track.id)) continue
    const clip = track.clips.find((c) =>
      c.multicamGroupId !== undefined && c.startFrame < atFrame && clipEnd(c) > atFrame)
    if (clip?.multicamGroupId) {
      return `Can't ripple through multicam group "${multicamName(clip.multicamGroupId)}" — split its clips at the edit point, or remove silence/words to cut time.`
    }
  }
  return undefined
}

function multicamMoveViolation(
  timeline: Timeline,
  moves: { clipId: string; toTrack: number; toFrame: number }[]
): string | undefined {
  const infos: { clip: Clip; toTrack: number; toFrame: number }[] = []
  for (const m of moves) {
    const hit = peek(timeline, m.clipId)
    if (hit) infos.push({ clip: hit.clip, toTrack: m.toTrack, toFrame: m.toFrame })
  }
  const movedIds = new Set(infos.map((i) => i.clip.id))
  const horizontal = infos.some((i) => i.clip.startFrame !== i.toFrame)
  const laneChange = infos.some((i) =>
    i.clip.multicamGroupId !== undefined && i.clip.mediaType !== 'audio' &&
    (peek(timeline, i.clip.id)?.trackIndex ?? -1) !== i.toTrack)
  if (!horizontal && !laneChange) return undefined
  if (laneChange) return "Can't move a multicam camera clip to another track — the group's program track stays fixed."
  const gids = new Set(infos.map((i) => i.clip.multicamGroupId).filter((g): g is string => !!g))
  for (const gid of gids) {
    const leftBehind = multicamClipsOf(timeline, gid).filter((c) => !movedIds.has(c.id))
    if (leftBehind.length) {
      return `Can't move part of multicam group "${multicamName(gid)}" — its clips stay in sync and move together.`
    }
  }
  return undefined
}

// --- ripple (port of RippleEngine + EditorViewModel.validateShifts) ---

function rippleShiftsForRanges(
  clips: Clip[],
  ranges: FrameRange[]
): { clipId: string; newStartFrame: number }[] {
  const merged = mergeRanges(ranges.filter((r) => r.end > r.start))
  if (!merged.length) return []
  const out: { clipId: string; newStartFrame: number }[] = []
  for (const clip of [...clips].sort((a, b) => a.startFrame - b.startFrame)) {
    const shift = merged.filter((r) => r.end <= clip.startFrame).reduce((n, r) => n + (r.end - r.start), 0)
    if (shift > 0) out.push({ clipId: clip.id, newStartFrame: clip.startFrame - shift })
  }
  return out
}

/** Dry-run: a blocking reason (collision or negative startFrame) or undefined if safe. */
function validateShifts(
  timeline: Timeline,
  trackIndex: number,
  shifts: { clipId: string; newStartFrame: number }[]
): string | undefined {
  if (!shifts.length || trackIndex < 0 || trackIndex >= timeline.tracks.length) return undefined
  const track = timeline.tracks[trackIndex]
  const label = trackLabel(track, trackIndex)
  const map = new Map(shifts.map((s) => [s.clipId, s.newStartFrame]))
  const intervals: FrameRange[] = []
  for (const clip of track.clips) {
    const start = map.get(clip.id) ?? clip.startFrame
    if (start < 0) return `Sync-locked track "${label}" would move past the timeline start.`
    intervals.push({ start, end: start + clip.durationFrames })
  }
  intervals.sort((a, b) => a.start - b.start)
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i].start < intervals[i - 1].end) {
      return `Sync-locked track "${label}" doesn't have room to ripple.`
    }
  }
  return undefined
}

// --- clip lifecycle helpers (port of Timeline.swift's Clip extension) ---

function clampKeyframesToDuration(clip: Clip): void {
  const clamp = <V>(track?: KeyframeTrack<V>): KeyframeTrack<V> | undefined => {
    if (!track) return undefined
    const out: Keyframe<V>[] = []
    for (const kf of track.keyframes) {
      if (kf.frame < 0 || kf.frame > clip.durationFrames) continue
      const next: Keyframe<V> = { ...kf, frame: Math.min(kf.frame, Math.max(0, clip.durationFrames - 1)) }
      const at = out.findIndex((o) => o.frame === next.frame)
      if (at === -1) out.push(next)
      else out[at] = next
    }
    return out.length ? { keyframes: out } : undefined
  }
  clip.opacityTrack = clamp(clip.opacityTrack)
  clip.positionTrack = clamp(clip.positionTrack)
  clip.scaleTrack = clamp(clip.scaleTrack)
  clip.rotationTrack = clamp(clip.rotationTrack)
  clip.cropTrack = clamp(clip.cropTrack)
  clip.volumeTrack = clamp(clip.volumeTrack)
  setBlurKeyframeTrack(clip, clamp(blurKeyframeTrack(clip)))
}

function clampFadesToDuration(clip: Clip): void {
  clip.fadeInFrames = Math.max(0, Math.min(clip.fadeInFrames, clip.durationFrames))
  clip.fadeOutFrames = Math.max(0, Math.min(clip.fadeOutFrames, clip.durationFrames - clip.fadeInFrames))
}

function setFade(clip: Clip, edge: 'left' | 'right', frames: number): void {
  const v = Math.max(0, frames)
  if (edge === 'left') clip.fadeInFrames = v
  else clip.fadeOutFrames = v
  clampFadesToDuration(clip)
}

function rescaleWordTimings(clip: Clip, oldDuration: number): void {
  if (clip.mediaType !== 'text' || !clip.wordTimings?.length) return
  if (oldDuration <= 0 || clip.durationFrames <= 0) return
  const scale = clip.durationFrames / oldDuration
  clip.wordTimings = clip.wordTimings.map((t) => {
    const start = Math.min(Math.max(0, Math.round(t.startFrame * scale)), Math.max(0, clip.durationFrames - 1))
    const end = Math.min(Math.max(start + 1, Math.round(t.endFrame * scale)), clip.durationFrames)
    return { text: t.text, startFrame: start, endFrame: end }
  })
}

export function setDuration(clip: Clip, newDuration: number): void {
  const oldDuration = clip.durationFrames
  clip.durationFrames = newDuration
  rescaleWordTimings(clip, oldDuration)
  clampKeyframesToDuration(clip)
  clampFadesToDuration(clip)
}

// --- geometry (port of EditorViewModel's sourceDimensions / layoutPlacement) ---

function activeFrameOf(timeline: Timeline): number {
  return store.viewState(timeline.id).playheadFrame ?? 0
}

function sourceDimensionsFor(clip: Clip): { width: number; height: number } | undefined {
  const entry: MediaManifestEntry | undefined = store.manifest.entries.find((e) => e.id === clip.mediaRef)
  if (entry && (entry.sourceWidth ?? 0) > 0 && (entry.sourceHeight ?? 0) > 0) {
    return { width: entry.sourceWidth as number, height: entry.sourceHeight as number }
  }
  if (clip.sourceClipType === 'sequence') {
    const child = store.timelineById(clip.mediaRef)
    if (child && child.width > 0 && child.height > 0) return { width: child.width, height: child.height }
  }
  return undefined
}

function mediaCanvasAspectFor(timeline: Timeline, clip: Clip): number | undefined {
  const dims = sourceDimensionsFor(clip)
  if (!dims || timeline.width <= 0 || timeline.height <= 0) return undefined
  return (dims.width / dims.height) / (timeline.width / timeline.height)
}

/** Cover-crop so `sourceAspect` fills `target` pixel aspect without stretching. */
function cropFittingAspect(
  timeline: Timeline,
  clip: Clip,
  target: number,
  anchorX = 0.5,
  anchorY = 0.5
): Crop {
  const dims = sourceDimensionsFor(clip)
  if (!dims || !(target > 0)) return defaultCrop()
  const sourceAspect = dims.width / dims.height
  if (Math.abs(sourceAspect - target) < 0.0001) return defaultCrop()
  const ax = Math.min(1, Math.max(0, anchorX))
  const ay = Math.min(1, Math.max(0, anchorY))
  if (sourceAspect > target) {
    const total = 1 - target / sourceAspect
    const left = total * ax
    return { left, top: 0, right: total - left, bottom: 0 }
  }
  const total = 1 - sourceAspect / target
  const top = total * ay
  return { left: 0, top, right: 0, bottom: total - top }
}

function transformTopLeft(x: number, y: number, w: number, h: number): Transform {
  const t = defaultTransform()
  t.centerX = x + w / 2
  t.centerY = y + h / 2
  t.width = w
  t.height = h
  return t
}

function layoutPlacement(
  timeline: Timeline,
  clip: Clip,
  rect: ops.LayoutSlotRect,
  fit: 'fill' | 'fit',
  anchorX: number,
  anchorY: number
): { transform: Transform; crop: Crop } {
  const canvasAspect = timeline.width / Math.max(1, timeline.height)
  const slotPixelAspect = rect.h > 0 ? (rect.w / rect.h) * canvasAspect : canvasAspect

  if (fit === 'fill') {
    const crop = cropFittingAspect(timeline, clip, slotPixelAspect, anchorX, anchorY)
    const vw = visibleWidthFraction(crop)
    const vh = visibleHeightFraction(crop)
    if (!(vw > 0) || !(vh > 0)) return { transform: transformTopLeft(rect.x, rect.y, rect.w, rect.h), crop }
    const w = rect.w / vw
    const h = rect.h / vh
    return { transform: transformTopLeft(rect.x - crop.left * w, rect.y - crop.top * h, w, h), crop }
  }

  const rel = mediaCanvasAspectFor(timeline, clip)
  if (rel === undefined || !(rel > 0)) {
    return { transform: transformTopLeft(rect.x, rect.y, rect.w, rect.h), crop: defaultCrop() }
  }
  let drawW: number
  let drawH: number
  if (rel * rect.h <= rect.w) { drawH = rect.h; drawW = rel * rect.h }
  else { drawW = rect.w; drawH = rect.w / rel }
  const ax = Math.min(1, Math.max(0, anchorX))
  const ay = Math.min(1, Math.max(0, anchorY))
  return {
    transform: transformTopLeft(rect.x + (rect.w - drawW) * ax, rect.y + (rect.h - drawH) * ay, drawW, drawH),
    crop: defaultCrop()
  }
}

// --- effects / blur keyframes (port of ClipEffectKeyframes + EffectRegistry) ---

function effectInsertIndex(stack: Effect[], type: string): number {
  const rankOf = (t: string): number => {
    const i = EFFECT_CANONICAL_ORDER.indexOf(t)
    return i === -1 ? Number.MAX_SAFE_INTEGER : i
  }
  const rank = rankOf(type)
  const at = stack.findIndex((e) => rankOf(e.type) > rank)
  return at === -1 ? stack.length : at
}

function gaussianBlurEffect(clip: Clip): Effect | undefined {
  return (clip.effects ?? []).find((e) => e.type === 'blur.gaussian')
}

function staticBlurRadius(clip: Clip): number {
  if (clip.mediaType === 'text') return clip.textStyle?.blur ?? 0
  return gaussianBlurEffect(clip)?.params.radius?.value ?? 0
}

function blurKeyframeTrack(clip: Clip): KeyframeTrack<number> | undefined {
  const track = gaussianBlurEffect(clip)?.params.radius?.track
  return track && track.keyframes.length ? track : undefined
}

function setBlurKeyframeTrack(clip: Clip, track: KeyframeTrack<number> | undefined): void {
  const active = track && track.keyframes.length ? track : undefined
  const stack = [...(clip.effects ?? [])]
  const existing = stack.findIndex((e) => e.type === 'blur.gaussian')
  if (active) {
    let index = existing
    if (index === -1) {
      index = effectInsertIndex(stack, 'blur.gaussian')
      stack.splice(index, 0, {
        id: newId(), type: 'blur.gaussian', enabled: true,
        params: { radius: { value: staticBlurRadius(clip) } }
      })
    }
    const param = stack[index].params.radius ?? { value: staticBlurRadius(clip) }
    if (clip.mediaType === 'text') param.value = undefined
    param.track = active
    stack[index].params.radius = param
  } else if (existing !== -1) {
    const param = stack[existing].params.radius ?? {}
    param.track = undefined
    stack[existing].params.radius = param
    if (clip.mediaType === 'text' || (param.value ?? 0) === 0) stack.splice(existing, 1)
  }
  clip.effects = stack.length ? stack : undefined
}

// --- keyframe row parsing (port of ToolExecutor's parseKeyframes family) ---

function kfInt(raw: unknown, path: string): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw)
  throw new ToolError(`${path}: expected integer`)
}

function kfDouble(raw: unknown, path: string): number {
  if (typeof raw !== 'number') throw new ToolError(`${path}: expected number`)
  if (!Number.isFinite(raw)) throw new ToolError(`${path}: value must be finite (got ${raw})`)
  return raw
}

function kfInterp(raw: unknown, path: string): Interpolation {
  if (raw === undefined || raw === null) return 'smooth'
  if (typeof raw === 'string' && (KEYFRAME_INTERPS as readonly string[]).includes(raw)) return raw as Interpolation
  throw new ToolError(`${path}: expected one of 'linear', 'hold', 'smooth' (got ${JSON.stringify(raw)})`)
}

function sortAndDedupe<V>(kfs: Keyframe<V>[]): Keyframe<V>[] {
  const sorted = [...kfs].sort((a, b) => a.frame - b.frame)
  const out: Keyframe<V>[] = []
  for (const kf of sorted) {
    if (out.length && out[out.length - 1].frame === kf.frame) out[out.length - 1] = kf
    else out.push(kf)
  }
  return out
}

function parseKeyframeRows<V>(
  rows: unknown[],
  opts: {
    path: string
    fieldNames: string[]
    validate?: (index: number, values: number[]) => void
    build: (values: number[]) => V
  }
): KeyframeTrack<V> {
  const arity = opts.fieldNames.length
  const labels = opts.fieldNames.join(', ')
  const minLen = arity + 1
  const maxLen = arity + 2
  const out: Keyframe<V>[] = []
  rows.forEach((raw, i) => {
    const path = `${opts.path}[${i}]`
    if (!Array.isArray(raw)) throw new ToolError(`${path}: expected array [frame, ${labels}, interp?]`)
    if (raw.length !== minLen && raw.length !== maxLen) {
      throw new ToolError(`${path}: expected [frame, ${labels}] or [frame, ${labels}, interp] (got ${raw.length} elements)`)
    }
    const frame = kfInt(raw[0], `${path}[0] (frame)`)
    const values: number[] = []
    for (let k = 0; k < arity; k++) values.push(kfDouble(raw[k + 1], `${path}[${k + 1}] (${opts.fieldNames[k]})`))
    opts.validate?.(i, values)
    const interp = kfInterp(raw.length > minLen ? raw[minLen] : undefined, `${path}[${minLen}] (interp)`)
    out.push({ frame, value: opts.build(values), interpolationOut: interp })
  })
  return { keyframes: sortAndDedupe(out) }
}

function parseScalarKeyframes(
  rows: unknown[],
  path: string,
  valueName = 'value',
  range?: [number, number]
): KeyframeTrack<number> {
  return parseKeyframeRows(rows, {
    path,
    fieldNames: [valueName],
    validate: (index, values) => {
      if (!range) return
      if (values[0] >= range[0] && values[0] <= range[1]) return
      throw new ToolError(
        `${path}[${index}][1] (${valueName}): must be between ${range[0]} and ${range[1]} (got ${values[0]})`
      )
    },
    build: (v) => v[0]
  })
}

const parsePairKeyframes = (rows: unknown[], path: string): KeyframeTrack<AnimPair> =>
  parseKeyframeRows(rows, { path, fieldNames: ['a', 'b'], build: (v) => ({ a: v[0], b: v[1] }) })

const parseCropKeyframes = (rows: unknown[], path: string): KeyframeTrack<Crop> =>
  parseKeyframeRows(rows, {
    path, fieldNames: ['top', 'right', 'bottom', 'left'],
    build: (v) => ({ left: v[3], top: v[0], right: v[1], bottom: v[2] })
  })

// --- crop / transform sampling ---

function sampleTrackValue<V>(
  track: KeyframeTrack<V>,
  frame: number,
  fallback: V,
  lerp: (a: V, b: V, t: number) => V
): V {
  const kfs = track.keyframes
  if (!kfs.length) return fallback
  if (kfs.length === 1) return kfs[0].value
  if (frame <= kfs[0].frame) return kfs[0].value
  const last = kfs[kfs.length - 1]
  if (frame >= last.frame) return last.value
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]
    const b = kfs[i + 1]
    if (frame >= a.frame && frame <= b.frame) {
      if (a.interpolationOut === 'hold') return a.value
      const span = b.frame - a.frame
      const t = span <= 0 ? 0 : (frame - a.frame) / span
      const eased = a.interpolationOut === 'smooth' ? t * t * (3 - 2 * t) : t
      return lerp(a.value, b.value, eased)
    }
  }
  return last.value
}

function cropAt(timeline: Timeline, clip: Clip): Crop {
  const track = clip.cropTrack
  if (!track || !track.keyframes.length) return clip.crop
  return sampleTrackValue(
    track,
    activeFrameOf(timeline) - clip.startFrame,
    clip.crop,
    (a, b, t) => ({
      left: a.left + (b.left - a.left) * t,
      top: a.top + (b.top - a.top) * t,
      right: a.right + (b.right - a.right) * t,
      bottom: a.bottom + (b.bottom - a.bottom) * t
    })
  )
}

function mergeCrop(current: Crop, parsed: Record<string, unknown>, path: string): Crop {
  const inset = (value: unknown, name: string): number | undefined => {
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ToolError(`${path}.${name} must be >= 0 (got ${JSON.stringify(value)})`)
    }
    if (value < 0) throw new ToolError(`${path}.${name} must be >= 0 (got ${value})`)
    return value
  }
  const out: Crop = { ...current }
  const l = inset(parsed.left, 'left'); if (l !== undefined) out.left = l
  const t = inset(parsed.top, 'top'); if (t !== undefined) out.top = t
  const r = inset(parsed.right, 'right'); if (r !== undefined) out.right = r
  const b = inset(parsed.bottom, 'bottom'); if (b !== undefined) out.bottom = b
  if (visibleWidthFraction(out) < MIN_VISIBLE_FRACTION || visibleHeightFraction(out) < MIN_VISIBLE_FRACTION) {
    throw new ToolError(
      `${path} must leave at least ${MIN_VISIBLE_FRACTION} of the source visible on each axis ` +
      `(got width ${visibleWidthFraction(out)}, height ${visibleHeightFraction(out)})`
    )
  }
  return out
}

function applyTransformPartial(clip: Clip, t: Record<string, unknown>): void {
  const num = (key: string): number | undefined => {
    const v = t[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new ToolError(`set_clip_properties.transform.${key} must be a number`)
    }
    return v
  }
  const bool = (key: string): boolean | undefined => {
    const v = t[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'boolean') throw new ToolError(`set_clip_properties.transform.${key} must be a boolean`)
    return v
  }
  const centerX = num('centerX'); if (centerX !== undefined) clip.transform.centerX = centerX
  const centerY = num('centerY'); if (centerY !== undefined) clip.transform.centerY = centerY
  const width = num('width'); if (width !== undefined) clip.transform.width = width
  const height = num('height'); if (height !== undefined) clip.transform.height = height
  const rotation = num('rotation')
  if (rotation !== undefined) { clip.transform.rotation = rotation; clip.rotationTrack = undefined }
  const flipHorizontal = bool('flipHorizontal'); if (flipHorizontal !== undefined) clip.transform.flipHorizontal = flipHorizontal
  const flipVertical = bool('flipVertical'); if (flipVertical !== undefined) clip.transform.flipVertical = flipVertical
}

// --- property application (port of ToolExecutor's apply*Changes family) ---

interface TimingFields {
  durationFrames?: number
  trimStartFrame?: number
  trimEndFrame?: number
  speed?: number
}

function applyTimingChanges(clip: Clip, f: TimingFields): string[] {
  const changed: string[] = []
  if (f.durationFrames !== undefined) { setDuration(clip, f.durationFrames); changed.push('durationFrames') }
  if (f.trimStartFrame !== undefined) { clip.trimStartFrame = f.trimStartFrame; changed.push('trimStartFrame') }
  if (f.trimEndFrame !== undefined) { clip.trimEndFrame = f.trimEndFrame; changed.push('trimEndFrame') }
  if (f.speed !== undefined) {
    if (clip.sourceClipType === 'sequence') {
      changed.push("speed skipped (nested timelines don't support retiming)")
    } else {
      if (f.durationFrames === undefined && f.speed > 0) {
        const sourceConsumed = clip.durationFrames * clip.speed
        setDuration(clip, Math.max(1, Math.round(sourceConsumed / f.speed)))
        changed.push('durationFrames')
      }
      clip.speed = f.speed
      changed.push('speed')
    }
  }
  return changed
}

interface PropertyChanges extends TimingFields {
  volumeDb?: number
  opacity?: number
  fadeInFrames?: number
  fadeOutFrames?: number
  fadeInInterpolation?: Interpolation
  fadeOutInterpolation?: Interpolation
  edgeRounding?: number
  edgeSoftness?: number
  transform?: Record<string, unknown>
  crop?: Crop
  blendMode?: BlendMode
  setBlendMode: boolean
}

function applyPropertyChanges(clip: Clip, ch: PropertyChanges): string[] {
  const changed = applyTimingChanges(clip, ch)
  if (ch.volumeDb !== undefined) {
    clip.volume = linearFromDb(ch.volumeDb)
    clip.volumeTrack = undefined
    changed.push('volumeDb')
  }
  if (ch.opacity !== undefined) { clip.opacity = ch.opacity; clip.opacityTrack = undefined; changed.push('opacity') }
  if (ch.fadeInFrames !== undefined) { setFade(clip, 'left', ch.fadeInFrames); changed.push('fadeInFrames') }
  if (ch.fadeOutFrames !== undefined) { setFade(clip, 'right', ch.fadeOutFrames); changed.push('fadeOutFrames') }
  if (ch.fadeInInterpolation !== undefined) { clip.fadeInInterpolation = ch.fadeInInterpolation; changed.push('fadeInInterpolation') }
  if (ch.fadeOutInterpolation !== undefined) { clip.fadeOutInterpolation = ch.fadeOutInterpolation; changed.push('fadeOutInterpolation') }
  if (ch.edgeRounding !== undefined) { clip.edgeRounding = ch.edgeRounding; changed.push('edgeRounding') }
  if (ch.edgeSoftness !== undefined) { clip.edgeSoftness = ch.edgeSoftness; changed.push('edgeSoftness') }
  if (ch.setBlendMode) { clip.blendMode = ch.blendMode; changed.push('blendMode') }
  if (ch.transform) { applyTransformPartial(clip, ch.transform); changed.push('transform') }
  if (ch.crop) { clip.crop = ch.crop; clip.cropTrack = undefined; changed.push('crop') }
  return changed
}

function timingPropagationPartners(timeline: Timeline, clipIds: string[]): string[] {
  const given = new Set(clipIds)
  const out = new Set<string>()
  for (const id of clipIds) {
    for (const pid of partnerIds(timeline, id)) if (!given.has(pid)) out.add(pid)
  }
  return [...out]
}

function linkedClipIdsSharingMedia(timeline: Timeline, anchorId: string): string[] {
  const hit = peek(timeline, anchorId)
  if (!hit) return [anchorId]
  const out = new Set<string>([anchorId])
  const gid = hit.clip.linkGroupId
  if (gid) {
    const mediaRef = hit.clip.mediaRef
    for (const track of timeline.tracks) {
      for (const c of track.clips) if (c.linkGroupId === gid && c.mediaRef === mediaRef) out.add(c.id)
    }
  }
  return [...out]
}

// --- copy_clip_settings (port of EditorViewModel+ClipSettings) ---

function applyingStaticSettings(timeline: Timeline, source: Clip, target: Clip): Clip {
  const result: Clip = structuredClone(target)
  const blurTrack = blurKeyframeTrack(target)
  const effects: Effect[] = []
  for (const effect of source.effects ?? []) {
    if (source.mediaType === 'text' && effect.type === 'blur.gaussian') continue
    const copy = structuredClone(effect)
    for (const key of Object.keys(copy.params)) copy.params[key] = { ...copy.params[key], track: undefined }
    effects.push(copy)
  }
  result.effects = effects.length ? effects : undefined

  if (source.mediaType === 'audio') {
    result.volume = source.volume
  } else if (source.mediaType === 'text') {
    result.opacity = source.opacity
    result.textStyle = structuredClone(source.textStyle)
    result.textAnimation = structuredClone(source.textAnimation)
    result.textFillMode = source.textFillMode
    result.transform.centerX = source.transform.centerX
    result.transform.centerY = source.transform.centerY
    result.transform.rotation = source.transform.rotation
    result.transform.flipHorizontal = source.transform.flipHorizontal
    result.transform.flipVertical = source.transform.flipVertical
  } else {
    result.opacity = source.opacity
    result.transform = structuredClone(source.transform)
    result.crop = structuredClone(source.crop)
    result.edgeRounding = source.edgeRounding
    result.edgeSoftness = source.edgeSoftness
    result.blendMode = source.blendMode
  }
  if (blurTrack) setBlurKeyframeTrack(result, blurTrack)
  void timeline
  return result
}

// ---------------------------------------------------------------------------
// remove_clips
// ---------------------------------------------------------------------------

export const removeClips = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['clipIds'], 'remove_clips')
  const clipIds = optStringArray(args, 'clipIds') ?? []
  if (!clipIds.length) throw new ToolError("Missing or empty 'clipIds' array")
  const timeline = store.activeTimeline()
  for (const id of clipIds) if (!peek(timeline, id)) throw new ToolError(`Clip not found: ${id}`)

  // UI linked-delete behavior: a clip in a link group takes its whole group.
  const expanded = expandLinkGroups(timeline, clipIds)
  const removeSet = new Set(expanded)
  const removedByTrack = new Map<string, number>()
  const nonEmptyBefore = new Set<string>()
  for (const track of timeline.tracks) {
    if (track.clips.length) nonEmptyBefore.add(track.id)
    const n = track.clips.filter((c) => removeSet.has(c.id)).length
    if (n) removedByTrack.set(track.id, n)
  }
  const trackCountBefore = timeline.tracks.length

  return store.perform(clipIds.length === 1 ? 'Remove Clip (Agent)' : 'Remove Clips (Agent)', () => {
    for (const track of timeline.tracks) track.clips = track.clips.filter((c) => !removeSet.has(c.id))

    // Prune only the tracks this call emptied (an already-empty track survives).
    const removedTracks: Record<string, unknown>[] = []
    for (let i = timeline.tracks.length - 1; i >= 0; i--) {
      const track = timeline.tracks[i]
      if (track.clips.length || !nonEmptyBefore.has(track.id)) continue
      removedTracks.unshift({
        trackId: track.id,
        index: i,
        label: trackLabel(track, i),
        type: track.type,
        clipsRemoved: removedByTrack.get(track.id) ?? 0
      })
      timeline.tracks.splice(i, 1)
    }

    const notes: string[] = []
    if (timeline.tracks.length !== trackCountBefore) {
      notes.push('Track indices shifted — re-read get_timeline before the next index-based call.')
    }
    return ok({
      clips: [],
      removedClipIds: expanded,
      ...(removedTracks.length ? { removedTracks } : {}),
      ...(notes.length ? { notes } : {}),
      summary: `Removed ${expanded.length} clip${expanded.length === 1 ? '' : 's'}` +
        `${removedTracks.length ? ` and pruned ${removedTracks.length} emptied track(s)` : ''}.`
    })
  })
}

// ---------------------------------------------------------------------------
// split_clips
// ---------------------------------------------------------------------------

export const splitClips = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['splits', 'trackIndex', 'frames'], 'split_clips')
  const splitsRaw = args.splits === undefined || args.splits === null ? [] : args.splits
  const framesRaw = args.frames === undefined || args.frames === null ? [] : args.frames
  if (!Array.isArray(splitsRaw)) throw new ToolError('splits: expected an array.')
  if (!Array.isArray(framesRaw)) throw new ToolError('frames: expected an array.')

  const hasSplits = splitsRaw.length > 0
  const hasTrack = (args.trackIndex !== undefined && args.trackIndex !== null) || framesRaw.length > 0
  if (hasSplits === hasTrack) {
    throw new ToolError(
      "Provide exactly one of 'splits' (an array of {clipId, atFrame}) or 'trackIndex'+'frames' (project frames to cut on one track)."
    )
  }

  const timeline = store.activeTimeline()
  interface Cut { trackIndex: number; atFrame: number; clipId: string }
  const points: Cut[] = []
  const seen = new Set<string>()
  const addCut = (trackIndex: number, atFrame: number, clip: Clip): void => {
    if (atFrame <= clip.startFrame || atFrame >= clipEnd(clip)) {
      throw new ToolError(
        `Frame ${atFrame} is outside clip ${clip.id} range (${clip.startFrame}..${clipEnd(clip)})`
      )
    }
    const key = `${trackIndex}:${atFrame}`
    if (seen.has(key)) return // duplicates ignored
    seen.add(key)
    points.push({ trackIndex, atFrame, clipId: clip.id })
  }

  if (hasSplits) {
    splitsRaw.forEach((raw, i) => {
      const path = `splits[${i}]`
      const entry = requireEntry(raw, path)
      validateUnknownKeys(entry, ['clipId', 'atFrame'], path)
      const clipId = inPath(path, () => requireString(entry, 'clipId'))
      const atFrame = inPath(path, () => optInt(entry, 'atFrame'))
      if (atFrame === undefined) throw new ToolError(`${path}: 'atFrame' is required`)
      const hit = peek(timeline, clipId)
      if (!hit) throw new ToolError(`Clip not found: ${clipId}`)
      addCut(hit.trackIndex, atFrame, hit.clip)
    })
  } else {
    const trackIndex = optInt(args, 'trackIndex')
    if (trackIndex === undefined || trackIndex < 0 || trackIndex >= timeline.tracks.length) {
      throw new ToolError(`trackIndex is required and must be in 0..${timeline.tracks.length - 1}`)
    }
    if (!framesRaw.length) throw new ToolError("'frames' must be a non-empty array of project frames")
    const track = timeline.tracks[trackIndex]
    framesRaw.forEach((raw, i) => {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        throw new ToolError(`frames[${i}] must be a finite number`)
      }
      const f = Math.trunc(raw)
      const clip = track.clips.find((c) => f > c.startFrame && f < clipEnd(c))
      if (!clip) throw new ToolError(`Frame ${f} is not strictly inside any clip on track ${trackIndex}`)
      addCut(trackIndex, f, clip)
    })
  }

  if (!points.length) throw new ToolError('No valid split points')

  return store.perform(points.length === 1 ? 'Split Clip (Agent)' : 'Split Clips (Agent)', () => {
    const touched = new Set<string>()
    for (const p of points) {
      const track = timeline.tracks[p.trackIndex]
      if (!track) continue
      // Re-resolve against the live timeline: an earlier cut in this batch may have
      // replaced the clip this point was validated against.
      const clip = track.clips.find((c) => c.id === p.clipId && p.atFrame > c.startFrame && p.atFrame < clipEnd(c))
        ?? track.clips.find((c) => p.atFrame > c.startFrame && p.atFrame < clipEnd(c))
      if (!clip) continue
      for (const id of [clip.id, ...partnerIds(timeline, clip.id)]) touched.add(id)
      // Splits linked partners at the same frame and regroups the right halves.
      for (const right of splitClipAt(timeline, clip.id, p.atFrame)) touched.add(right)
    }
    return ok({
      clips: rowsFor(timeline, [...touched]),
      summary: `Split at ${points.length} cut point${points.length === 1 ? '' : 's'} → ${touched.size} clip segment(s).`
    })
  })
}

// ---------------------------------------------------------------------------
// ripple_delete_ranges
// ---------------------------------------------------------------------------

export const rippleDeleteRanges = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['clipId', 'trackIndex', 'ranges', 'units', 'ignoreSyncLockedTracks'], 'ripple_delete_ranges')
  let rawRanges: unknown[]
  try { rawRanges = requireArray(args.ranges, 'ranges') } catch { throw new ToolError("Missing or empty 'ranges' array") }
  const units = optEnum(args, 'units', ['seconds', 'frames'] as const) ?? 'frames'
  const clipId = optString(args, 'clipId')
  const trackIndex = optInt(args, 'trackIndex')
  if ((clipId !== undefined) === (trackIndex !== undefined)) {
    throw new ToolError(
      "Provide exactly one of 'clipId' (cut within a single clip; allows 'seconds') or 'trackIndex' (cut project-frame ranges spanning a whole track in one call)."
    )
  }

  const pairs: [number, number][] = []
  rawRanges.forEach((raw, i) => {
    if (!Array.isArray(raw)) throw new ToolError(`ranges[${i}]: expected [start, end] (got ${JSON.stringify(raw)})`)
    if (raw.length !== 2) {
      throw new ToolError(`ranges[${i}]: expected [start, end] (got ${raw.length} element${raw.length === 1 ? '' : 's'})`)
    }
    const s = raw[0]; const e = raw[1]
    if (typeof s !== 'number' || !Number.isFinite(s) || typeof e !== 'number' || !Number.isFinite(e)) {
      throw new ToolError(`ranges[${i}]: range boundaries must be finite numbers`)
    }
    if (!(e > s)) throw new ToolError(`ranges[${i}]: end (${e}) must be greater than start (${s})`)
    pairs.push([s, e])
  })

  const ignoreIndexes = new Set<number>()
  if (args.ignoreSyncLockedTracks !== undefined && args.ignoreSyncLockedTracks !== null) {
    const raw = args.ignoreSyncLockedTracks
    if (!Array.isArray(raw)) throw new ToolError('ignoreSyncLockedTracks: expected an array.')
    raw.forEach((v, i) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new ToolError(`ignoreSyncLockedTracks[${i}] must be a track index`)
      }
      ignoreIndexes.add(Math.trunc(v))
    })
  }

  const timeline = store.activeTimeline()
  const fps = timeline.fps
  const frameRanges: FrameRange[] = []
  let dropped = 0
  let anchorTrackIndex: number

  if (clipId !== undefined) {
    const hit = peek(timeline, clipId)
    if (!hit) throw new ToolError(`Clip not found: ${clipId}`)
    const clip = hit.clip
    const end = clipEnd(clip)
    // 'frames' are project frames as-is; 'seconds' are source seconds mapped through trim/speed/position.
    const toFrame = (v: number): number =>
      units === 'frames'
        ? v
        : clip.startFrame + (v * fps - clip.trimStartFrame) / Math.max(clip.speed, 0.0001)
    const clamp = (v: number): number => Math.max(clip.startFrame, Math.min(end, Math.round(v)))
    for (const [a, b] of pairs) {
      const s = clamp(toFrame(a))
      const e = clamp(toFrame(b))
      if (e > s) frameRanges.push({ start: s, end: e })
      else dropped++
    }
    if (!frameRanges.length) {
      throw new ToolError(
        `No ranges fall within clip ${clipId} (frames ${clip.startFrame}..${end}). ` +
        `In '${units}' units, ranges must overlap the clip's visible span.`
      )
    }
    anchorTrackIndex = hit.trackIndex
  } else {
    const ti = trackIndex as number
    if (units !== 'frames') {
      throw new ToolError("units 'seconds' requires a clipId for source-media mapping; with trackIndex, ranges are project frames.")
    }
    if (ti < 0 || ti >= timeline.tracks.length) throw new ToolError(`Track index out of range: ${ti}`)
    const total = ops.timelineEnd(timeline)
    const clamp = (v: number): number => Math.max(0, Math.min(total, Math.round(v)))
    for (const [a, b] of pairs) {
      const s = clamp(a)
      const e = clamp(b)
      if (e > s) frameRanges.push({ start: s, end: e })
      else dropped++
    }
    if (!frameRanges.length) throw new ToolError(`No valid project-frame ranges to delete on track ${ti}.`)
    anchorTrackIndex = ti
  }

  const merged = mergeRanges(frameRanges.filter((r) => r.end > r.start))

  return ok(executeRippleDelete({ anchorTrackIndex, merged, ignoreIndexes, dropped, label: 'Ripple Delete (Agent)' }))
}

/**
 * Shared ripple engine entry — port of `rippleDeleteRangesOnTrack`: clears the
 * merged ranges from the anchor track plus every sync-locked track and linked
 * A/V partner, shifts survivors (and markers) left, and validates shifts up
 * front. Takes a caller-chosen undo label so `remove_words` / `remove_silence`
 * record their own undo step through the identical engine.
 */
export function executeRippleDelete(opts: {
  anchorTrackIndex: number
  merged: FrameRange[]
  ignoreIndexes: Set<number>
  dropped?: number
  label: string
}): Record<string, unknown> {
  const { label } = opts
  return store.perform(label, () => rippleMutation(opts))
}

/** Mutation body only — wrap it in your own `store.perform` when several
 *  ripples must share one undo step (`remove_silence`'s whole-timeline pass). */
export function rippleMutation(opts: {
  anchorTrackIndex: number
  merged: FrameRange[]
  ignoreIndexes: Set<number>
  dropped?: number
}): Record<string, unknown> {
  const { anchorTrackIndex, merged, ignoreIndexes } = opts
  const dropped = opts.dropped ?? 0
  const timeline = store.activeTimeline()
  const ignoreIds = new Set(
    [...ignoreIndexes].map((i) => timeline.tracks[i]?.id).filter((id): id is string => !!id)
  )
  const removedFrames = merged.reduce((n, r) => n + (r.end - r.start), 0)
  {
    const anchorTrackId = timeline.tracks[anchorTrackIndex].id
    const clearTrackIds = new Set<string>([anchorTrackId])
    for (const track of timeline.tracks) {
      if (track.syncLocked && !ignoreIds.has(track.id)) clearTrackIds.add(track.id)
    }
    // Ensure all linked partners of affected clips are included to keep A/V in sync.
    let frontier = [...clearTrackIds]
    while (frontier.length) {
      const added: string[] = []
      for (const tid of frontier) {
        const track = timeline.tracks.find((t) => t.id === tid)
        if (!track) continue
        for (const clip of track.clips) {
          if (!clip.linkGroupId) continue
          if (!merged.some((r) => r.start < clipEnd(clip) && r.end > clip.startFrame)) continue
          for (const pid of partnerIds(timeline, clip.id)) {
            const pLoc = peek(timeline, pid)
            if (!pLoc || clearTrackIds.has(pLoc.track.id)) continue
            clearTrackIds.add(pLoc.track.id)
            added.push(pLoc.track.id)
          }
        }
      }
      frontier = added
    }

    const shiftingIds = new Set<string>(clearTrackIds)
    for (const track of timeline.tracks) {
      if (track.syncLocked && !ignoreIds.has(track.id)) shiftingIds.add(track.id)
    }
    const violation = multicamAtomicityViolation(timeline, shiftingIds)
    if (violation) throw new ToolError(violation)

    // Refuse up front if a sync-locked follower can't absorb the shift after clearing.
    for (let ti = 0; ti < timeline.tracks.length; ti++) {
      const track = timeline.tracks[ti]
      if (clearTrackIds.has(track.id)) continue
      if (!track.syncLocked || ignoreIds.has(track.id)) continue
      const reason = validateShifts(timeline, ti, rippleShiftsForRanges(track.clips, merged))
      if (reason) throw new ToolError(reason)
    }

    const anchorBeforeIds = new Set(timeline.tracks[anchorTrackIndex].clips.map((c) => c.id))

    let shiftedClips = 0
    for (const tid of clearTrackIds) {
      const track = timeline.tracks.find((t) => t.id === tid)
      if (!track) continue
      for (const r of merged) ops.clearRegion(track, r.start, r.end)
    }
    for (let ti = 0; ti < timeline.tracks.length; ti++) {
      const track = timeline.tracks[ti]
      const isClear = clearTrackIds.has(track.id)
      const isSync = track.syncLocked && !ignoreIds.has(track.id)
      if (!isClear && !isSync) continue
      for (const s of rippleShiftsForRanges(track.clips, merged)) {
        const hit = peek(timeline, s.clipId)
        if (!hit) continue
        hit.clip.startFrame = s.newStartFrame
        shiftedClips++
      }
      ops.sortClips(track)
    }
    rippleMarkersClose(timeline, merged)

    // Anchor track's post-cut layout (surviving + new fragments) so the caller needn't re-read.
    const anchorTrack = timeline.tracks[anchorTrackIndex]
    const fragments = [...anchorTrack.clips]
      .sort((a, b) => a.startFrame - b.startFrame)
      .map((c) => ({ clipId: c.id, startFrame: c.startFrame, durationFrames: c.durationFrames }))
    const removedClipIds = [...anchorBeforeIds].filter((id) => !anchorTrack.clips.some((c) => c.id === id))

    return {
      clips: rowsFor(timeline, fragments.map((f) => f.clipId)),
      removedFrames,
      clearedTracks: clearTrackIds.size,
      shiftedClips,
      anchorTrackIndex,
      resultingFragments: fragments,
      removedClipIds,
      ...(dropped ? { rangesIgnored: dropped } : {}),
      summary: `Removed ${removedFrames} frame(s) across ${merged.length} range(s); ` +
        `${clearTrackIds.size} track(s) cleared, ${shiftedClips} clip(s) shifted left.`
    }
  }
}

// ---------------------------------------------------------------------------
// swap_clip_media
// ---------------------------------------------------------------------------

export const swapClipMedia = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['clipId', 'mediaRef'], 'swap_clip_media')
  const clipId = requireString(args, 'clipId')
  const mediaRef = requireString(args, 'mediaRef')
  const timeline = store.activeTimeline()
  const fps = timeline.fps

  const replacement = store.manifest.entries.find((e) => e.id === mediaRef)
  if (!replacement) throw new ToolError(`Replacement media not found: ${mediaRef}`)

  const hit = peek(timeline, clipId)
  if (!hit) throw new ToolError(`Clip not found: ${clipId}`)
  const anchor = hit.clip
  if (anchor.mediaType === 'text' || anchor.sourceClipType === 'text' || anchor.sourceClipType === 'sequence') {
    throw new ToolError('This clip does not support media source swapping.')
  }
  const affectedClipIds = linkedClipIdsSharingMedia(timeline, clipId).sort()
  if (affectedClipIds.some((id) => peek(timeline, id)?.clip.multicamGroupId !== undefined)) {
    throw new ToolError('Use change_cam for multicam clips.')
  }
  const targets = affectedClipIds.map((id) => peek(timeline, id)?.clip).filter((c): c is Clip => !!c)
  if (!targets.every((t) => t.sourceClipType === replacement.type)) {
    throw new ToolError("Replacement must match the clip's source type.")
  }

  const oldMediaRef = anchor.mediaRef
  if (oldMediaRef === replacement.id) {
    return ok({
      clips: [],
      changed: false,
      clipId,
      oldMediaRef,
      mediaRef: replacement.id,
      affectedClipIds,
      summary: 'Clip already uses that source — nothing changed.'
    })
  }

  if (replacement.type === 'video' && replacement.hasAudio !== true &&
      targets.some((t) => t.mediaType === 'audio')) {
    throw new ToolError('Replacement video has no audio for the linked clip.')
  }

  // Image sources are stills: their tail trim is meaningless. Everything else must
  // cover each clip's current source range.
  const trimEndFrames = new Map<string, number>()
  if (replacement.type !== 'image') {
    const available = Math.floor((replacement.duration ?? 0) * fps)
    if (!(available > 0)) throw new ToolError('Replacement media has no valid duration.')
    for (const t of targets) {
      const consumed = Math.round(t.durationFrames * t.speed)
      const required = t.trimStartFrame + consumed
      if (required < 0 || required > available) {
        throw new ToolError("Replacement media is too short for the clip's source range.")
      }
      trimEndFrames.set(t.id, available - required)
    }
  }

  return store.perform('Replace Clip Source (Agent)', () => {
    for (const id of affectedClipIds) {
      const loc = peek(timeline, id)
      if (!loc) continue
      loc.clip.mediaRef = replacement.id
      const trimEnd = trimEndFrames.get(id)
      if (trimEnd !== undefined) loc.clip.trimEndFrame = trimEnd
    }
    return ok({
      clips: rowsFor(timeline, affectedClipIds),
      changed: true,
      clipId,
      oldMediaRef,
      mediaRef: replacement.id,
      affectedClipIds,
      summary: `Swapped ${clipId} to ${replacement.id}${affectedClipIds.length > 1 ? ` (and ${affectedClipIds.length - 1} linked clip(s))` : ''}.`
    })
  })
}

// ---------------------------------------------------------------------------
// set_clip_properties
// ---------------------------------------------------------------------------

const SET_PROP_KEYS = [
  'clipIds', 'durationFrames', 'trimStartFrame', 'trimEndFrame', 'speed', 'volumeDb', 'opacity',
  'fadeInFrames', 'fadeOutFrames', 'fadeInInterpolation', 'fadeOutInterpolation',
  'edgeRounding', 'edgeSoftness', 'transform', 'crop', 'blendMode', 'transitionOut'
]
const TRANSFORM_KEYS = ['centerX', 'centerY', 'width', 'height', 'rotation', 'flipHorizontal', 'flipVertical']
const CROP_KEYS = ['left', 'top', 'right', 'bottom']
const TRANSITION_KEYS = ['type', 'durationFrames', 'color']
const TRANSITION_TYPES: readonly TransitionType[] = ['crossDissolve', 'dipToColor', 'wipeLeft', 'wipeRight']

function validateTransformShape(t: Record<string, unknown>): void {
  for (const key of ['centerX', 'centerY', 'width', 'height', 'rotation']) {
    const v = t[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new ToolError(`set_clip_properties.transform.${key} must be a number`)
    }
  }
  for (const key of ['flipHorizontal', 'flipVertical']) {
    const v = t[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'boolean') throw new ToolError(`set_clip_properties.transform.${key} must be a boolean`)
  }
}

export const setClipProperties = (args: Record<string, unknown>): ToolOutput => {
  // Nested unknown-key checks come first (mirrors Swift's validation order).
  const transformRaw = args.transform !== undefined && args.transform !== null ? args.transform : undefined
  if (transformRaw !== undefined) {
    if (typeof transformRaw !== 'object' || Array.isArray(transformRaw)) {
      throw new ToolError('set_clip_properties.transform: expected object')
    }
    validateUnknownKeys(transformRaw as Record<string, unknown>, TRANSFORM_KEYS, 'set_clip_properties.transform')
  }
  const cropRaw = args.crop !== undefined && args.crop !== null ? args.crop : undefined
  if (cropRaw !== undefined) {
    if (typeof cropRaw !== 'object' || Array.isArray(cropRaw)) {
      throw new ToolError('set_clip_properties.crop: expected object')
    }
    validateUnknownKeys(cropRaw as Record<string, unknown>, CROP_KEYS, 'set_clip_properties.crop')
  }
  // `transitionOut: null` removes the transition, so it is validated here but counts as
  // a property even though it is null.
  const transitionRaw = args.transitionOut
  if (transitionRaw !== undefined && transitionRaw !== null) {
    if (typeof transitionRaw !== 'object' || Array.isArray(transitionRaw)) {
      throw new ToolError('set_clip_properties.transitionOut: expected object or null to remove it')
    }
    validateUnknownKeys(transitionRaw as Record<string, unknown>, TRANSITION_KEYS, 'set_clip_properties.transitionOut')
  }
  validateUnknownKeys(args, SET_PROP_KEYS, 'set_clip_properties')
  if (transformRaw !== undefined) validateTransformShape(transformRaw as Record<string, unknown>)

  const clipIds = optStringArray(args, 'clipIds') ?? []
  const hasTransition = transitionRaw !== undefined
  const hasProp = hasTransition ||
    SET_PROP_KEYS.some((k) => k !== 'clipIds' && args[k] !== undefined && args[k] !== null)
  if (!clipIds.length) throw new ToolError("Provide a non-empty 'clipIds' array")
  if (!hasProp) throw new ToolError('set_clip_properties needs at least one property to apply')

  const durationFrames = optInt(args, 'durationFrames')
  const trimStartFrame = optInt(args, 'trimStartFrame')
  const trimEndFrame = optInt(args, 'trimEndFrame')
  const speed = optNumber(args, 'speed')
  const volumeDb = optNumber(args, 'volumeDb')
  const opacity = optNumber(args, 'opacity')
  const fadeInFrames = optInt(args, 'fadeInFrames')
  const fadeOutFrames = optInt(args, 'fadeOutFrames')
  const edgeRounding = optNumber(args, 'edgeRounding')
  const edgeSoftness = optNumber(args, 'edgeSoftness')
  const blendModeRaw = optEnum(args, 'blendMode', BLEND_MODE_LIST)
  const hasBlendMode = args.blendMode !== undefined && args.blendMode !== null

  // transitionOut: an object sets/replaces the outgoing transition, null removes it.
  let transition: ClipTransition | undefined
  if (hasTransition && transitionRaw !== null && transitionRaw !== undefined) {
    const raw = transitionRaw as Record<string, unknown>
    const type = raw.type
    if (typeof type !== 'string' || !(TRANSITION_TYPES as readonly string[]).includes(type)) {
      throw new ToolError(
        `set_clip_properties.transitionOut.type must be one of ${TRANSITION_TYPES.join(', ')} (got '${String(type)}')`
      )
    }
    const durationFrames = optInt(raw, 'durationFrames')
    if (durationFrames === undefined || durationFrames < 1) {
      throw new ToolError(
        `set_clip_properties.transitionOut.durationFrames must be an integer >= 1 (got '${String(raw.durationFrames)}')`
      )
    }
    let color = type === 'dipToColor' ? { r: 0, g: 0, b: 0, a: 1 } : undefined
    if (raw.color !== undefined && raw.color !== null) {
      if (typeof raw.color !== 'string') {
        throw new ToolError('set_clip_properties.transitionOut.color: expected a hex string such as "#000000"')
      }
      color = parseColor(raw.color, 'set_clip_properties.transitionOut.color')
    }
    transition = { type: type as TransitionType, durationFrames, ...(color ? { color } : {}) }
  }

  const fadeInterp = (key: string): Interpolation | undefined => {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (typeof v === 'string' && (FADE_INTERPS as readonly string[]).includes(v)) return v as Interpolation
    throw new ToolError(`${key} must be 'linear' or 'smooth' (got '${String(v)}')`)
  }

  if (durationFrames !== undefined && durationFrames < 1) throw new ToolError(`durationFrames must be >= 1 (got ${durationFrames})`)
  if (speed !== undefined && speed <= 0) throw new ToolError(`speed must be > 0 (got ${speed})`)
  if (volumeDb !== undefined && (volumeDb < VOLUME_FLOOR_DB || volumeDb > VOLUME_CEILING_DB)) {
    throw new ToolError(`volumeDb must be between ${VOLUME_FLOOR_DB} and +${VOLUME_CEILING_DB} dB (got ${volumeDb})`)
  }
  if (opacity !== undefined && (opacity < 0 || opacity > 1)) throw new ToolError(`opacity must be between 0 and 1 (got ${opacity})`)
  if (fadeInFrames !== undefined && fadeInFrames < 0) throw new ToolError(`fadeInFrames must be >= 0 (got ${fadeInFrames})`)
  if (fadeOutFrames !== undefined && fadeOutFrames < 0) throw new ToolError(`fadeOutFrames must be >= 0 (got ${fadeOutFrames})`)
  const fadeInInterpolation = fadeInterp('fadeInInterpolation')
  const fadeOutInterpolation = fadeInterp('fadeOutInterpolation')
  for (const [name, value] of [['edgeRounding', edgeRounding], ['edgeSoftness', edgeSoftness]] as const) {
    if (value === undefined) continue
    if (!(value >= 0 && value <= 1)) throw new ToolError(`${name} must be between 0 and 1 (got ${value})`)
  }
  if (trimStartFrame !== undefined && trimStartFrame < 0) throw new ToolError(`trimStartFrame must be >= 0 (got ${trimStartFrame})`)
  if (trimEndFrame !== undefined && trimEndFrame < 0) throw new ToolError(`trimEndFrame must be >= 0 (got ${trimEndFrame})`)

  const timeline = store.activeTimeline()
  const targets = new Map<string, Clip>()
  for (const id of clipIds) {
    const loc = peek(timeline, id)
    if (!loc) throw new ToolError(`Clip not found: ${id}`)
    targets.set(id, loc.clip)
  }

  const timing = durationFrames !== undefined || trimStartFrame !== undefined ||
    trimEndFrame !== undefined || speed !== undefined
  if (timing && clipIds.some((id) => targets.get(id)?.multicamGroupId !== undefined)) {
    throw new ToolError(
      "Timing fields would slip a multicam clip out of sync — switch angles with change_cam; " +
      "split/delete and property fields (volumeDb, opacity, edgeRounding, edgeSoftness, transform, crop) stay editable."
    )
  }

  // Fades must fit the clip's duration AFTER the same timing changes are applied.
  if (fadeInFrames !== undefined || fadeOutFrames !== undefined) {
    for (const id of clipIds) {
      const base = targets.get(id)
      if (!base) continue
      const candidate = structuredClone(base)
      applyTimingChanges(candidate, { durationFrames, trimStartFrame, trimEndFrame, speed })
      const fi = fadeInFrames ?? candidate.fadeInFrames
      const fo = fadeOutFrames ?? candidate.fadeOutFrames
      if (fi > candidate.durationFrames || fo > candidate.durationFrames - fi) {
        throw new ToolError(
          `Fades for clip ${id} must fit within its resulting duration of ${candidate.durationFrames} frames ` +
          `(fadeInFrames ${fi} + fadeOutFrames ${fo})`
        )
      }
    }
  }

  const sortedIds = (filter: (c: Clip) => boolean): string[] =>
    [...targets.entries()].filter(([, c]) => filter(c)).map(([id]) => id).sort()

  // blendMode applies only to visual clips; "normal" clears it.
  let blendMode: BlendMode | undefined
  if (hasBlendMode) {
    const nonVisual = sortedIds((c) => c.mediaType === 'text' || c.mediaType === 'audio')
    if (nonVisual.length) throw new ToolError(`blendMode only applies to video/image clips: ${nonVisual.join(', ')}`)
    if (blendModeRaw !== undefined && blendModeRaw !== 'normal') blendMode = blendModeRaw
  }
  if (edgeRounding !== undefined || edgeSoftness !== undefined) {
    const unsupported = sortedIds((c) => c.mediaType === 'audio' || c.mediaType === 'text')
    if (unsupported.length) {
      throw new ToolError(`edgeRounding and edgeSoftness only apply to non-text visual clips: ${unsupported.join(', ')}`)
    }
  }
  if (hasTransition) {
    const audio = sortedIds((c) => c.mediaType === 'audio')
    if (audio.length) throw new ToolError(`transitionOut only applies to visual clips: ${audio.join(', ')}`)
  }

  const cropFields = cropRaw as Record<string, unknown> | undefined
  const hasCrop = !!cropFields && CROP_KEYS.some((k) => cropFields[k] !== undefined && cropFields[k] !== null)
  const crops = new Map<string, Crop>()
  if (hasCrop) {
    const unsupported = sortedIds((c) => c.mediaType === 'audio' || c.mediaType === 'text')
    if (unsupported.length) throw new ToolError(`crop only applies to non-text visual clips: ${unsupported.join(', ')}`)
    for (const id of clipIds) {
      const clip = targets.get(id)
      if (!clip) continue
      crops.set(id, mergeCrop(cropAt(timeline, clip), cropFields as Record<string, unknown>, 'set_clip_properties.crop'))
    }
  }

  // Timing changes ripple to linked partners so L/J cuts stay put together.
  const partners = timing ? timingPropagationPartners(timeline, clipIds) : []

  const notes: string[] = []
  // Tell the agent up front when the transition it just asked for cannot render the way
  // it asked: the incoming side needs a clip that starts where this one ends (or
  // overlaps it) plus head handle frames to dissolve in from.
  if (transition) {
    for (const id of clipIds) {
      const loc = peek(timeline, id)
      if (!loc) continue
      const idx = loc.track.clips.findIndex((c) => c.id === id)
      const next = loc.track.clips[idx + 1]
      const endA = clipEnd(loc.clip)
      if (!next) {
        notes.push(`${id}: no clip follows it on this track — a transition needs an incoming clip.`)
        continue
      }
      const overlap = endA - next.startFrame
      if (overlap < 0) {
        notes.push(`${id}: the next clip starts ${-overlap} frames after this one ends, so it renders as a hard cut.`)
        continue
      }
      if (overlap > 0) {
        const width = Math.min(
          transition.durationFrames,
          endA - loc.clip.startFrame,
          clipEnd(next) - next.startFrame
        )
        if (width < transition.durationFrames) {
          notes.push(`${id}: the clips only overlap ${width} frame(s), so the transition renders over that, not ${transition.durationFrames}.`)
        }
        continue
      }
      const headHandle = next.mediaType === 'video' || next.mediaType === 'caption'
        ? (next.trimStartFrame ?? 0)
        : Number.POSITIVE_INFINITY
      const lead = Math.min(
        transition.durationFrames,
        endA - loc.clip.startFrame,
        clipEnd(next) - next.startFrame,
        headHandle
      )
      if (lead <= 0) {
        notes.push(`${id}: the next clip has no head handle to dissolve in from, so it renders as a hard cut.`)
      } else if (lead < transition.durationFrames) {
        notes.push(`${id}: the next clip has ${lead} frame(s) of head handle, so the transition renders ${lead} frame(s) instead of ${transition.durationFrames}.`)
      }
    }
  }
  const cleared = clipIds.filter((id) => {
    const c = targets.get(id)
    if (!c) return false
    const rotationCleared = transformRaw !== undefined &&
      (transformRaw as Record<string, unknown>).rotation != null
    return (volumeDb !== undefined && c.volumeTrack !== undefined) ||
      (opacity !== undefined && c.opacityTrack !== undefined) ||
      (rotationCleared && c.rotationTrack !== undefined) ||
      (hasCrop && c.cropTrack !== undefined)
  })
  if (cleared.length) notes.push(`Setting a static value cleared existing keyframes on: ${cleared.join(', ')}.`)

  const before = new Map<string, string>()
  for (const id of [...clipIds, ...partners]) {
    const c = peek(timeline, id)?.clip
    if (c) before.set(id, JSON.stringify(c))
  }

  return store.perform(clipIds.length === 1 ? 'Set Clip Property (Agent)' : 'Set Clip Properties (Agent)', () => {
    for (const id of clipIds) {
      const loc = peek(timeline, id)
      if (!loc) continue
      const changed = applyPropertyChanges(loc.clip, {
        durationFrames, trimStartFrame, trimEndFrame, speed,
        volumeDb, opacity, fadeInFrames, fadeOutFrames,
        fadeInInterpolation, fadeOutInterpolation,
        edgeRounding, edgeSoftness,
        transform: transformRaw as Record<string, unknown> | undefined,
        crop: crops.get(id),
        blendMode,
        setBlendMode: hasBlendMode
      })
      for (const entry of changed) if (entry.includes('skipped')) notes.push(`${id}: ${entry}`)
      if (hasTransition) {
        if (transition) loc.clip.transitionOut = { ...transition }
        else delete loc.clip.transitionOut
      }
    }
    // Partners only receive timing fields; text partners don't take trim/speed.
    for (const pid of partners) {
      const loc = peek(timeline, pid)
      if (!loc) continue
      const isText = loc.clip.mediaType === 'text'
      applyPropertyChanges(loc.clip, {
        durationFrames,
        trimStartFrame: isText ? undefined : trimStartFrame,
        trimEndFrame: isText ? undefined : trimEndFrame,
        speed: isText ? undefined : speed,
        setBlendMode: false
      })
    }

    let changed = false
    for (const [id, json] of before) {
      const now = peek(timeline, id)?.clip
      if (now && JSON.stringify(now) !== json) { changed = true; break }
    }
    const touched = dedupe([...clipIds, ...partners])
    return ok({
      clips: rowsFor(timeline, touched),
      changed,
      ...(notes.length ? { notes } : {}),
      summary: `Applied ${hasProp ? SET_PROP_KEYS.filter((k) => k !== 'clipIds' && args[k] !== undefined && args[k] !== null).join(', ') : ''} ` +
        `to ${clipIds.length} clip(s)${partners.length ? ` (+${partners.length} linked partner(s))` : ''}.`
    })
  })
}

// ---------------------------------------------------------------------------
// copy_clip_settings
// ---------------------------------------------------------------------------

export const copyClipSettings = (args: Record<string, unknown>): ToolOutput => {
  const targetTrackRaw = args.targetTrack !== undefined && args.targetTrack !== null ? args.targetTrack : undefined
  if (targetTrackRaw !== undefined) {
    if (typeof targetTrackRaw !== 'object' || Array.isArray(targetTrackRaw)) {
      throw new ToolError('copy_clip_settings.targetTrack: expected object')
    }
    validateUnknownKeys(targetTrackRaw as Record<string, unknown>, ['trackId', 'range'], 'copy_clip_settings.targetTrack')
  }
  validateUnknownKeys(args, ['sourceClipId', 'targetClipIds', 'targetTrack'], 'copy_clip_settings')
  const sourceClipId = requireString(args, 'sourceClipId')

  const explicitRaw = args.targetClipIds !== undefined && args.targetClipIds !== null ? args.targetClipIds : undefined
  if (explicitRaw !== undefined && !Array.isArray(explicitRaw)) throw new ToolError('targetClipIds: expected an array.')
  const hasIds = explicitRaw !== undefined
  const hasTrack = targetTrackRaw !== undefined
  if (hasIds === hasTrack) throw new ToolError("Provide exactly one of 'targetClipIds' or 'targetTrack'")

  const timeline = store.activeTimeline()
  const sourceHit = peek(timeline, sourceClipId)
  if (!sourceHit) throw new ToolError(`Clip not found: ${sourceClipId}`)
  const settings = structuredClone(sourceHit.clip)

  let targetClipIds: string[]
  let targetSelection: Record<string, unknown> | undefined
  let incompatibleClipCount = 0
  let sourceExcluded = false

  if (hasIds) {
    targetClipIds = dedupe((explicitRaw as unknown[]).map((v) => String(v)))
    if (!targetClipIds.length) throw new ToolError("Provide a non-empty 'targetClipIds' array")
  } else {
    const obj = targetTrackRaw as Record<string, unknown>
    const trackId = requireString(obj, 'trackId')
    const track = timeline.tracks.find((t) => t.id === trackId)
    if (!track) throw new ToolError(`Track not found: ${trackId}`)
    let range: FrameRange | undefined
    if (obj.range !== undefined && obj.range !== null) {
      const r = obj.range
      const okRange = Array.isArray(r) && r.length === 2 &&
        typeof r[0] === 'number' && Number.isFinite(r[0]) && r[0] >= 0 &&
        typeof r[1] === 'number' && Number.isFinite(r[1]) && r[1] > r[0]
      if (!okRange) {
        throw new ToolError('targetTrack.range must be [startFrame, endFrame) with 0 <= startFrame < endFrame')
      }
      range = { start: Math.trunc(r[0] as number), end: Math.trunc(r[1] as number) }
    }
    const scoped = track.clips.filter((c) => !range || (c.startFrame < range.end && clipEnd(c) > range.start))
    targetClipIds = scoped
      .filter((c) => c.id !== sourceClipId && c.mediaType === settings.mediaType)
      .map((c) => c.id)
    sourceExcluded = scoped.some((c) => c.id === sourceClipId)
    incompatibleClipCount = scoped.filter((c) => c.id !== sourceClipId && c.mediaType !== settings.mediaType).length
    if (!targetClipIds.length) {
      throw new ToolError(`No ${settings.mediaType} clips matched targetTrack ${trackId}`)
    }
    targetSelection = { trackId, ...(obj.range !== undefined && obj.range !== null ? { range: obj.range } : {}) }
  }

  return store.perform('Copy Clip Settings (Agent)', () => {
    const transfer = applyClipSettings(settings, targetClipIds, timeline)
    return ok({
      clips: rowsFor(timeline, transfer.changedClipIds),
      changed: transfer.changedClipIds.length > 0,
      sourceClipId,
      mediaType: settings.mediaType,
      ...(targetSelection
        ? {
            targetTrack: targetSelection,
            matchedClipCount: targetClipIds.length,
            changedClipCount: transfer.changedClipIds.length,
            unchangedClipCount: transfer.unchangedClipIds.length,
            incompatibleClipCount,
            sourceExcluded
          }
        : { targetClipIds, changedClipIds: transfer.changedClipIds, unchangedClipIds: transfer.unchangedClipIds }),
      summary: `Copied ${settings.mediaType} settings from ${sourceClipId} to ${targetClipIds.length} clip(s); ` +
        `${transfer.changedClipIds.length} changed, ${transfer.unchangedClipIds.length} unchanged.`
    })
  })
}

// ---------------------------------------------------------------------------
// set_keyframes
// ---------------------------------------------------------------------------

export const setKeyframes = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['clipId', 'property', 'keyframes'], 'set_keyframes')
  const clipId = requireString(args, 'clipId')
  const property = requireString(args, 'property')
  const rows = args.keyframes
  if (!Array.isArray(rows)) throw new ToolError("Missing required field 'keyframes' (must be an array)")
  if (!(KEYFRAME_PROPERTIES as readonly string[]).includes(property)) {
    throw new ToolError(`Unknown property '${property}'. Expected one of: ${[...KEYFRAME_PROPERTIES].sort().join(', ')}`)
  }
  const prop = property as KeyframeProperty

  const timeline = store.activeTimeline()
  const hit = peek(timeline, clipId)
  if (!hit) throw new ToolError(`Clip not found: ${clipId}`)
  const clip = hit.clip
  if (prop === 'blur' && !isVisual(clip.mediaType)) {
    throw new ToolError(`Clip ${clipId} does not support blur keyframes.`)
  }

  // Parse (and range-check) every row up front so a bad value never mutates state.
  const makeApply = (): (() => void) => {
    switch (prop) {
      case 'volumeDb': {
        const kfs = parseScalarKeyframes(rows, 'keyframes', 'decibels', [VOLUME_FLOOR_DB, VOLUME_CEILING_DB])
        return () => { clip.volumeTrack = kfs.keyframes.length ? kfs : undefined }
      }
      case 'opacity': {
        const kfs = parseScalarKeyframes(rows, 'keyframes', 'value', [0, 1])
        return () => { clip.opacityTrack = kfs.keyframes.length ? kfs : undefined }
      }
      case 'rotation': {
        const kfs = parseScalarKeyframes(rows, 'keyframes')
        return () => { clip.rotationTrack = kfs.keyframes.length ? kfs : undefined }
      }
      case 'position': {
        const kfs = parsePairKeyframes(rows, 'keyframes')
        return () => { clip.positionTrack = kfs.keyframes.length ? kfs : undefined }
      }
      case 'scale': {
        const kfs = parsePairKeyframes(rows, 'keyframes')
        return () => { clip.scaleTrack = kfs.keyframes.length ? kfs : undefined }
      }
      case 'crop': {
        const kfs = parseCropKeyframes(rows, 'keyframes')
        return () => { clip.cropTrack = kfs.keyframes.length ? kfs : undefined }
      }
      case 'blur': {
        const kfs = parseScalarKeyframes(rows, 'keyframes', 'value', [0, 100])
        return () => setBlurKeyframeTrack(clip, kfs.keyframes.length ? kfs : undefined)
      }
      default:
        throw new ToolError(`Unknown property '${prop}'`)
    }
  }
  const apply = makeApply()

  return store.perform('Set Keyframes (Agent)', () => {
    apply()
    const notes = rows.length ? [] : [`Cleared ${prop} keyframes.`]
    return ok({
      clips: rowsFor(timeline, [clipId]),
      property: prop,
      keyframeCount: rows.length,
      ...(notes.length ? { notes } : {}),
      summary: rows.length
        ? `Set ${rows.length} ${prop} keyframe(s) on ${clipId}.`
        : `Cleared ${prop} keyframes on ${clipId}.`
    })
  })
}

// ---------------------------------------------------------------------------
// apply_layout
// ---------------------------------------------------------------------------

const LAYOUT_ANCHORS: Record<string, [number, number]> = {
  center: [0.5, 0.5],
  top: [0.5, 0], bottom: [0.5, 1], left: [0, 0.5], right: [1, 0.5],
  top_left: [0, 0], top_right: [1, 0], bottom_left: [0, 1], bottom_right: [1, 1]
}

/** Swift's `three_up` middle slot is called `center`; accept both names either way. */
const SLOT_ALIASES: Record<string, string> = { center: 'middle', middle: 'center' }

interface LayoutPlan {
  rect: ops.LayoutSlotRect
  slot: string
  mediaRef?: string
  clipIds?: string[]
  anchorX: number
  anchorY: number
  src?: ResolvedSource
  duration?: number
  trimStart?: number
  trimEnd?: number
}

export const applyLayout = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['layout', 'slots', 'startFrame', 'endFrame', 'fit'], 'apply_layout')
  const layoutName = requireString(args, 'layout')
  const rawSlots = args.slots
  if (!Array.isArray(rawSlots)) throw new ToolError('slots: expected an array.')

  rawSlots.forEach((raw, i) => {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      validateUnknownKeys(
        raw as Record<string, unknown>,
        ['slot', 'mediaRef', 'clipIds', 'anchor', 'anchorX', 'anchorY'],
        `slots[${i}]`
      )
    }
  })

  const template = ops.LAYOUT_TEMPLATES[layoutName]
  if (!template) {
    throw new ToolError(`unknown layout '${layoutName}'. Valid: ${Object.keys(ops.LAYOUT_TEMPLATES).join(', ')}`)
  }
  const fitRaw = args.fit !== undefined && args.fit !== null ? args.fit : 'fill'
  if (fitRaw !== 'fill' && fitRaw !== 'fit') throw new ToolError(`invalid fit '${String(fitRaw)}'. Valid: fill, fit`)
  const fit = fitRaw as 'fill' | 'fit'
  if (!rawSlots.length) throw new ToolError("apply_layout needs a non-empty 'slots' array")

  const resolveRect = (name: string): ops.LayoutSlotRect | undefined =>
    template.find((s) => s.slot === name) ??
    (SLOT_ALIASES[name] ? template.find((s) => s.slot === SLOT_ALIASES[name]) : undefined)

  const plans: LayoutPlan[] = []
  const seenSlots = new Set<string>()
  const seenClips = new Set<string>()
  let usesMedia = false
  let usesClip = false

  rawSlots.forEach((raw, i) => {
    const path = `slots[${i}]`
    const entry = requireEntry(raw, path)
    const slotName = inPath(path, () => requireString(entry, 'slot'))
    const rect = resolveRect(slotName)
    if (!rect) {
      throw new ToolError(`${path}: '${slotName}' is not a slot of layout '${layoutName}'. Slots: ${template.map((s) => s.slot).join(', ')}`)
    }
    if (seenSlots.has(rect.slot)) throw new ToolError(`${path}: duplicate slot '${slotName}'`)
    seenSlots.add(rect.slot)

    const mediaRef = optString(entry, 'mediaRef')
    const hasClipIds = entry.clipIds !== undefined && entry.clipIds !== null
    if ((mediaRef !== undefined) === hasClipIds) {
      throw new ToolError(`${path}: provide exactly one of 'mediaRef' or 'clipIds'`)
    }
    let clipIds: string[] | undefined
    if (hasClipIds) {
      const rawIds = entry.clipIds
      if (!Array.isArray(rawIds)) throw new ToolError(`${path}: 'clipIds' must be an array`)
      clipIds = (rawIds as unknown[]).map((v) => String(v))
      if (!clipIds.length) throw new ToolError(`${path}: 'clipIds' must not be empty`)
      for (const cid of clipIds) {
        if (seenClips.has(cid)) {
          throw new ToolError(`${path}: clip '${cid}' is assigned to more than one slot; each clip can fill only one.`)
        }
        seenClips.add(cid)
      }
    }

    let anchorX = 0.5
    let anchorY = 0.5
    const anchor = optString(entry, 'anchor')
    if (anchor !== undefined) {
      const a = LAYOUT_ANCHORS[anchor]
      if (!a) {
        throw new ToolError(
          `${path}: invalid anchor '${anchor}'. Valid: ${Object.keys(LAYOUT_ANCHORS).sort().join(', ')}, or anchorX/anchorY for in-between values.`
        )
      }
      anchorX = a[0]
      anchorY = a[1]
    }
    const ax = optNumber(entry, 'anchorX')
    if (ax !== undefined) {
      if (!(ax >= 0 && ax <= 1)) throw new ToolError(`${path}: anchorX must be between 0 and 1 (got ${ax})`)
      anchorX = ax
    }
    const ay = optNumber(entry, 'anchorY')
    if (ay !== undefined) {
      if (!(ay >= 0 && ay <= 1)) throw new ToolError(`${path}: anchorY must be between 0 and 1 (got ${ay})`)
      anchorY = ay
    }

    usesMedia = usesMedia || mediaRef !== undefined
    usesClip = usesClip || hasClipIds
    plans.push({ rect, slot: rect.slot, mediaRef, clipIds, anchorX, anchorY })
  })

  const missing = template.map((s) => s.slot).filter((s) => !seenSlots.has(s))
  if (missing.length) {
    throw new ToolError(`layout '${layoutName}' needs every slot filled. Missing: ${missing.join(', ')}`)
  }
  if (usesMedia && usesClip) {
    throw new ToolError("apply_layout: don't mix 'mediaRef' and 'clipIds' — either place new clips (all mediaRef) or re-layout existing clips (all clipIds).")
  }

  const timeline = store.activeTimeline()
  const fps = timeline.fps
  const startFrame = optInt(args, 'startFrame') ?? 0
  const endFrame = optInt(args, 'endFrame')

  if (usesMedia) {
    if (startFrame < 0) throw new ToolError(`startFrame must be >= 0 (got ${startFrame})`)
    const duration = endFrame !== undefined ? endFrame - startFrame : 0
    if (duration < 1) throw new ToolError('apply_layout placing new clips requires endFrame > startFrame.')
    for (const p of plans) {
      const ref = p.mediaRef as string
      const path = `slot '${p.slot}'`
      const src = resolveSource(ref, path)
      if (src.type !== 'video' && src.type !== 'image' && src.type !== 'sequence') {
        throw new ToolError(`slot '${p.slot}': ${ref} is ${src.type}; layout slots take video, image, or nested timeline.`)
      }
      const placement = resolvePlacement(src, fps, { durationFrames: duration, path, framesLabel: 'endFrame' })
      p.src = src
      p.duration = placement.duration
      p.trimStart = placement.trimStart
      p.trimEnd = tailTrim(src, fps, placement.trimStart, placement.duration)
    }
  } else {
    const rangesByTrack = new Map<string, { slot: string; start: number; end: number }[]>()
    const intervalsBySlot = new Map<string, FrameRange[]>()
    const push = <V>(map: Map<string, V[]>, key: string, value: V): void => {
      const arr = map.get(key)
      if (arr) arr.push(value)
      else map.set(key, [value])
    }
    for (const p of plans) {
      for (const cid of p.clipIds as string[]) {
        const loc = peek(timeline, cid)
        if (!loc) throw new ToolError(`slot '${p.slot}': clip not found: ${cid}`)
        const mt = loc.clip.mediaType
        if (mt !== 'video' && mt !== 'image' && mt !== 'sequence') {
          throw new ToolError(`slot '${p.slot}': clip ${cid} is ${mt}; layout applies to video, image, and nested timeline clips.`)
        }
        const start = loc.clip.startFrame
        const end = clipEnd(loc.clip)
        for (const other of rangesByTrack.get(loc.track.id) ?? []) {
          if (other.slot !== p.slot && start < other.end && other.start < end) {
            throw new ToolError(
              `clips in slots '${other.slot}' and '${p.slot}' are on the same track and their times overlap; ` +
              'only the first would render. Move them to separate tracks (or place new clips with mediaRef) so every region shows.'
            )
          }
        }
        push(rangesByTrack, loc.track.id, { slot: p.slot, start, end })
        push(intervalsBySlot, p.slot, { start, end })
      }
    }
    if (plans.length > 1) {
      const candidates = [...intervalsBySlot.values()].flat().map((r) => r.start)
      const coincides = candidates.some((f) =>
        [...intervalsBySlot.values()].every((ivs) => ivs.some((r) => r.start <= f && f < r.end))
      )
      if (!coincides) {
        throw new ToolError(
          "the selected clips never play at the same time, so no single frame shows every region. " +
          'Overlap their timeline ranges (or place new clips with mediaRef) before laying them out.'
        )
      }
    }
  }

  const trackIdsBefore = new Set(timeline.tracks.map((t) => t.id))
  const nonEmptyBefore = new Set(timeline.tracks.filter((t) => t.clips.length > 0).map((t) => t.id))

  return store.perform('Apply Layout (Agent)', () => {
    const slots: Record<string, string[]> = {}
    const touched: string[] = []

    if (usesMedia) {
      // One stacked video track per slot; later-created tracks sit on top (index 0 renders on top).
      const trackBySlot = new Map<string, Track>()
      for (const t of template) {
        if (!plans.some((p) => p.slot === t.slot)) continue
        trackBySlot.set(t.slot, createLabeledTrack(timeline, ops.firstFreeIndex('video', timeline), 'video'))
      }
      for (const p of plans) {
        const track = trackBySlot.get(p.slot)
        const src = p.src
        if (!track || !src) continue
        const duration = p.duration as number
        const trimStart = p.trimStart as number
        const trimEnd = p.trimEnd as number
        ops.clearRegion(track, startFrame, startFrame + duration)
        const link = shouldLinkAudio(src, track.type)
        const linkGroupId = link ? newId(ID_PREFIXES.group) : undefined
        const clip = makePlacementClip(src, timeline, { startFrame, duration, trimStart, trimEnd }, linkGroupId)
        track.clips.push(clip)
        ops.sortClips(track)
        slots[p.slot] = [clip.id]
        touched.push(clip.id)

        if (linkGroupId) {
          const dest = resolveOrCreateAudioTrack(timeline, startFrame, duration)
          ops.clearRegion(dest, startFrame, startFrame + duration)
          const audio = makeLinkedAudioClip(src, startFrame, duration, trimStart, trimEnd, linkGroupId)
          dest.clips.push(audio)
          ops.sortClips(dest)
          touched.push(audio.id)
        }
      }
    } else {
      for (const p of plans) slots[p.slot] = p.clipIds as string[]
    }

    for (const p of plans) {
      for (const cid of slots[p.slot] ?? []) {
        const loc = peek(timeline, cid)
        if (!loc) continue
        const placed = layoutPlacement(timeline, loc.clip, p.rect, fit, p.anchorX, p.anchorY)
        loc.clip.transform = placed.transform
        loc.clip.crop = placed.crop
        loc.clip.cropTrack = undefined
        loc.clip.positionTrack = undefined
        loc.clip.scaleTrack = undefined
        loc.clip.rotationTrack = undefined
        touched.push(cid)
      }
    }

    // Prune only tracks this call emptied (a track that already was empty survives).
    for (let i = timeline.tracks.length - 1; i >= 0; i--) {
      const track = timeline.tracks[i]
      if (!track.clips.length && nonEmptyBefore.has(track.id)) timeline.tracks.splice(i, 1)
    }

    const createdTracks = timeline.tracks
      .filter((t) => !trackIdsBefore.has(t.id))
      .map((t) => ({
        trackId: t.id,
        index: timeline.tracks.indexOf(t),
        label: trackLabel(t, timeline.tracks.indexOf(t)),
        type: t.type
      }))

    const notes: string[] = []
    if (!usesMedia) {
      notes.push("Stacking follows current track order (index 0 on top); fix with manage_tracks reorder if an inset isn't on top.")
    }
    if (createdTracks.length) {
      notes.push('Track indices shifted — re-read get_timeline before the next index-based call.')
    }
    return ok({
      clips: rowsFor(timeline, dedupe(touched)),
      layout: layoutName,
      slots,
      ...(createdTracks.length ? { createdTracks } : {}),
      ...(notes.length ? { notes } : {}),
      summary: `Applied ${layoutName} across ${Object.keys(slots).length} slot(s)` +
        `${createdTracks.length ? ` on ${createdTracks.length} new track(s)` : ''}.`
    })
  })
}

// ---------------------------------------------------------------------------
// sync_clips
// ---------------------------------------------------------------------------

export const syncClips = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['referenceClipId', 'targetClipId', 'targetClipIds', 'mode', 'searchWindowSeconds', 'minConfidence'], 'sync_clips')
  const referenceClipId = requireString(args, 'referenceClipId')
  const targets = [...(optStringArray(args, 'targetClipIds') ?? [])]
  const single = optString(args, 'targetClipId')
  if (single) targets.push(single)
  if (!targets.length) throw new ToolError('sync_clips: provide targetClipId or targetClipIds.')

  const timeline = store.activeTimeline()
  if ([...targets, referenceClipId].some((id) => peek(timeline, id)?.clip.multicamGroupId !== undefined)) {
    throw new ToolError("sync_clips: multicam clips are already aligned by their group's sync maps — re-syncing would move them out of the group.")
  }

  const mode = optEnum(args, 'mode', ['auto', 'audio', 'timecode'] as const) ?? 'auto'
  const searchWindow = optNumber(args, 'searchWindowSeconds')
  if (searchWindow !== undefined && (!Number.isFinite(searchWindow) || searchWindow <= 0)) {
    throw new ToolError('sync_clips: searchWindowSeconds must be finite and > 0.')
  }
  const minConfidence = optNumber(args, 'minConfidence') ?? 0.5
  if (!(minConfidence >= 0 && minConfidence <= 1)) {
    throw new ToolError(`sync_clips: minConfidence must be between 0 and 1 (got ${minConfidence})`)
  }

  // Honest refusal: no audio cross-correlation (or timecode probe) exists in this build,
  // so 'auto' can't pick a method for the caller.
  if (mode === 'auto') {
    throw new ToolError(
      "sync_clips: mode 'auto' needs audio cross-correlation (or embedded source timecode), which this build doesn't provide. " +
      "Pass mode 'timecode' or 'audio' explicitly — both align deterministically from source offsets; " +
      'no correlation is performed and searchWindowSeconds/minConfidence are accepted but unused.'
    )
  }

  const refLoc = peek(timeline, referenceClipId)
  if (!refLoc) throw new ToolError('sync_clips: Reference clip unavailable.')
  const refClip = refLoc.clip
  const refTrackIndex = refLoc.trackIndex
  const refUnitKey = refClip.linkGroupId ?? refClip.id
  const method = mode === 'timecode' ? 'timecode' as const : 'audio' as const

  interface Move { clipId: string; toTrack: number; toFrame: number }
  const allMoves: Move[] = []
  const movedIds = new Set<string>()
  const failures: { clipId: string; reason: string }[] = []
  const synced: { clipId: string; offsetFrames: number }[] = []
  const durationOf = (id: string): number => peek(timeline, id)?.clip.durationFrames ?? 0

  const clobberReference = (moves: Move[]): boolean =>
    moves.some((m) => m.toTrack === refTrackIndex &&
      m.toFrame < clipEnd(refClip) && refClip.startFrame < m.toFrame + durationOf(m.clipId))

  const overlapQueued = (moves: Move[]): boolean =>
    moves.some((m) => {
      const end = m.toFrame + durationOf(m.clipId)
      return allMoves.some((o) => o.toTrack === m.toTrack &&
        m.toFrame < o.toFrame + durationOf(o.clipId) && o.toFrame < end)
    })

  const queueMove = (clipId: string, toFrame: number): string | undefined => {
    const loc = peek(timeline, clipId)
    if (!loc) return 'Clip not found.'
    const delta = toFrame - loc.clip.startFrame
    const moves: Move[] = [{ clipId, toTrack: loc.trackIndex, toFrame }]
    // Include all linked partners regardless of position, so pairs never split apart.
    for (const pid of partnerIds(timeline, clipId)) {
      if (pid === referenceClipId) continue
      const p = peek(timeline, pid)
      if (!p) continue
      moves.push({ clipId: pid, toTrack: p.trackIndex, toFrame: p.clip.startFrame + delta })
    }
    if (clipId !== referenceClipId && clobberReference(moves)) {
      return "Shares the reference's track — move it to its own track first."
    }
    if (overlapQueued(moves)) return 'Overlaps another clip being synced on the same track.'
    for (const m of moves) {
      if (movedIds.has(m.clipId)) continue
      movedIds.add(m.clipId)
      allMoves.push(m)
    }
    return undefined
  }

  const seenUnits = new Set<string>()
  for (const targetId of targets) {
    if (targetId === referenceClipId) continue // the reference never moves for itself
    const loc = peek(timeline, targetId)
    if (!loc) { failures.push({ clipId: targetId, reason: 'Clip not found.' }); continue }
    const unitKey = loc.clip.linkGroupId ?? loc.clip.id
    if (unitKey === refUnitKey) {
      failures.push({ clipId: targetId, reason: 'Clip is linked to the reference — they already move together.' })
      continue
    }
    if (seenUnits.has(unitKey)) continue
    seenUnits.add(unitKey)

    // Deterministic source-offset alignment: equal source offsets land on the same frame.
    const newStart = loc.clip.trimStartFrame + (refClip.startFrame - refClip.trimStartFrame)
    const reason = queueMove(targetId, newStart)
    if (reason) { failures.push({ clipId: targetId, reason }); continue }
    synced.push({ clipId: targetId, offsetFrames: 0 })
  }

  if (!synced.length) {
    throw new ToolError(`sync_clips: ${failures[0]?.reason ?? 'no clips aligned'}`)
  }

  // Reference stays put unless a target would land before frame 0 — then the whole group slides right.
  let shift = 0
  const minToFrame = Math.min(...allMoves.map((m) => m.toFrame))
  shift = Math.max(0, -minToFrame)
  if (shift > 0) {
    const reason = queueMove(referenceClipId, refClip.startFrame)
    if (reason) {
      for (const s of synced) failures.push({ clipId: s.clipId, reason })
      synced.length = 0
    }
  }
  if (!synced.length) {
    throw new ToolError(`sync_clips: ${failures[0]?.reason ?? 'no clips aligned'}`)
  }

  const moveByClip = new Map(allMoves.map((m) => [m.clipId, m]))
  for (const s of synced) {
    const m = moveByClip.get(s.clipId)
    const current = peek(timeline, s.clipId)?.clip.startFrame ?? 0
    s.offsetFrames = m ? m.toFrame + shift - current : 0
  }

  const moves = allMoves
    .map((m) => ({ ...m, toFrame: m.toFrame + shift }))
    .filter((m) => m.toFrame !== (peek(timeline, m.clipId)?.clip.startFrame ?? m.toFrame))

  return store.perform('Synchronize Clips (Agent)', () => {
    for (const m of moves) {
      const loc = peek(timeline, m.clipId)
      if (!loc) continue
      loc.clip.startFrame = Math.max(0, m.toFrame)
      ops.sortClips(loc.track)
    }
    const touched = dedupe([...synced.map((s) => s.clipId), ...moves.map((m) => m.clipId)])
    const notes = [
      method === 'timecode'
        ? 'Aligned by deterministic source offset (start − trimStart); embedded source timecode was not read and no audio correlation was performed.'
        : 'Aligned by deterministic source offset (start − trimStart); audio cross-correlation was not performed, so searchWindowSeconds and minConfidence are accepted but unused.'
    ]
    return ok({
      clips: rowsFor(timeline, touched),
      referenceClipId,
      synced: synced.map((s) => ({ clipId: s.clipId, offsetFrames: s.offsetFrames, confidence: 1, method })),
      ...(shift > 0 ? { shiftedFrames: shift } : {}),
      ...(failures.length ? { failed: failures } : {}),
      notes,
      summary: `Aligned ${synced.length} clip(s) to ${referenceClipId} by ${method} source offset` +
        `${shift > 0 ? ` (group shifted right ${shift} frame(s) past frame 0)` : ''}.`
    })
  })
}

// --- copy_clip_settings transfer engine (port of EditorViewModel.applyClipSettings) ---

function applyClipSettings(
  settings: Clip,
  targetClipIds: string[],
  timeline: Timeline
): { changedClipIds: string[]; unchangedClipIds: string[] } {
  const targetIds = dedupe(targetClipIds)
  if (!targetIds.length) throw new ToolError('Provide at least one target clip.')
  const replacements = new Map<string, Clip>()
  for (const id of targetIds) {
    const hit = peek(timeline, id)
    if (!hit) throw new ToolError(`Clip not found: ${id}`)
    if (hit.clip.mediaType !== settings.mediaType) {
      throw new ToolError(`Clip ${id} is ${hit.clip.mediaType}; copied settings require ${settings.mediaType} clips.`)
    }
    replacements.set(id, id === settings.id ? hit.clip : applyingStaticSettings(timeline, settings, hit.clip))
  }
  const changedClipIds = targetIds.filter((id) => {
    const current = peek(timeline, id)?.clip
    const replacement = replacements.get(id)
    if (!current || !replacement) return false
    return JSON.stringify(current) !== JSON.stringify(replacement)
  })
  const changed = new Set(changedClipIds)
  for (const id of changedClipIds) {
    const hit = peek(timeline, id)
    const replacement = replacements.get(id)
    if (hit && replacement) hit.track.clips[hit.track.clips.indexOf(hit.clip)] = replacement
  }
  return { changedClipIds, unchangedClipIds: targetIds.filter((id) => !changed.has(id)) }
}
