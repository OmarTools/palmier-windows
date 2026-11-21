/**
 * Timeline edit operations — port of OverwriteEngine / RippleEngine semantics.
 * All pure functions over the document model; the store wraps them in undo transactions.
 */
import {
  Clip, ClipType, Interpolation, Timeline, Track, clipEnd, makeClip, newId, ProjectFile, ID_PREFIXES
} from '@shared/model'

export interface FrameRange { start: number; end: number }

export const trackEnd = (t: Track): number => t.clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0)
export const timelineEnd = (tl: Timeline): number => tl.tracks.reduce((m, t) => Math.max(m, trackEnd(t)), 0)

export function sortClips(track: Track): void {
  track.clips.sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id))
}

export function findClip(tl: Timeline, clipId: string): { track: Track; clip: Clip } | undefined {
  for (const track of tl.tracks) {
    const clip = track.clips.find((c) => c.id === clipId)
    if (clip) return { track, clip }
  }
  return undefined
}

export function findTrackByIndex(tl: Timeline, index: number): Track | undefined {
  return tl.tracks[index]
}

export function trackIndexOf(tl: Timeline, track: Track): number {
  return tl.tracks.indexOf(track)
}

// ---------------------------------------------------------------------------
// Overwrite: clear [start, end) on a track, trimming/splitting/removing clips
// ---------------------------------------------------------------------------

export function clearRegion(track: Track, start: number, end: number): void {
  if (end <= start) return
  const next: Clip[] = []
  for (const clip of track.clips) {
    const cStart = clip.startFrame
    const cEnd = clipEnd(clip)
    if (cEnd <= start || cStart >= end) {
      next.push(clip)
      continue
    }
    const coveredLeft = cStart >= start
    const coveredRight = cEnd <= end
    if (coveredLeft && coveredRight) continue // fully removed
    if (!coveredLeft && !coveredRight) {
      // split into two
      const cutAt = start - cStart
      const left = { ...clip, durationFrames: cutAt }
      const right: Clip = {
        ...clip,
        id: newId(ID_PREFIXES.clip),
        startFrame: end,
        durationFrames: cEnd - end,
        trimStartFrame: clip.trimStartFrame + Math.round(cutAt * clip.speed),
        fadeInFrames: 0
      }
      next.push(left, right)
      continue
    }
    if (coveredLeft) {
      // trimmed from the start — the clip begins inside the region and ends after it
      const cutAt = end - cStart
      next.push({
        ...clip,
        startFrame: end,
        durationFrames: cEnd - end,
        trimStartFrame: clip.trimStartFrame + Math.round(cutAt * clip.speed),
        fadeInFrames: 0
      })
      continue
    }
    // trimmed from the end — the clip starts before the region and finishes inside it,
    // so everything from `start` on is cleared (`end` is past the clip entirely and
    // must not be used: it would subtract a negative cut and *lengthen* the clip).
    const cutAt = cEnd - start
    next.push({
      ...clip,
      durationFrames: clip.durationFrames - cutAt,
      trimEndFrame: clip.trimEndFrame + Math.round(cutAt * clip.speed),
      fadeOutFrames: 0
    })
  }
  track.clips = next
  sortClips(track)
}

/** Place a clip onto a track using overwrite semantics. */
export function placeClip(track: Track, clip: Clip): void {
  clearRegion(track, clip.startFrame, clipEnd(clip))
  track.clips.push(clip)
  sortClips(track)
}

// ---------------------------------------------------------------------------
// Ripple
// ---------------------------------------------------------------------------

export interface RippleShift { trackIndex: number; clipId: string; newStartFrame: number }

/** Shift every clip starting at or after `atFrame` on the given tracks by `delta`. */
export function shiftTracks(
  timeline: Timeline,
  trackIndexes: number[],
  atFrame: number,
  delta: number,
  filter?: (clip: Clip) => boolean
): void {
  if (delta === 0) return
  for (const idx of trackIndexes) {
    const track = timeline.tracks[idx]
    if (!track) continue
    for (const clip of track.clips) {
      if (clip.startFrame < atFrame) continue
      if (filter && !filter(clip)) continue
      clip.startFrame = Math.max(0, clip.startFrame + delta)
    }
    sortClips(track)
  }
}

/** Tracks whose content participates in sync-locked ripple: the anchor plus every syncLocked track. */
export function syncLockedTrackIndexes(timeline: Timeline, anchorIndex: number, includeHidden = true): number[] {
  const out: number[] = []
  timeline.tracks.forEach((t, i) => {
    if (i === anchorIndex || t.syncLocked) out.push(i)
  })
  if (!includeHidden) return out.filter((i) => i === anchorIndex || !timeline.tracks[i].hidden)
  return out
}

/** Close [start,end) gaps left on a track by removing clips entirely inside it, shifting the rest left. */
export function closeGap(track: Track, start: number, length: number): void {
  if (length <= 0) return
  for (const clip of track.clips) {
    if (clip.startFrame >= start + length) clip.startFrame -= length
  }
  sortClips(track)
}

// ---------------------------------------------------------------------------
// Split
// ---------------------------------------------------------------------------

export function splitClip(clip: Clip, atFrame: number): [Clip, Clip] | undefined {
  const rel = atFrame - clip.startFrame
  if (rel <= 0 || rel >= clip.durationFrames) return undefined
  const left: Clip = { ...clip, durationFrames: rel }
  const right: Clip = {
    ...clip,
    id: newId(ID_PREFIXES.clip),
    startFrame: atFrame,
    durationFrames: clip.durationFrames - rel,
    trimStartFrame: clip.trimStartFrame + Math.round(rel * clip.speed),
    fadeInFrames: 0
  }
  if (clip.fadeInFrames > rel) left.fadeInFrames = rel
  if (clip.fadeOutFrames > clip.durationFrames - rel) right.fadeOutFrames = clip.durationFrames - rel
  // split keyframe tracks at the cut
  for (const key of ['opacityTrack', 'positionTrack', 'scaleTrack', 'rotationTrack', 'cropTrack', 'volumeTrack'] as const) {
    const track = clip[key] as { keyframes: { frame: number; value: any; interpolationOut: Interpolation }[] } | undefined
    if (!track || !track.keyframes.length) continue
    const l: typeof track = { keyframes: [] }
    const r: typeof track = { keyframes: [] }
    for (const kf of track.keyframes) {
      if (kf.frame < rel) l.keyframes.push({ ...kf })
      if (kf.frame >= rel) r.keyframes.push({ ...kf, frame: kf.frame - rel })
    }
    ;(left as any)[key] = l.keyframes.length ? l : undefined
    ;(right as any)[key] = r.keyframes.length ? r : undefined
  }
  if (left.fadeInFrames + left.fadeOutFrames > left.durationFrames) left.fadeOutFrames = Math.max(0, left.durationFrames - left.fadeInFrames)
  if (right.fadeInFrames + right.fadeOutFrames > right.durationFrames) right.fadeOutFrames = Math.max(0, right.durationFrames - right.fadeInFrames)
  return [left, right]
}

// ---------------------------------------------------------------------------
// Link groups
// ---------------------------------------------------------------------------

export function linkGroupClips(pc: ProjectFile, groupId: string): { timeline: Timeline; track: Track; clip: Clip }[] {
  const out: { timeline: Timeline; track: Track; clip: Clip }[] = []
  for (const tl of pc.timelines) {
    for (const track of tl.tracks) {
      for (const clip of track.clips) {
        if (clip.linkGroupId === groupId) out.push({ timeline: tl, track, clip })
      }
    }
  }
  return out
}

export function ensureLinkGroup(pc: ProjectFile): string {
  return newId(ID_PREFIXES.group)
}

// ---------------------------------------------------------------------------
// Track creation helpers
// ---------------------------------------------------------------------------

export function firstFreeIndex(trackType: ClipType, timeline: Timeline): number {
  // Auto-create position: below existing audio for audio; BEHIND existing visuals
  // (lowest z — right after the last video track) for video. The original macOS
  // agent dropped new video tracks at index 0, i.e. ON TOP of every existing
  // layer — a clip that silently covers the whole edit is a footgun, so this port
  // deliberately defaults to the back and echoes the landing index in
  // `createdTracks`. Callers that want a top layer pass an explicit `trackIndex`.
  if (trackType === 'audio') {
    const lastAudio = timeline.tracks.reduce((m, t, i) => (t.type === 'audio' ? i : m), -1)
    return lastAudio + 1
  }
  const lastVideo = timeline.tracks.reduce((m, t, i) => (t.type === 'video' ? i : m), -1)
  if (lastVideo !== -1) return lastVideo + 1
  const firstNonVideo = timeline.tracks.findIndex((t) => t.type !== 'audio' && t.type !== 'video')
  return firstNonVideo === -1 ? 0 : firstNonVideo
}

export function createTrackAt(timeline: Timeline, index: number, type: ClipType): Track {
  // Name it *before* splicing so the label generator doesn't count this track itself;
  // without an explicit name a new track falls back to a position-based label and can
  // end up displayed as "V1" right next to a real V1.
  const name = autoTrackLabel(timeline, type)
  const track: Track = {
    id: newId(ID_PREFIXES.track), type, name, muted: false, hidden: false,
    syncLocked: true, clips: [], displayHeight: 44
  }
  timeline.tracks.splice(Math.max(0, Math.min(index, timeline.tracks.length)), 0, track)
  return track
}

export function autoTrackLabel(timeline: Timeline, type: ClipType): string {
  const used = new Set(timeline.tracks.map((t) => t.name).filter((n): n is string => !!n))
  const prefix = type === 'audio' ? 'A' : 'V'
  let n = timeline.tracks.filter((t) => t.type === type).length + 1
  while (used.has(`${prefix}${n}`)) n++
  return `${prefix}${n}`
}

// ---------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------

export interface LayoutSlotRect { x: number; y: number; w: number; h: number; slot: string }

export const LAYOUT_TEMPLATES: Record<string, LayoutSlotRect[]> = {
  full: [{ slot: 'main', x: 0, y: 0, w: 1, h: 1 }],
  side_by_side: [
    { slot: 'left', x: 0, y: 0, w: 0.5, h: 1 },
    { slot: 'right', x: 0.5, y: 0, w: 0.5, h: 1 }
  ],
  top_bottom: [
    { slot: 'top', x: 0, y: 0, w: 1, h: 0.5 },
    { slot: 'bottom', x: 0, y: 0.5, w: 1, h: 0.5 }
  ],
  pip_bottom_right: [{ slot: 'main', x: 0, y: 0, w: 1, h: 1 }, { slot: 'inset', x: 0.68, y: 0.64, w: 0.3, h: 0.3 }],
  pip_bottom_left: [{ slot: 'main', x: 0, y: 0, w: 1, h: 1 }, { slot: 'inset', x: 0.02, y: 0.64, w: 0.3, h: 0.3 }],
  pip_top_right: [{ slot: 'main', x: 0, y: 0, w: 1, h: 1 }, { slot: 'inset', x: 0.68, y: 0.02, w: 0.3, h: 0.3 }],
  pip_top_left: [{ slot: 'main', x: 0, y: 0, w: 1, h: 1 }, { slot: 'inset', x: 0.02, y: 0.02, w: 0.3, h: 0.3 }],
  grid_2x2: gridSlots(2),
  grid_3x3: gridSlots(3),
  grid_4x4: gridSlots(4),
  main_sidebar: [
    { slot: 'main', x: 0, y: 0, w: 0.75, h: 1 },
    { slot: 'sidebar', x: 0.75, y: 0, w: 0.25, h: 1 }
  ],
  three_up: [
    { slot: 'left', x: 0, y: 0, w: 1 / 3, h: 1 },
    { slot: 'middle', x: 1 / 3, y: 0, w: 1 / 3, h: 1 },
    { slot: 'right', x: 2 / 3, y: 0, w: 1 / 3, h: 1 }
  ],
  three_stack: [
    { slot: 'top', x: 0, y: 0, w: 1, h: 1 / 3 },
    { slot: 'middle', x: 0, y: 1 / 3, w: 1, h: 1 / 3 },
    { slot: 'bottom', x: 0, y: 2 / 3, w: 1, h: 1 / 3 }
  ]
}

function gridSlots(n: number): LayoutSlotRect[] {
  const out: LayoutSlotRect[] = []
  for (let r = 1; r <= n; r++) {
    for (let c = 1; c <= n; c++) {
      out.push({ slot: `r${r}c${c}`, x: (c - 1) / n, y: (r - 1) / n, w: 1 / n, h: 1 / n })
    }
  }
  return out
}

/** Cover-crop a source aspect into a rect (never stretches). */
export function fitRect(
  slot: LayoutSlotRect,
  srcAspect: number,
  mode: 'fill' | 'fit',
  anchorX = 0.5,
  anchorY = 0.5
): { transform: { centerX: number; centerY: number; width: number; height: number }, crop: { left: number; top: number; right: number; bottom: number } } {
  const slotAspect = slot.w / slot.h
  if (mode === 'fit') {
    // letterbox inside the slot
    let w = slot.w, h = slot.h
    if (srcAspect > slotAspect) w = slot.h * srcAspect, h = slot.h
    else h = slot.w / srcAspect, w = slot.w
    // letterbox = centered in slot with no crop
    const cw = slot.w / w, ch = slot.h / h
    return {
      transform: { centerX: slot.x + slot.w / 2, centerY: slot.y + slot.h / 2, width: w, height: h },
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
      ...({ letterbox: { w: cw, h: ch } } as any)
    } as any
  }
  // fill: source covers the slot; scale up and crop the overflow
  let w = slot.w, h = slot.h, cropX = 0, cropY = 0
  if (srcAspect > slotAspect) {
    // source wider — crop horizontally
    w = slot.h * srcAspect
    const overflow = (w - slot.w) / w
    cropX = overflow
  } else {
    h = slot.w / srcAspect
    const overflow = (h - slot.h) / h
    cropY = overflow
  }
  const left = cropX * anchorX
  const right = cropX * (1 - anchorX)
  const top = cropY * anchorY
  const bottom = cropY * (1 - anchorY)
  return {
    transform: { centerX: slot.x + slot.w / 2, centerY: slot.y + slot.h / 2, width: w, height: h },
    crop: { left, right, top, bottom }
  }
}

// ---------------------------------------------------------------------------
// Time formatting
// ---------------------------------------------------------------------------

export function timecode(frame: number, fps: number): string {
  if (fps <= 0) return '00:00:00:00'
  const neg = frame < 0
  const abs = Math.abs(frame)
  const totalSeconds = Math.floor(abs / fps)
  const ff = abs % fps
  const ss = totalSeconds % 60
  const mm = Math.floor(totalSeconds / 60) % 60
  const hh = Math.floor(totalSeconds / 3600)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${neg ? '-' : ''}${p(hh)}:${p(mm)}:${p(ss)}:${p(ff)}`
}

export function secondsToFrame(seconds: number, fps: number): number {
  return Math.trunc(seconds * fps)
}

export function frameToSeconds(frame: number, fps: number): number {
  return frame / fps
}
