/**
 * Actions — one home for every command the application menu, the toolbar and the
 * keyboard all share: `MainMenu.swift`'s `EditorActions`, the toolbar buttons, and the
 * keys `EditorWindowController.handleKeyDown` binds.
 *
 * Document edits leave through `run()` — the same MCP tool entry point the agent uses —
 * so a menu edit and an agent edit are the identical undo step. Commands that only move
 * UI state (open a sheet, switch a tool) live here too, so the menu can never disagree
 * with the button that does the same job.
 *
 * Scope note: the original gates several of these on `focusedPanel` / media-panel
 * selection. The focus model itself *is* modelled now (a pointer press names the panel,
 * `` ` `` maximizes it — see README), but the media panel's own selection still is not;
 * there the renderer's text-field guard plays that role: keys and menu items do nothing
 * while an input has focus, exactly like `EditorWindowController`'s `isTextInputFocused`.
 */
import { clipEnd, type Clip, type Timeline } from '@shared/model'
import type { MenuActionId } from '@shared/api'
import { useStore, type ToolMode } from './store'
import { scrubStepGrain } from './scrubAudio'
import { t } from './i18n'
import { clipboardAnchorTrack, clipboardEmpty, clipboardRows, copySelection } from './clipClipboard'
import { expandToLinkGroup, locate } from './TimelineMenu'
import { importMediaDialog } from './mediaimport'

/** Everything callable from a menu item, a toolbar button or a key. */
export type ActionId =
  | MenuActionId
  | 'toolPointer' | 'toolRazor' | 'toolTrim'
  | 'zoomIn' | 'zoomOut'
  | 'addMarker' | 'addText'
  | 'toggleAgent'
  | 'stepBack' | 'stepForward' | 'skipBack' | 'skipForward'
  | 'cycleTimelineBack' | 'cycleTimeline' | 'toggleTimelineTabs'
  | 'escape'

const state = (): ReturnType<typeof useStore.getState> => useStore.getState()

export function activeTimeline(): Timeline | null {
  const s = state()
  const doc = s.snapshot?.doc
  if (!doc) return null
  return doc.timelines.find((t) => t.id === s.activeTimelineId) ?? doc.timelines[0] ?? null
}

/** Playhead reach — `EditorViewModel.seekToFrame` clamps to the timeline's end. */
function timelineEnd(tl: Timeline): number {
  let end = 0
  for (const track of tl.tracks) for (const clip of track.clips) end = Math.max(end, clipEnd(clip))
  return end
}

// ---------------------------------------------------------------------------
// playhead-relative edits (EditorViewModel+ClipMutations.swift)
// ---------------------------------------------------------------------------

/**
 * `splitAtPlayhead()` — every selected clip the playhead sits inside.
 * Returns whether anything was split, so a caller can announce it.
 */
export function splitAtPlayhead(): boolean {
  const s = state()
  const tl = activeTimeline()
  if (!tl) return false
  const atFrame = Math.round(s.playhead)
  const splits = s.selection
    .map((id) => {
      const hit = locate(tl, id)
      if (!hit) return null
      return atFrame > hit.clip.startFrame && atFrame < clipEnd(hit.clip) ? { clipId: id, atFrame } : null
    })
    .filter((x): x is { clipId: string; atFrame: number } => x !== null)
  if (!splits.length) return false
  void s.run('split_clips', { splits })
  return true
}

/**
 * `trimStartToPlayhead()` / `trimEndToPlayhead()` — pull an edge to the playhead,
 * carrying the source trim with it (`trimClips` in Swift; here one `move_clips` for the
 * start edges plus one `set_clip_properties` per clip, since that tool applies one value
 * set to every clip it is given).
 */
async function trimToPlayhead(edge: 'start' | 'end'): Promise<void> {
  const s = state()
  const tl = activeTimeline()
  if (!tl) return
  const frame = Math.round(s.playhead)
  const moves: Record<string, unknown>[] = []
  const edits: Record<string, unknown>[] = []
  for (const id of s.selection) {
    const hit = locate(tl, id)
    if (!hit) continue
    const clip = hit.clip
    // Same guard Swift uses: strictly inside the clip.
    if (!(frame > clip.startFrame && frame < clipEnd(clip))) continue
    const speed = clip.speed || 1
    if (edge === 'start') {
      const delta = frame - clip.startFrame
      moves.push({ clipId: id, toFrame: frame })
      edits.push({
        clipIds: [id],
        durationFrames: Math.max(1, clip.durationFrames - delta),
        trimStartFrame: clip.trimStartFrame + Math.round(delta * speed)
      })
    } else {
      const delta = clipEnd(clip) - frame
      edits.push({
        clipIds: [id],
        durationFrames: Math.max(1, clip.durationFrames - delta),
        trimEndFrame: clip.trimEndFrame + Math.round(delta * speed)
      })
    }
  }
  if (!moves.length && !edits.length) return
  if (moves.length) await s.run('move_clips', { moves })
  for (const edit of edits) await s.run('set_clip_properties', edit)
}

// ---------------------------------------------------------------------------
// selection
// ---------------------------------------------------------------------------

/** `selectAllClips` — every clip on the active timeline (see README for the ⌘A note). */
function selectAll(): void {
  const tl = activeTimeline()
  if (!tl) return
  const ids: string[] = []
  for (const track of tl.tracks) for (const clip of track.clips) ids.push(clip.id)
  state().select(ids)
}

/**
 * `selectForwardFromCurrentSelection(scope:)` — the anchor is the *earliest* selected
 * clip (track index breaks ties); everything at or after its start is selected, scoped
 * to the anchor's track unless the scope is allTracks, then expanded to link groups.
 */
function selectForward(scope: 'track' | 'allTracks'): void {
  const s = state()
  const tl = activeTimeline()
  if (!tl) return
  let anchorTrack = -1
  let anchor: Clip | null = null
  for (let trackIndex = 0; trackIndex < tl.tracks.length; trackIndex++) {
    for (const clip of tl.tracks[trackIndex].clips) {
      if (!s.selection.includes(clip.id)) continue
      if (
        !anchor ||
        clip.startFrame < anchor.startFrame ||
        (clip.startFrame === anchor.startFrame && trackIndex < anchorTrack)
      ) {
        anchor = clip
        anchorTrack = trackIndex
      }
    }
  }
  if (!anchor) return
  const ids: string[] = []
  tl.tracks.forEach((track, trackIndex) => {
    if (scope === 'track' && trackIndex !== anchorTrack) return
    for (const clip of track.clips) if (clip.startFrame >= anchor!.startFrame) ids.push(clip.id)
  })
  // `select` also clears the marker selection and its editor, as Swift does.
  s.select(expandToLinkGroup(tl, ids))
}

// ---------------------------------------------------------------------------
// delete / ripple delete
// ---------------------------------------------------------------------------

/** Marker selection outranks clips, exactly like the Delete key path. */
function deleteSelection(): void {
  const s = state()
  if (s.markerSel.length) {
    void s.deleteSelectedMarkers()
    return
  }
  if (!s.selection.length) return
  void s.run('remove_clips', { clipIds: [...s.selection] })
}

/**
 * `rippleDeleteSelectedClips()` — remove the selected clips and close their time.
 *
 * `ripple_delete_ranges` ripples one anchor track (carrying the sync-locked tracks with
 * it), so a multi-track selection needs one call per track; ranges are re-read from live
 * state between calls because the previous ripple shifted whatever is still standing.
 * A single-track selection — the common case — stays a single undo step.
 */
async function rippleDelete(): Promise<void> {
  const s = state()
  const wanted = new Set(s.selection)
  if (!wanted.size) return
  for (let pass = 0; pass < 64; pass++) {
    const tl = activeTimeline()
    if (!tl) return
    const trackIndex = tl.tracks.findIndex((track) => track.clips.some((c) => wanted.has(c.id)))
    if (trackIndex < 0) return
    const ranges = tl.tracks[trackIndex].clips
      .filter((c) => wanted.has(c.id))
      .map((c) => [c.startFrame, clipEnd(c)])
    const res = await s.run('ripple_delete_ranges', { trackIndex, ranges })
    // A refusal (sync lock, multicam) stops the pass rather than looping on it.
    if (!res) return
  }
}

// ---------------------------------------------------------------------------
// clipboard
// ---------------------------------------------------------------------------

function copy(): void {
  const s = state()
  const tl = activeTimeline()
  if (!tl || !s.selection.length) return
  const n = copySelection(tl, s.selection)
  if (n) s.notify(`Copied ${n} clip${n === 1 ? '' : 's'}`)
}

function cut(): void {
  const s = state()
  const tl = activeTimeline()
  if (!tl || !s.selection.length) return
  copySelection(tl, s.selection)
  void s.run('remove_clips', { clipIds: [...s.selection] })
}

/** `pasteClipsAtPlayhead()` — the anchor's own track when it still fits the media type. */
async function pasteAtPlayhead(): Promise<void> {
  const s = state()
  const tl = activeTimeline()
  if (!tl || clipboardEmpty()) return
  const entries = clipboardRows()
  const wantsAudio = entries[0]?.clip.mediaType === 'audio'
  const fits = (index: number): boolean => {
    const track = tl.tracks[index]
    return !!track && (wantsAudio ? track.type === 'audio' : track.type === 'video')
  }
  const anchorTrack = clipboardAnchorTrack()
  let dest = anchorTrack !== null && fits(anchorTrack) ? anchorTrack : -1
  if (dest < 0) dest = tl.tracks.findIndex((_, index) => fits(index))
  if (dest < 0) return
  const res = await window.palmier.pasteClips({
    entries,
    atTrack: dest,
    atFrame: Math.max(0, Math.round(s.playhead))
  })
  if (!res.ok) s.notify(`Paste failed: ${res.error}`, true)
}

// ---------------------------------------------------------------------------
// project lifecycle (File menu)
// ---------------------------------------------------------------------------

async function projectAction(
  id: 'newProject' | 'openProject' | 'save' | 'saveAs',
  path?: string
): Promise<void> {
  const s = state()
  const api = window.palmier
  let result: { ok: boolean; error?: string; name?: string; path?: string } | null = null
  if (id === 'newProject') result = await api.projectNew()
  else if (id === 'save') result = await api.projectSave()
  else if (id === 'saveAs') {
    const defaultPath = `${(s.snapshot?.projectName ?? 'Untitled Project').replace(/[\\/:*?"<>|]/g, '_')}.palmier`
    const chosen = await api.saveFile({
      title: t('Save Project As'),
      filters: [{ name: 'Palmier Project', extensions: ['palmier'] }],
      defaultPath
    })
    if (!chosen) return
    result = await api.projectSaveAs(chosen)
  } else {
    if (path === undefined) return
    result = await api.projectOpen(path)
  }
  if (!result) return
  if (!result.ok) {
    s.notify(result.error ?? t('Project command failed.'), true)
    return
  }
  // A different document: local view state belongs to the old one.
  s.select([])
  s.setMarkerSel([])
  s.setMarkerEditor(null)
  s.setPlayhead(0)
  // New/open swaps the editor view model, so the preview tab strip goes back to the
  // timeline alone (`closeAllPreviewTabs`) and the shared source clock rewinds.
  if (id === 'newProject' || id === 'openProject') {
    s.closeAllPreviewTabs()
    s.setSourcePlayhead(0)
  }
  if (id !== 'save') s.notify(result.name ? `${id === 'newProject' ? 'New project' : 'Opened'}: ${result.name}` : t('Done'))
}

/** `File ▸ Open…` — packages are folders, so the picker is the folder dialog. */
async function openProjectDialog(): Promise<void> {
  const s = state()
  const paths = await window.palmier.openDirectory({ title: t('Open Palmier Project') })
  if (!paths?.length) return
  await projectAction('openProject', paths[0])
}

/** `File ▸ Save` falls back to Save As while the document has no package yet. */
async function saveProject(): Promise<void> {
  const s = state()
  if (s.snapshot?.projectPath) await projectAction('save')
  else await projectAction('saveAs')
}

// ---------------------------------------------------------------------------
// transport, tools, zoom
// ---------------------------------------------------------------------------

function stepPlayhead(frames: number): void {
  const s = state()
  const tl = activeTimeline()
  const end = tl ? timelineEnd(tl) : 0
  // `VideoEngine.seek(.audibleStepForward/.audibleStepBackward)`: pause first, then
  // one grain in the travel direction — the transport steps are audible too.
  if (s.playing) s.setPlaying(false)
  const next = Math.min(end, Math.max(0, Math.round(s.playhead) + frames))
  s.setPlayhead(next)
  scrubStepGrain(next, frames)
}

function setZoomBy(factor: number): void {
  const s = state()
  s.setZoom(s.zoom * factor)
}

/**
 * `EditorViewModel.activateTimeline(_:)` — one place to switch timelines. Main owns the
 * document side (`set_active_timeline`, which also opens the tab); the renderer does what
 * `clearTimelineScopedState` and the `isPlaying` pause do: stop playback and drop the
 * timeline-scoped selection (and the marker editor) with the playhead at the head.
 *
 * `restoreActiveViewState` is *not* ported — this build keeps one global playhead/zoom for
 * the window instead of one per timeline, so a switch starts at frame 0.
 */
export async function activateTimeline(id: string): Promise<void> {
  const s = state()
  if (!id || id === s.activeTimelineId) return
  const res = await s.run('set_active_timeline', { timelineId: id })
  if (!res) return
  if (s.playing) s.setPlaying(false)
  s.setActiveTimeline(id)
}

/** `EditorActions.selectAdjacentOpenTimeline` — Tab walks the open timeline tabs. */
function cycleTimeline(back: boolean): void {
  const s = state()
  const doc = s.snapshot?.doc
  if (!doc) return
  const order = doc.openTimelineIds?.length ? doc.openTimelineIds : doc.timelines.map((t) => t.id)
  if (order.length < 2) return
  const current = order.indexOf(s.activeTimelineId ?? order[0])
  const next = order[(current + (back ? order.length - 1 : 1)) % order.length]
  void activateTimeline(next)
}

/** `EditorViewModel.toggleTimelineTabBarExpanded` — the toolbar's `film.stack` button. */
function toggleTimelineTabs(): void {
  const s = state()
  const shown = s.timelineTabsExpanded ?? (s.snapshot?.doc.timelines.length ?? 0) > 1
  s.setTimelineTabsExpanded(!shown)
}

function setTool(mode: ToolMode): void {
  state().setToolMode(mode)
}

/** `EditorActions.newMediaFolder` — a root folder for the library. */
async function newFolder(): Promise<void> {
  const s = state()
  const taken = new Set(
    (s.snapshot?.manifest.folders ?? []).filter((f) => !f.parentFolderId).map((f) => f.name)
  )
  let name = 'New Folder'
  for (let n = 2; taken.has(name); n++) name = `New Folder ${n}`
  const res = await s.run('organize_media', { createFolders: [name] })
  if (res) s.notify(`Created ${name}`)
}

/**
 * Escape — `EditorWindowController` case 53's chain: cancel the drag, drop the clip and
 * marker selections, and put the tool back to Pointer. The state above chroma in Swift —
 * media-swap — does not exist in this build; **chroma** does and takes the first slot
 * (it sits above **crop** in Swift's order, which is the next one, then **maximize**,
 * which returns early). A sampler exit here also returns, leaving crop mode — still
 * active under it — visible again, exactly as Swift's chain falls through would.
 */
function escape(): void {
  const s = state()
  if (s.chromaSampling) {
    s.setChromaSampling(null)
    return
  }
  if (s.cropEditing) {
    s.setCropEditing(false)
    return
  }
  if (s.maximizedPanel) {
    s.toggleMaximizedPanel()
    return
  }
  s.select([])
  s.setMarkerSel([])
  s.setMarkerEditor(null)
  if (s.toolMode !== 'pointer') s.setToolMode('pointer')
}

// ---------------------------------------------------------------------------
// the dispatcher
// ---------------------------------------------------------------------------

const ASYNC: Partial<Record<ActionId, (id: ActionId) => Promise<void>>> = {
  trimStart: () => trimToPlayhead('start'),
  trimEnd: () => trimToPlayhead('end'),
  cut: async () => cut(),
  paste: () => pasteAtPlayhead(),
  rippleDelete: () => rippleDelete(),
  newProject: () => projectAction('newProject'),
  openProject: () => openProjectDialog(),
  save: () => saveProject(),
  saveAs: () => projectAction('saveAs'),
  importMedia: () => importMediaDialog(),
  newFolder: () => newFolder()
}

/**
 * Run one command. Returns false when the id is unknown or the command found nothing
 * to act on, which lets the shortcut layer fall through to the next candidate.
 */
export function runAction(id: string): boolean {
  const s = state()
  const async = ASYNC[id as ActionId]
  if (async) {
    void async(id as ActionId).catch((e) => s.notify(`${id}: ${(e as Error)?.message ?? String(e)}`, true))
    return true
  }
  switch (id as ActionId) {
    // --- App / File
    case 'settings':
      s.setSettingsOpen(true)
      return true
    case 'quit':
      window.palmier.quit()
      return true
    case 'export':
      s.setExportOpen(true)
      return true

    // --- Edit
    case 'undo':
      void window.palmier.undo()
      return true
    case 'redo':
      void window.palmier.redo()
      return true
    case 'copy':
      copy()
      return true
    case 'selectAll':
      selectAll()
      return true
    case 'selectForwardTrack':
      selectForward('track')
      return true
    case 'selectForwardAll':
      selectForward('allTracks')
      return true
    case 'splitAtPlayhead':
      splitAtPlayhead()
      return true
    case 'delete':
      deleteSelection()
      return true
    case 'toggleRippleMarkers':
      s.setRippleMarkers(!s.rippleMarkers)
      return true

    // --- toolbar / tools
    case 'toolPointer':
      setTool('pointer')
      return true
    case 'toolRazor':
      setTool('razor')
      return true
    case 'toolTrim':
      setTool('trim')
      return true
    case 'zoomIn':
      setZoomBy(1.25) // `Zoom.toolbarStepFactor`
      return true
    case 'zoomOut':
      setZoomBy(1 / 1.25)
      return true
    case 'addMarker':
      void s.addMarker()
      return true
    case 'addText':
      void s.addText()
      return true
    case 'toggleAgent':
      s.setAgentOpen(!s.agentOpen)
      return true

    // --- View menu (`MainMenu.swift.viewMenu()`)
    case 'toggleMediaPanel':
      s.toggleMediaPanel()
      return true
    case 'toggleInspectorPanel':
      s.toggleInspectorPanel()
      return true
    case 'toggleAgentPanel':
      s.setAgentOpen(!s.agentOpen)
      return true
    case 'maximizePanel':
      // `EditorWindowController.toggleMaximizePanelAction` — the `` ` `` key and the menu.
      s.toggleMaximizedPanel()
      return true
    case 'layoutDefault':
      s.setLayoutPreset('default')
      return true
    case 'layoutMedia':
      s.setLayoutPreset('media')
      return true
    case 'layoutVertical':
      s.setLayoutPreset('vertical')
      return true
    // `NSWindow.toggleFullScreen` — main owns the call; the menu item goes straight
    // there, this key path uses the same IPC.
    case 'fullScreen':
      window.palmier.fullScreen()
      return true

    // --- transport / navigation
    case 'stepBack':
      stepPlayhead(-1)
      return true
    case 'stepForward':
      stepPlayhead(1)
      return true
    case 'skipBack':
      stepPlayhead(-5) // `skipBackward(frames: 5)`
      return true
    case 'skipForward':
      stepPlayhead(5)
      return true
    case 'cycleTimeline':
      cycleTimeline(false)
      return true
    case 'cycleTimelineBack':
      cycleTimeline(true)
      return true
    case 'toggleTimelineTabs':
      toggleTimelineTabs()
      return true
    case 'escape':
      escape()
      return true

    default:
      return false
  }
}
