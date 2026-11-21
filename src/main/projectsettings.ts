/**
 * Project settings placement check — the port of `EditorViewModel+ProjectSettings.swift`
 * (`checkProjectSettings` + `addClipsWithSettingsCheck`).
 *
 * Every *user* placement flow (the media tile's "+" button, a tile dropped on a lane, a
 * file dropped from Explorer) asks this gate first: the first clip ever silently adopts
 * its source settings, and a later video placed onto an empty, configured timeline comes
 * back as `mismatch` so the renderer can raise the Clip Settings Mismatch sheet before
 * the deferred `add_clips` runs. The agent's `add_clips` path never comes through here —
 * the original only gates the UI flows.
 */
import { store } from './store'
import { setProjectSettings } from './mcp/impl/timeline'
import type { ProjectSettingsPlacementCheck } from '@shared/model'

/**
 * applyTimelineSettings(fps:width:height:) — fps is project-wide and resolution rides the
 * same engine as the `set_project_settings` tool (frame rescale + transform re-fit + the
 * "Change Project Settings" undo entry). When the values already match the current
 * settings, only the configured flag flips, which `store.perform` leaves out of the undo
 * history (a no-op transaction), exactly like the original's snapshot guard.
 */
function adoptProjectSettings(fps: number, width: number, height: number): void {
  const active = store.activeTimeline()
  // fps is applied per-timeline by the shared engine, so a sibling timeline still on an
  // old rate counts as a change even when the current one already matches.
  const wantsFPS = fps > 0 && store.doc.timelines.some((t) => t.fps !== fps)
  const wantsRes =
    (width > 0 && width !== active.width) || (height > 0 && height !== active.height)
  if (wantsFPS || wantsRes) {
    const args: Record<string, unknown> = {}
    if (wantsFPS) args.fps = fps
    if (wantsRes) {
      args.width = width
      args.height = height
    }
    try {
      setProjectSettings(args)
    } catch {
      // Even-pixel rounding left nothing to change — the settings already match.
    }
  }
  if (store.doc.timelines.some((t) => !t.settingsConfigured)) {
    // The original's snapshot leaves `settingsConfigured` out, so a flag-only flip never
    // registers undo — `mutate(undoable: false)` keeps that shape while still marking the
    // project dirty and notifying the renderer.
    store.mutate(
      () => {
        for (const t of store.doc.timelines) t.settingsConfigured = true
      },
      { undoable: false }
    )
  }
}

/**
 * checkProjectSettings(for:adoptFPS:) — returns `.proceed` (possibly after the silent
 * first-clip auto-detect) or `.mismatch(clipFPS:clipWidth:clipHeight:)`. The mismatch
 * values never fall back to zero: unknown dimensions come from the current timeline, and
 * the fps is only the clip's when every timeline is empty (otherwise there would be
 * nothing to rescale onto).
 */
export const placementCheck = (mediaRefs: string[]): ProjectSettingsPlacementCheck => {
  const timeline = store.activeTimeline()
  const firstVideo = mediaRefs
    .map((ref) => store.manifest.entries.find((e) => e.id === ref))
    .find((e) => e !== undefined && e.type === 'video')
  if (!firstVideo) return { action: 'proceed' }

  const timelineIsEmpty = timeline.tracks.every((t) => t.clips.length === 0)
  const canAdoptFPS = store.doc.timelines.every((t) =>
    t.tracks.every((tr) => tr.clips.length === 0)
  )
  const sourceFPS =
    firstVideo.sourceFPS !== undefined && firstVideo.sourceFPS > 0
      ? Math.round(firstVideo.sourceFPS)
      : undefined

  if (!timeline.settingsConfigured) {
    // First clip ever — auto-detect settings silently (`!timeline.settingsConfigured`).
    const fps = canAdoptFPS && sourceFPS !== undefined ? sourceFPS : timeline.fps
    const width = firstVideo.sourceWidth ?? timeline.width
    const height = firstVideo.sourceHeight ?? timeline.height
    adoptProjectSettings(fps, width, height)
    return { action: 'proceed' }
  }

  if (!timelineIsEmpty) return { action: 'proceed' }

  // Timeline is empty but settings were previously configured — check for mismatch.
  const clipWidth = firstVideo.sourceWidth
  const clipHeight = firstVideo.sourceHeight
  const fpsMismatch = canAdoptFPS && sourceFPS !== undefined && sourceFPS !== timeline.fps
  const resMismatch =
    (clipWidth !== undefined && clipWidth !== timeline.width) ||
    (clipHeight !== undefined && clipHeight !== timeline.height)
  if (!fpsMismatch && !resMismatch) return { action: 'proceed' }

  return {
    action: 'mismatch',
    clipFPS: canAdoptFPS && sourceFPS !== undefined ? sourceFPS : timeline.fps,
    clipWidth: clipWidth ?? timeline.width,
    clipHeight: clipHeight ?? timeline.height
  }
}
