/**
 * Per-timeline view state — the port of `TimelineViewState` handling in
 * `EditorViewModel+Timelines.swift` (`stashActiveViewState` / `restoreActiveViewState`).
 *
 * The renderer keeps one *live* playhead/zoom/scroll for the active timeline and a stash
 * for every other timeline it has visited. Main owns the persisted copy in
 * `ProjectFile.viewStates`; the two stay in step through the UI-only `timeline:viewState`
 * channel (never an undo entry).
 */
import type { TimelineViewState } from '@shared/model'

/** `Defaults.pixelsPerFrame` — the scale a timeline with no saved state opens at. */
export const DEFAULT_VIEW_ZOOM = 4

export interface LiveViewState {
  playheadFrame: number
  zoom: number
  scrollX: number
}

const finite = (n: unknown, fallback: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? n : fallback

/** What a switch away from a timeline leaves behind (`stashActiveViewState`). */
export function stashViewState(playheadFrame: number, zoom: number, scrollX: number): LiveViewState {
  return {
    playheadFrame: Math.max(0, Math.round(finite(playheadFrame, 0))),
    zoom: Math.min(40, Math.max(0.05, finite(zoom, DEFAULT_VIEW_ZOOM))),
    scrollX: Math.max(0, finite(scrollX, 0))
  }
}

/**
 * `restoreActiveViewState()` — the saved playhead is clamped to the timeline's last
 * frame, the scale to `Zoom.min...Zoom.max`, and the scroll offset never goes negative.
 * A timeline with no saved state opens at frame 0, `Defaults.pixelsPerFrame`.
 */
export function restoreViewState(
  stored: TimelineViewState | undefined,
  totalFrames: number
): LiveViewState {
  const maxFrame = Math.max(0, Math.round(finite(totalFrames, 0)))
  const frame = Math.round(finite(stored?.playheadFrame, 0))
  return {
    playheadFrame: Math.min(Math.max(0, frame), maxFrame),
    zoom: Math.min(40, Math.max(0.05, finite(stored?.zoom, DEFAULT_VIEW_ZOOM))),
    scrollX: Math.max(0, finite(stored?.scrollX, 0))
  }
}
