/**
 * Renderer half of the clip clipboard — `EditorViewModel.copySelectedClipsToClipboard()`.
 *
 * Copy freezes the selection (track/frame offsets from the anchor, exactly as Swift does)
 * and keeps it in module state, so it survives like the original's view-model clipboard.
 * Paste ships these rows to main, which clones them in one undoable transaction.
 */
import { type Clip, type Timeline } from '@shared/model'
import type { ClipboardClip } from '@shared/api'
import { useStore } from './store'

let rows: ClipboardClip[] = []
/** Track index the anchor row was copied from — where a playhead paste wants to land. */
let anchorTrack: number | null = null

/** `canPasteClips` */
export const clipboardEmpty = (): boolean => rows.length === 0

export const clipboardRows = (): ClipboardClip[] => rows

/** `ClipClipboardEntry.sourceTrackId` — the paste destination when that track still fits. */
export const clipboardAnchorTrack = (): number | null => anchorTrack

/**
 * `copiedClipSettings(for:)` — the clipboard must hold exactly one clip *of that media
 * type* (a linked A/V copy still yields a video settings source), and it must still be
 * live on the timeline: this build reads it through `copy_clip_settings`, where Swift
 * worked from a frozen snapshot.
 */
export function settingsSource(timeline: Timeline, mediaType: Clip['mediaType']): Clip | null {
  const sources = rows.filter((r) => r.clip.mediaType === mediaType)
  if (sources.length !== 1) return null
  const sourceId = sources[0].clip.id
  for (const track of timeline.tracks) {
    const live = track.clips.find((c) => c.id === sourceId)
    if (live) return live
  }
  return null
}

/** `copySelectedClipsToClipboard()` — sort by track, then frame, then id. */
export function copySelection(timeline: Timeline, selection: string[]): number {
  const wanted = new Set(selection)
  const captures: { clip: Clip; trackIndex: number }[] = []
  timeline.tracks.forEach((track, trackIndex) => {
    for (const clip of track.clips) if (wanted.has(clip.id)) captures.push({ clip, trackIndex })
  })
  if (!captures.length) return 0
  captures.sort((a, b) =>
    a.trackIndex !== b.trackIndex
      ? a.trackIndex - b.trackIndex
      : a.clip.startFrame !== b.clip.startFrame
        ? a.clip.startFrame - b.clip.startFrame
        : a.clip.id.localeCompare(b.clip.id)
  )
  const minTrack = captures[0].trackIndex
  const minStart = Math.min(...captures.map((c) => c.clip.startFrame))
  rows = captures.map((c) => ({
    clip: structuredClone(c.clip),
    trackOffset: c.trackIndex - minTrack,
    frameOffset: c.clip.startFrame - minStart
  }))
  anchorTrack = minTrack
  useStore.getState().bumpClipboard() // the menu's Paste enablement follows this
  return rows.length
}
