/**
 * Clip clipboard — the port of `EditorViewModel+Clipboard.swift`.
 *
 * Copy lives in the renderer (it snapshots the selection, as the original's view model
 * does); Paste lands here so the clone runs as one undoable transaction, exactly like the
 * original's `cloneClipsAt`. The original exposes no MCP tool for copy/paste either, so
 * this is UI-only IPC that still walks the shared undo history.
 */
import { store, ToolError } from './store'
import { clearRegion, sortClips } from './ops'
import { newId, ID_PREFIXES, type Clip, type ClipType, type Timeline, type Track } from '@shared/model'
import type { ClipboardClip } from '../shared/api'

/** `ClipType.isVisual` — our caption type plays the original's subtitle role. */
const isVisual = (type: ClipType): boolean => type !== 'audio' && type !== 'caption'

/** `ClipType.isCompatible(with:)` — equal types, or both visual. */
const trackAccepts = (trackType: ClipType, mediaType: ClipType): boolean =>
  trackType === mediaType || (isVisual(trackType) && isVisual(mediaType))

/** Nested-timeline ids a timeline reaches through its `mediaType: 'sequence'` clips. */
function nestedTimelineRefs(timeline: Timeline): string[] {
  const out: string[] = []
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.mediaType === 'sequence' && clip.mediaRef) out.push(clip.mediaRef)
    }
  }
  return out
}

/** `wouldCreateNestCycle(nesting:into:)` — a pasted nest must not contain this timeline. */
function wouldNestCycle(childId: string, intoTimelineId: string): boolean {
  const seen = new Set<string>()
  const stack = [childId]
  while (stack.length) {
    const id = stack.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    if (id === intoTimelineId) return true
    const child = store.timelineById(id)
    if (child) stack.push(...nestedTimelineRefs(child))
  }
  return false
}

/** `clipDisplayLabel(for:)` — enough of it to make the refusal toast readable. */
function clipLabel(clip: Clip): string {
  const text = (clip.textContent ?? '').replace(/\s+/g, ' ').trim()
  if (text) return text
  const entry = store.manifest.entries.find((e) => e.id === clip.mediaRef)
  return entry?.name ?? clip.mediaRef
}

export interface PasteOutcome {
  /** ids of the clones, in placement order — the new selection, as in the original */
  clipIds: string[]
  /** clips skipped because pasting them would nest this timeline inside itself */
  skipped: string[]
}

/** One `cloneClipsAt` placement - Swift's private `ClonePlacement`. */
export interface ClonePlacement {
  source: Clip
  track: Track
  dstStart: number
}

/**
 * `cloneClipsAt(_:actionName:)` - the shared cloning core for Paste and Option+drag
 * duplicate: clear each destination region (overwrite), clone with fresh ids, then sort
 * every track. Link/caption group ids are remapped consistently so a multi-clip copy
 * stays linked to itself, and a lone copy of a linked clip lands unlinked.
 */
export function cloneClipsAt(placements: ClonePlacement[], actionName: string): string[] {
  if (!placements.length) return []
  const timeline = store.activeTimeline()
  return store.perform(actionName, () => {
    const groupCounts = new Map<string, number>()
    for (const p of placements) {
      const group = p.source.linkGroupId
      if (group) groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1)
    }
    const groups = new Map<string, string>()
    const remap = (old: string): string => {
      const known = groups.get(old)
      if (known) return known
      const fresh = newId(ID_PREFIXES.group)
      groups.set(old, fresh)
      return fresh
    }

    // Overwrite the destinations first (`clearRegion(trackIndex:, prune: false)` in Swift).
    for (const p of placements) clearRegion(p.track, p.dstStart, p.dstStart + p.source.durationFrames)

    const created: string[] = []
    for (const p of placements) {
      const clone: Clip = structuredClone(p.source)
      clone.id = newId(ID_PREFIXES.clip)
      clone.startFrame = p.dstStart
      // `Clip.freshenIds(groups:)` - but a copied link group of one is dropped instead.
      if (clone.linkGroupId) {
        clone.linkGroupId = (groupCounts.get(clone.linkGroupId) ?? 0) > 1
          ? remap(clone.linkGroupId)
          : undefined
      }
      if (clone.captionGroupId) clone.captionGroupId = remap(clone.captionGroupId)
      // The copy is not a member of the session's multicam group.
      delete clone.multicamGroupId
      p.track.clips.push(clone)
      created.push(clone.id)
    }
    for (const track of timeline.tracks) sortClips(track)
    return created
  })
}

/**
 * `duplicateClipsToPositions(_:)` - Option+drag's landing. The dragged clip is cloned at
 * the drop target (clearing that region), and the clones become the selection. Unlike
 * Paste this never consults the clipboard; the source clip stays where it was.
 */
export function duplicateClips(clipId: string, toTrack: number, toFrame: number): { clipIds: string[] } {
  const timeline = store.activeTimeline()
  let source: Clip | undefined
  for (const track of timeline.tracks) {
    const hit = track.clips.find((c) => c.id === clipId)
    if (hit) {
      source = hit
      break
    }
  }
  if (!source) throw new ToolError(`duplicate: no clip '${clipId}' on this timeline`)
  if (!Number.isInteger(toTrack) || toTrack < 0 || toTrack >= timeline.tracks.length) {
    throw new ToolError(`duplicate: track ${toTrack} is not on this timeline`)
  }
  const dest = timeline.tracks[toTrack]
  if (!trackAccepts(dest.type, source.mediaType)) {
    throw new ToolError(`duplicate: a ${source.mediaType} clip can't land on the ${dest.type} track`)
  }
  return {
    clipIds: cloneClipsAt(
      [{ source, track: dest, dstStart: Math.max(0, Math.round(toFrame) || 0) }],
      'Duplicate Clip'
    )
  }
}

/**
 * `pasteClips(atTrack:atFrame:)` + `cloneClipsAt(_:actionName:)` — clear each destination
 * region (overwrite), clone with fresh ids, then sort every track. Link/caption group ids
 * are remapped consistently so a multi-clip copy stays linked to itself, and a lone copy
 * of a linked clip lands unlinked.
 */
export function pasteClips(entries: ClipboardClip[], atTrack: number, atFrame: number): PasteOutcome {
  if (!Array.isArray(entries) || !entries.length) throw new ToolError('the clipboard is empty')
  const timeline = store.activeTimeline()
  if (!Number.isInteger(atTrack) || atTrack < 0 || atTrack >= timeline.tracks.length) {
    throw new ToolError(`paste: track ${atTrack} is not on this timeline`)
  }
  const anchor = Math.max(0, Math.round(Number(atFrame) || 0))

  interface Placement { source: Clip; track: Track; dstStart: number }
  const placements: Placement[] = []
  const skipped: string[] = []

  for (const entry of entries) {
    const clip = entry?.clip
    if (!clip || typeof clip.id !== 'string') continue
    const dstTrack = atTrack + Math.trunc(Number(entry.trackOffset) || 0)
    if (dstTrack < 0 || dstTrack >= timeline.tracks.length) continue
    const track = timeline.tracks[dstTrack]
    if (!trackAccepts(track.type, clip.mediaType)) continue
    // A pasted nest must not make this timeline contain itself.
    if (clip.sourceClipType === 'sequence' && wouldNestCycle(clip.mediaRef, timeline.id)) {
      skipped.push(clipLabel(clip))
      continue
    }
    placements.push({ source: clip, track, dstStart: anchor + Math.trunc(Number(entry.frameOffset) || 0) })
  }

  if (!placements.length) {
    throw new ToolError(
      skipped.length
        ? `Can't paste "${skipped[0]}" here — it would nest this timeline inside itself.`
        : 'nothing in the clipboard fits those tracks'
    )
  }

  const action = placements.length === 1 ? 'Paste Clip' : 'Paste Clips'
  const clipIds = cloneClipsAt(placements, action)

  return { clipIds, skipped }
}
