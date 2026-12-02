/**
 * Shift+edge ripple trim - the port of `EditorViewModel+Ripple.swift`'s
 * `rippleTrimClip` / `planRippleTrim`.
 *
 * UI-only IPC like paste and Option+drag duplicate: the original's MCP has no ripple
 * trim tool either (its `ripple_*` tools cover ranges and inserts), so this channel
 * keeps the 50-tool surface unchanged while still running through the shared undo
 * history as one "Ripple Trim" step.
 *
 * The plan follows Swift exactly: resize the dragged edge plus every linked partner
 * (and multicam clips sharing that edge), clamp the shared delta by the tightest
 * source/`duration - 1`/sync-locked-left-room constraint, then push (or pull) every
 * clip that starts at or after the target's old end by the same delta. Timeline
 * markers open on growth and close on shrink.
 */
import { store, ToolError } from './store'
import { sortClips } from './ops'
import * as ops from './ops'
import { Clip, Timeline, Track } from '@shared/model'
import {
  multicamClipsOf,
  multicamManualRippleViolation,
  partnerIds,
  rippleMarkersClose,
  rippleMarkersOpen,
  setDuration
} from './mcp/impl/clips'

export type TrimEdge = 'left' | 'right'

export interface RippleTrimRequest {
  clipId: string
  edge: TrimEdge
  deltaFrames: number
  /** `trimHeadroom(linked:)` - linked propagation is on unless the caller says no. */
  propagateToLinked?: boolean
}

export interface RippleTrimOutcome {
  /** Timeline-frame duration change applied to every resized clip. */
  durationDelta: number
  /** Sync-locked obstacle that stopped a shrink (`ripplePlan.blockedAtFrame`). */
  blockedAtFrame?: number
  resizedClipIds: string[]
  shiftedClips: number
}

const clipEnd = (clip: Clip): number => clip.startFrame + clip.durationFrames

/** Swift `Int(Double.rounded())` - nearest, ties away from zero. */
const swiftRound = (n: number): number => (n < 0 ? -Math.round(-n) : Math.round(n))

interface Resize {
  clipId: string
  trimStart: number
  trimEnd: number
  duration: number
}

interface Shift {
  clipId: string
  newStartFrame: number
}

/** `EditorViewModel.trimValues(for:edge:delta:)` - speed-scaled source headroom. */
function trimValues(clip: Clip, edge: TrimEdge, delta: number): { trimStart: number; trimEnd: number } {
  const speed = clip.speed || 1
  const sourceDelta = swiftRound(delta * speed)
  // Image/Text clips have no source material to run out of, so their trim fields can
  // go negative (`trimValues`'s `unbounded`).
  const unbounded = clip.mediaType === 'image' || clip.mediaType === 'text'
  if (edge === 'left') {
    const next = clip.trimStartFrame + sourceDelta
    return { trimStart: unbounded ? next : Math.max(0, next), trimEnd: clip.trimEndFrame }
  }
  const next = clip.trimEndFrame - sourceDelta
  return { trimStart: clip.trimStartFrame, trimEnd: unbounded ? next : Math.max(0, next) }
}

/** `rippleTrimDurationDelta(for:edge:delta:)` - timeline delta from a source shift. */
function rippleDurationDelta(clip: Clip, edge: TrimEdge, delta: number): number {
  const fields = trimValues(clip, edge, delta)
  const sourceShift =
    fields.trimStart - clip.trimStartFrame + (fields.trimEnd - clip.trimEndFrame)
  return -swiftRound(sourceShift / (clip.speed || 1))
}

/** `multicamRippleCohort(for:edge:)` - group siblings that share the dragged edge. */
function multicamCohort(timeline: Timeline, clip: Clip, edge: TrimEdge): Clip[] {
  if (!clip.multicamGroupId) return [clip]
  const boundary = edge === 'left' ? clip.startFrame : clipEnd(clip)
  return multicamClipsOf(timeline, clip.multicamGroupId).filter((item) =>
    edge === 'left' ? item.startFrame === boundary : clipEnd(item) === boundary
  )
}

/** `rippleTrimTargets(clipId:edge:propagateToLinked:)` - lead, cohort, linked BFS. */
function rippleTrimTargets(
  timeline: Timeline,
  clipId: string,
  edge: TrimEdge,
  propagateToLinked: boolean
): Clip[] {
  const ids = new Set<string>([clipId])
  let frontier = new Set<string>([clipId])
  while (frontier.size) {
    const added = new Set<string>()
    for (const id of frontier) {
      const hit = ops.findClip(timeline, id)
      if (!hit) continue
      for (const member of multicamCohort(timeline, hit.clip, edge)) {
        if (!ids.has(member.id)) {
          ids.add(member.id)
          added.add(member.id)
        }
      }
      if (propagateToLinked) {
        for (const partner of partnerIds(timeline, id)) {
          if (!ids.has(partner)) {
            ids.add(partner)
            added.add(partner)
          }
        }
      }
    }
    frontier = added
  }
  return timeline.tracks.flatMap((track) => track.clips).filter((clip) => ids.has(clip.id))
}

/** `rippleTrimRefusal(leadLoc:edge:targetIds:)` - multicam groups may not split. */
function rippleTrimRefusal(
  timeline: Timeline,
  lead: { track: Track; clip: Clip },
  edge: TrimEdge,
  targetIds: Set<string>
): string | undefined {
  const shifting = new Set<string>()
  for (const track of timeline.tracks) if (track.syncLocked) shifting.add(track.id)
  shifting.add(lead.track.id)
  for (const id of targetIds) {
    const hit = ops.findClip(timeline, id)
    if (hit) shifting.add(hit.track.id)
  }
  const shiftPoint = edge === 'left' ? lead.clip.startFrame : clipEnd(lead.clip)
  return multicamManualRippleViolation(timeline, shifting, shiftPoint)
}

/** `syncLockedLeftRoom(track:insertFrame:)` - tightest leftward room before an edge. */
function syncLockedLeftRoom(
  track: Track,
  insertFrame: number
): { room: number; obstacle: number } | undefined {
  const after = track.clips.filter((clip) => clip.startFrame >= insertFrame)
  if (!after.length) return undefined
  const first = Math.min(...after.map((clip) => clip.startFrame))
  const before = track.clips.filter((clip) => clip.startFrame < insertFrame)
  const prevEnd = before.length ? Math.max(...before.map(clipEnd)) : 0
  return { room: Math.max(0, first - prevEnd), obstacle: prevEnd }
}

interface RippleTrimPlan extends RippleTrimOutcome {
  resizes: Resize[]
  shifts: Shift[]
}

/** `planRippleTrim(clipId:edge:deltaFrames:propagateToLinked:)` - no mutation. */
function planRippleTrim(
  timeline: Timeline,
  clipId: string,
  edge: TrimEdge,
  deltaFrames: number,
  propagateToLinked: boolean
): RippleTrimPlan | null {
  const lead = ops.findClip(timeline, clipId)
  if (!lead) throw new ToolError(`ripple trim: no clip '${clipId}' on this timeline`)
  if (deltaFrames === 0) return null
  const leadEnd = clipEnd(lead.clip)
  const targetClips = rippleTrimTargets(timeline, clipId, edge, propagateToLinked)
  const targetIds = new Set(targetClips.map((clip) => clip.id))

  const refusal = rippleTrimRefusal(timeline, lead, edge, targetIds)
  if (refusal) throw new ToolError(refusal)

  // Each target's own source headroom caps how far it can ripple; bind to the smallest.
  let sourceDelta = rippleDurationDelta(targetClips[0], edge, deltaFrames)
  for (const clip of targetClips.slice(1)) {
    const next = rippleDurationDelta(clip, edge, deltaFrames)
    if (Math.abs(next) < Math.abs(sourceDelta)) sourceDelta = next
  }

  // Shrinking shifts sync-locked followers left; clamp to the tightest available room.
  let durationDelta = sourceDelta
  let blockedAtFrame: number | undefined
  if (durationDelta < 0) {
    const shrinkRoom = Math.min(
      ...targetClips.map((clip) => (clip.durationFrames > 1 ? clip.durationFrames - 1 : 0))
    )
    durationDelta = Math.max(durationDelta, -shrinkRoom)
    const limits: { room: number; obstacle: number }[] = []
    for (const track of timeline.tracks) {
      if (!track.syncLocked) continue
      if (track.clips.some((clip) => targetIds.has(clip.id))) continue
      const limit = syncLockedLeftRoom(track, leadEnd)
      if (limit) limits.push(limit)
    }
    let tightest = limits[0]
    for (const limit of limits) if (limit.room < tightest.room) tightest = limit
    if (tightest && durationDelta < -tightest.room) {
      durationDelta = -tightest.room
      blockedAtFrame = tightest.obstacle
    }
  }
  if (durationDelta === 0 && blockedAtFrame === undefined) return null

  // A right-edge duration change maps to the same source-frame edge drag; left flips sign.
  const resizes = targetClips.map((clip) => {
    const fields = trimValues(clip, edge, edge === 'right' ? durationDelta : -durationDelta)
    return {
      clipId: clip.id,
      trimStart: fields.trimStart,
      trimEnd: fields.trimEnd,
      duration: clip.durationFrames + durationDelta
    }
  })

  // `RippleEngine.computeRipplePush` - everyone starting at or after the target's old
  // end moves by the same delta. Sync-locked tracks with no target on them use the lead.
  const shifts: Shift[] = []
  for (const track of timeline.tracks) {
    const targetClip = track.clips.find((clip) => targetIds.has(clip.id))
    if (!targetClip && !track.syncLocked) continue
    const insertFrame = targetClip ? clipEnd(targetClip) : leadEnd
    for (const clip of track.clips) {
      if (targetIds.has(clip.id)) continue
      if (clip.startFrame >= insertFrame) {
        shifts.push({ clipId: clip.id, newStartFrame: clip.startFrame + durationDelta })
      }
    }
  }

  return {
    durationDelta,
    blockedAtFrame,
    resizedClipIds: resizes.map((resize) => resize.clipId),
    shiftedClips: shifts.length,
    resizes,
    shifts
  }
}

/**
 * `rippleTrimClip(clipId:edge:deltaFrames:propagateToLinked:)` - apply a planned
 * ripple trim as ONE undo step. Markers mirror the clip ripple: growth opens the gap
 * at the lead's old end, shrink closes it.
 */
export function rippleTrimClip(request: RippleTrimRequest): RippleTrimOutcome {
  const timeline = store.activeTimeline()
  const clipId = String(request?.clipId ?? '')
  const edge = request?.edge === 'left' ? 'left' : request?.edge === 'right' ? 'right' : null
  if (!edge) throw new ToolError("ripple trim: edge must be 'left' or 'right'")
  const deltaFrames = Math.round(Number(request?.deltaFrames))
  if (!Number.isFinite(deltaFrames)) throw new ToolError('ripple trim: deltaFrames must be a number')
  if (deltaFrames === 0) {
    return { durationDelta: 0, resizedClipIds: [], shiftedClips: 0 }
  }
  const propagateToLinked = request?.propagateToLinked !== false
  const plan = planRippleTrim(timeline, clipId, edge, deltaFrames, propagateToLinked)
  if (!plan) return { durationDelta: 0, resizedClipIds: [], shiftedClips: 0 }
  const leadEnd = clipEnd(ops.findClip(timeline, clipId)!.clip)

  store.perform('Ripple Trim', () => {
    const touched = new Set<string>()
    for (const resize of plan.resizes) {
      const hit = ops.findClip(timeline, resize.clipId)
      if (!hit) continue
      hit.clip.trimStartFrame = resize.trimStart
      hit.clip.trimEndFrame = resize.trimEnd
      // `setDuration` rescales caption word timings and clamps keyframes/fades,
      // exactly like the model's `setDuration`.
      setDuration(hit.clip, resize.duration)
      touched.add(hit.track.id)
    }
    for (const shift of plan.shifts) {
      const hit = ops.findClip(timeline, shift.clipId)
      if (!hit) continue
      hit.clip.startFrame = Math.max(0, shift.newStartFrame)
      touched.add(hit.track.id)
    }
    if (plan.durationDelta > 0) {
      rippleMarkersOpen(timeline, leadEnd, plan.durationDelta)
    } else if (plan.durationDelta < 0) {
      rippleMarkersClose(timeline, [{ start: leadEnd + plan.durationDelta, end: leadEnd }])
    }
    for (const track of timeline.tracks) if (touched.has(track.id)) sortClips(track)
  })

  return {
    durationDelta: plan.durationDelta,
    blockedAtFrame: plan.blockedAtFrame,
    resizedClipIds: plan.resizedClipIds,
    shiftedClips: plan.shiftedClips
  }
}
