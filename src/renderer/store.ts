/**
 * Renderer store — a thin view over the main process's `EditorStore` snapshot.
 *
 * Nothing here mutates the document: every change goes out as a tool invocation
 * (`window.palmier.invokeTool`) and lands back through the `doc:changed` broadcast.
 * That keeps the UI on exactly the same entry point as the MCP server, so a human
 * edit and an agent edit produce identical undo steps.
 */
import { create } from 'zustand'
import type { DocSnapshot, ExportJobRow, LayoutPreset, PanelId, SplitKey, TimelineClipColorKind, ToolResult } from '@shared/api'
import type { ProjectFile, Timeline, TimelineViewState, MediaManifest, Clip, TextStyle, RGBA, TextAnimationPreset } from '@shared/model'
import { clipEnd } from '@shared/model'
import { t } from './i18n'
import {
  DEFAULT_VIEW_ZOOM,
  restoreViewState,
  stashViewState,
  type LiveViewState
} from './viewstate'

export type { PanelId }

// ---------------------------------------------------------------------------
// per-timeline view state sync (UI-only; `timeline:viewState` in main)
// ---------------------------------------------------------------------------

let viewStateTimer: ReturnType<typeof setTimeout> | null = null
let lastViewStatePush = 0
const VIEW_STATE_SYNC_MS = 250

/**
 * Push one timeline's view state to main. This is a UI-only channel like
 * `timeline:tabs`: it writes `ProjectFile.viewStates` so the saved project and the MCP
 * tools that read `store.viewState(...).playheadFrame` (add-at-playhead, `add_text`)
 * agree with the window, without creating an undo entry or a document change.
 */
function pushViewState(timelineId: string, state: LiveViewState): Promise<void> {
  lastViewStatePush = Date.now()
  // A dev renderer can outrun a stale preload during an HMR cycle; view state is an
  // enhancement, so a missing bridge must never take down scrubbing or tool calls.
  if (typeof window.palmier?.viewStateSet !== 'function') return Promise.resolve()
  return window.palmier.viewStateSet({
    timelineId,
    playheadFrame: state.playheadFrame,
    zoom: state.zoom,
    scrollX: state.scrollX
  })
}

function activeViewState(): { id: string; state: LiveViewState } | null {
  const s = useStore.getState()
  if (!s.activeTimelineId) return null
  return {
    id: s.activeTimelineId,
    state: stashViewState(s.playhead, s.zoom, s.scrollX)
  }
}

function pushActiveViewState(): void {
  const live = activeViewState()
  if (live) void pushViewState(live.id, live.state)
}

/**
 * Leading + trailing throttle: scrubbing and playback send at most one update per
 * `VIEW_STATE_SYNC_MS`, and the last value always lands even while the playhead runs.
 */
function scheduleViewStateSync(): void {
  if (viewStateTimer) return
  const wait = VIEW_STATE_SYNC_MS - (Date.now() - lastViewStatePush)
  if (wait <= 0) {
    pushActiveViewState()
    return
  }
  viewStateTimer = setTimeout(() => {
    viewStateTimer = null
    pushActiveViewState()
  }, wait)
}

function cancelViewStateSync(): void {
  if (!viewStateTimer) return
  clearTimeout(viewStateTimer)
  viewStateTimer = null
}

/** Panes of the Settings dialog (`SettingsDialog.TABS`) — `SettingsWindowController.show(tab:)`. */
export type SettingsTabId = 'account' | 'general' | 'appearance' | 'models' | 'agent' | 'skills' | 'storage'

/**
 * `CaptionPreviewConfiguration` (CaptionPreviewOverlay.swift) — what the preview canvas
 * shows while the Captions tab's Preview switch is on: the sample line, the style and
 * animation Generate will use, and the center it will land on. Published by the
 * Captions tab while it is mounted and cleared again on unmount, exactly like the
 * original's `onAppear` / `onDisappear` pair.
 */
export interface CaptionPreviewConfig {
  text: string
  style: TextStyle
  center: { x: number; y: number }
  preset: TextAnimationPreset
  highlight?: RGBA
}

export interface Toast {
  id: number
  text: string
  error: boolean
  /** Optional inline action button (the export toast's "Show warnings"). */
  action?: { label: string; run: () => void }
}

/** One `AgentMention` the composer carries: the `@token`'s name and the clip it points at. */
export interface ClipMention {
  clipId: string
  name: string
}

export type ToolMode = 'pointer' | 'razor' | 'trim'

/**
 * `EditorViewModel.cropAspectLock` — freeform, "Original" (reset to the untouched source),
 * or a fixed pixel ratio the resize handles constrain to. Never persisted in the original
 * (a plain view-model field), so it lives here and dies with the renderer.
 */
export type CropAspect =
  | { kind: 'free' }
  | { kind: 'original' }
  | { kind: 'fixed'; w: number; h: number }

/** `SlipPreviewState` — the two-up's frame pair, in *source* frames of the slipped clip. */
export interface SlipPreviewState {
  mediaRef: string
  inFrame: number
  outFrame: number
}

/**
 * `PreviewTab` (PreviewTab.swift) — the timeline tab plus any media-asset source
 * tabs opened from the library. `mediaRef === null` is the timeline tab and is
 * never closeable; every other tab names one manifest entry (the label is read
 * live from the manifest so a rename reaches the tab bar without a tab rebuild).
 */
export const TIMELINE_PREVIEW_TAB_ID = '__timeline__'

export interface PreviewTabInfo {
  id: string
  mediaRef: string | null
}

export const TIMELINE_PREVIEW_TAB: PreviewTabInfo = {
  id: TIMELINE_PREVIEW_TAB_ID,
  mediaRef: null
}

/** `PreviewTab.mediaAssetTabId(for:)`. */
export const mediaPreviewTabId = (mediaRef: string): string => `media_${mediaRef}`

export interface AppState {
  snapshot: DocSnapshot | null
  activeTimelineId: string | null
  selection: string[]
  playhead: number
  playing: boolean
  /** pixels per frame */
  zoom: number
  scrollX: number
  /**
   * Stashes for the timelines that are not active — `EditorViewModel.liveViewStates`.
   * The active timeline's live values are `playhead` / `zoom` / `scrollX` above; a switch
   * stashes those here and restores the target (`stashActiveViewState` /
   * `restoreActiveViewState`). Seeded from `ProjectFile.viewStates` at open.
   */
  viewStates: Record<string, TimelineViewState>
  muted: boolean
  busy: number
  toast: Toast | null
  /** In-app Agent chat dock (the port of the original's AgentPanelView). */
  agentOpen: boolean
  /** Settings dialog (Agent pane: provider / model / API key). */
  settingsOpen: boolean
  /**
   * Pending pane for the next Settings open — `SettingsWindowController.show(tab:)`.
   * The original's "or add your own … key" link jumps straight to the Agent pane;
   * null keeps whatever pane the dialog was last on (the dialog clears it on use).
   */
  settingsTab: SettingsTabId | null
  /**
   * Clip Settings Mismatch sheet (`ProjectSettingsMismatchView`) — non-null while a user
   * placement waits on the button; the deferred `add_clips` sits in `settingsMismatchPlace`
   * (the original's `pendingSettingsMismatch` / `pendingSettingsContinuation` pair).
   */
  settingsMismatch: { clipFPS: number; clipWidth: number; clipHeight: number } | null
  settingsMismatchPlace: (() => void) | null
  /** Export sheet — `EditorViewModel.showExportDialog` / `ExportView`. */
  exportOpen: boolean
  /** `manage_exports list` rows, newest first: the sheet's queue (completion is announced by the top-right toast). */
  exportJobs: ExportJobRow[]
  /**
   * Job whose warnings the Export sheet should expand when it next opens — set by the
   * toast's "Show warnings" action, cleared by the sheet.
   */
  exportFocusJob: string | null
  /** `selectedTimelineMarkerIds` from `EditorViewModel` — markers select separately from clips. */
  markerSel: string[]
  /** `onPresentTimelineMarkerEditor` — the marker whose editor popover is open (null = closed). */
  markerEditorId: string | null
  /**
   * `EditorViewModel.selectedTimelineRange` — Shift-drag on the ruler, `I`/`O` marks, or
   * dragging a range edge. Unnormalized while dragging, exactly like the original; the
   * `rangeBounds` helper is the `validSelectedTimelineRange` equivalent.
   */
  rangeSel: { startFrame: number; endFrame: number } | null
  /** `AgentService.draft` — the chat composer text, shared so the timeline can attach mentions. */
  draft: string
  /** `AgentService.mentions` — clip mention tokens currently attached to the draft. */
  mentions: ClipMention[]
  /** `EditorViewModel.toolMode` — Pointer / Razor (click-splits) / Trim (slips). */
  toolMode: ToolMode
  /**
   * `EditorViewModel.rippleTimelineMarkers` — mirrored here so the toolbar toggle and the
   * Edit menu's checkmark agree; the ripple engine itself reads the persisted setting.
   */
  rippleMarkers: boolean
  /**
   * `EditorViewModel.timelineTabBarExpandedOverride` — tri-state: null means "decide from
   * `timelines.count > 1`" (what `isTimelineTabBarExpanded` resolves to), true/false pins
   * it either way. The original never persists this (`applyProjectFile` resets it to nil),
   * so it lives here and dies with the renderer.
   */
  timelineTabsExpanded: boolean | null
  /** `EditorViewModel.isScrubbing` — the preview scrub bar is mid-drag. */
  scrubbing: boolean
  /**
   * `EditorViewModel.focusedPanel` / `.maximizedPanel` — the focus model behind
   * `View ▸ Maximize Focused Panel` and the `` ` `` key. A pointer press names the
   * panel; the agent column is deliberately never maximizable.
   */
  focusedPanel: PanelId | null
  maximizedPanel: PanelId | null
  /**
   * `EditorViewModel.slipPreview` — the two-up's frame pair, live while a slip drag is
   * out (null otherwise). Source frames, not timeline frames.
   */
  slipPreview: SlipPreviewState | null
  /**
   * `EditorViewModel.previewTabs` — the timeline tab (always first, never closeable)
   * plus one source tab per media preview the library has opened. `activePreviewTabId`
   * names the shown tab; the history pair is the back/forward stack (`TabStrip`'s
   * chevrons and `pushPreviewHistory`).
   */
  previewTabs: PreviewTabInfo[]
  activePreviewTabId: string
  previewTabHistory: string[]
  previewTabHistoryIndex: number
  /**
   * `EditorViewModel.sourcePlayheadFrame` — the frame a media-asset preview tab seeks
   * to. Shared by every media tab, exactly like the original's single Int.
   */
  sourcePlayhead: number
  /** `VideoEngine.togglePlayback`'s source mode — a media tab's own transport clock. */
  sourcePlaying: boolean
  /**
   * `EditorViewModel.cropEditingActive` — the Inspector's "Crop" toggle puts the preview
   * canvas into crop mode: the crop overlay takes over from the transform overlay and
   * click-to-select is off until Escape / Return / a selection change leaves it.
   */
  cropEditing: boolean
  /** `EditorViewModel.cropAspectLock` — the lock the crop resize handles read. */
  cropAspect: CropAspect
  /**
   * `EditorViewModel.chromaKeySamplingClipId` — the clip the key-color sampler is armed
   * against, or null when not sampling. Never persisted; every exit path (Escape, the
   * eyedropper again, a tap that samples, a selection change) sets it back to null.
   */
  chromaSampling: string | null
  /**
   * `EditorViewModel.captionPreviewConfiguration` — the caption sample the preview
   * canvas draws while the Captions tab publishes it (null = no preview branch).
   */
  captionPreview: CaptionPreviewConfig | null
  /** `EditorViewModel.captionPreviewEnabled` — the Captions tab's Preview switch. */
  captionPreviewEnabled: boolean
  /**
   * `CaptionTab`'s `@State center` (AppTheme.Caption.defaultCenter). Lives in the store,
   * not in the tab, so the value survives the tab unmounting and so the overlay's drag
   * and the tab's Position fields edit one shared number.
   */
  captionPreviewCenter: { x: number; y: number }
  /**
   * `WorkspaceLayoutStore.selection` — the preset `View ▸ Layout` switches between.
   * `agentOpen` is the third panel flag (the original's `agentPanelVisible`).
   */
  layoutPreset: LayoutPreset
  /** UserDefaults's `mediaPanelVisible`. */
  mediaPanelVisible: boolean
  /**
   * `MediaTab.currentFolderId` — the folder the media browser is standing in (`null` =
   * Library). View state like the original's `@State`: never written to settings, but it
   * lives here rather than in the component so `Ctrl+↑` can reach it from the key handler
   * and so a section switch cannot reset it.
   */
  currentFolderId: string | null
  /** UserDefaults's `inspectorPanelVisible`. */
  inspectorPanelVisible: boolean
  /**
   * Split frames, keyed as documented on `SPLIT_KEYS`. Missing keys are "never saved"
   * and fall back to the original's default position — `positionIfUnsaved`.
   */
  splitSizes: Record<string, number>
  /**
   * `TimelineClipColorStore` — user overrides only (Settings ▸ Appearance ▸ Timeline
   * colors). `App.tsx` mirrors them onto `--tl-clip-*` custom properties, which is how
   * a changed fill reaches every drawn clip at once — the original posts
   * `.timelineClipColorsDidChange` for the same purpose.
   */
  timelineClipColors: Partial<Record<TimelineClipColorKind, string>>

  /**
   * `TimelineKeyframeLaneState.expandedTrackIds` — the tracks whose keyframe lanes are
   * open. Eligibility is checked at render time (`lanesForTrack`), so a track that loses
   * its animatable clips just stops drawing lanes instead of needing a prune pass.
   */
  keyframeLanes: string[]

  init(): Promise<void>
  run(name: string, args?: Record<string, unknown>): Promise<ToolResult | null>
  select(ids: string[]): void
  toggleSelect(id: string): void
  setPlayhead(frame: number): void
  /** `setTimelineRange` / `markTimelineRangeStart` / `markTimelineRangeEnd` / `clearTimelineRange`. */
  setRangeSel(range: { startFrame: number; endFrame: number } | null): void
  markRangeStart(): void
  markRangeEnd(): void
  clearRangeSel(): void
  setPlaying(p: boolean): void
  setZoom(z: number): void
  setScrollX(x: number): void
  setMuted(v: boolean): void
  setScrubbing(v: boolean): void
  setFocusedPanel(p: PanelId | null): void
  /** `MediaTab.openFolder(id:)` / `navigateToFolder(_:)` — drill in, or step up. */
  setCurrentFolder(id: string | null): void
  /** `MediaTab.navigateUp()` — `⌘↑` here `Ctrl+↑`, one level up, stopping at Library. */
  mediaNavigateUp(): void
  toggleMaximizedPanel(): void
  setSlipPreview(v: SlipPreviewState | null): void
  /**
   * `EditorViewModel.selectMediaAsset` / `openPreviewTab(for:atSourceFrame:)` — show a
   * media source tab (adding it when new), seek its source playhead, and (when
   * `syncSelection` holds, the plain-click path) drop clip selection the way
   * `selectMediaAsset` does. The tab strip's own switch/history paths leave the
   * timeline selection alone, as the Swift methods do.
   */
  openPreviewTab(mediaRef: string, atSourceFrame?: number, syncSelection?: boolean): void
  closePreviewTab(id: string): void
  selectPreviewTab(id: string): void
  /** `selectAdjacentPreviewTab(delta:)` — Tab / Shift+Tab while the preview has focus. */
  selectAdjacentPreviewTab(delta: number): boolean
  goBackPreviewTab(): void
  goForwardPreviewTab(): void
  closeAllPreviewTabs(): void
  setSourcePlayhead(frame: number): void
  setSourcePlaying(v: boolean): void
  setCropEditing(v: boolean): void
  setCropAspect(a: CropAspect): void
  setChromaSampling(id: string | null): void
  setCaptionPreview(cfg: CaptionPreviewConfig | null): void
  setCaptionPreviewEnabled(v: boolean): void
  setCaptionPreviewCenter(c: { x: number; y: number }): void
  /** `keyframeLaneState.toggle(trackId:)` — the header's ◆ on a video track. */
  toggleKeyframeLane(id: string): void
  setActiveTimeline(id: string): void
  notify(text: string, error?: boolean, action?: Toast['action']): void
  setAgentOpen(v: boolean): void
  setDraft(v: string): void
  /** `AgentService.attachMentions(forClipIds:)` - opens the panel and appends `@token`s. */
  attachClipMentions(rows: ClipMention[]): void
  /** `AgentService.attachMention(for: asset)` - a media tile's `@name` token, not a clip's. */
  attachAssetNames(names: string[]): void
  /** Sent text consumed — the tokens it carried go with it. */
  clearMentions(): void
  setSettingsOpen(v: boolean, tab?: SettingsTabId | null): void
  /** Consumed by the dialog once it has switched panes (`show(tab:)` semantics). */
  setSettingsTab(tab: SettingsTabId | null): void
  /** `EditorViewModel.pendingSettingsMismatch` — the mismatch sheet rises over the editor. */
  openSettingsMismatch(mismatch: { clipFPS: number; clipWidth: number; clipHeight: number }, place: () => void): void
  /** The sheet's `dismiss()` — clear the pair, then run the deferred placement. */
  closeSettingsMismatch(): void
  setExportOpen(v: boolean): void
  /** Pull the queue once (opening the sheet, right after queueing a job). */
  refreshExports(): Promise<void>
  /** Main pushes the whole queue on `exports:jobs` — replaces `exportJobs`. */
  applyExportJobs(jobs: ExportJobRow[]): void
  setMarkerSel(ids: string[]): void
  toggleMarkerSel(id: string): void
  setMarkerEditor(id: string | null): void
  /** `addTimelineMarkerAtSelection` — "Marker 1", "Marker 2"… at the playhead. */
  addMarker(): Promise<void>
  /** `EditorViewModel.addTextClip(content:)` — the toolbar's Add Text, 3 s at the playhead. */
  addText(): Promise<void>
  /** `deleteSelectedTimelineMarker` — Delete key priority sits above clip deletion. */
  deleteSelectedMarkers(): Promise<void>
  /** Pointer / Razor / Trim — toolbar buttons, `V`/`C`/`T`, and the menu all land here. */
  setToolMode(mode: ToolMode): void
  /** `rippleTimelineMarkers` toggle — persisted, so main's ripple engine sees it too. */
  setRippleMarkers(v: boolean): void
  /** `TimelineTabsButton` — Show/Hide Timeline Tabs; null restores the count-based default. */
  setTimelineTabsExpanded(v: boolean | null): void
  /** `EditorActions.setLayoutDefault/Media/Vertical` — rebuilds the workspace on `preset`. */
  setLayoutPreset(preset: LayoutPreset): void
  /** `TimelineClipColorStore.set(_:for:)` — one kind's fill override, persisted at once. */
  setTimelineClipColor(kind: TimelineClipColorKind, hex: string): void
  /** `TimelineClipColorStore.resetAll()` — the override map goes empty (defaults return). */
  resetTimelineClipColors(): void
  /** `EditorActions.toggleMediaPanel`. */
  toggleMediaPanel(): void
  /** `EditorActions.toggleInspectorPanel`. */
  toggleInspectorPanel(): void
  /** One divider drag's live value — `commitSplitSizes` writes it out when the drag ends. */
  setSplitSize(key: SplitKey, px: number): void
  commitSplitSizes(): void
  /**
   * Bumped by the clip clipboard when a copy lands. The clipboard itself is module state
   * (the original keeps it in the view model too), so the menu needs a signal to re-read
   * `canPaste` — this is it.
   */
  clipboardTick: number
  bumpClipboard(): void
}

let toastSeq = 0
// Signatures of the last agent highlight we followed, so the UI jumps to what an
// MCP caller just inspected but stops fighting the user once they click elsewhere.
let lastHighlightSig = ''
let lastRangeSig = ''

// The export queue reaches the renderer two ways: a pull (`refreshExports`, when the
// sheet opens or right after queueing) and a push from main on every change. Both land
// here so the rows and the completion announcements stay identical either way.
//
// Announcements invert `ExportQueue.swift`'s gate into two channels: main posts the
// system notification for `agent` jobs (original fidelity), and the in-app toast
// announces every finished job — agent and manual alike, since a long-running MCP
// export is exactly the case where the user is looking elsewhere — but only while the
// sheet is closed, because an open sheet already shows the row turning green.
const announcedExports = new Set<string>()
/** ExportQueue's live statuses — anything else in the queue is already terminal. */
const RUNNING_EXPORTS = new Set(['waiting', 'queued', 'preparing', 'exporting', 'canceling'])
let exportRowsSeeded = false

function applyExportRows(rows: ExportJobRow[]): void {
  useStore.setState({ exportJobs: rows })
  if (!exportRowsSeeded) {
    // First sight of the queue (boot): jobs already terminal finished in a previous
    // session — seed them as announced so only completions we watch happen toast.
    exportRowsSeeded = true
    for (const job of rows) if (!RUNNING_EXPORTS.has(job.status)) announcedExports.add(job.jobId)
    return
  }
  for (const job of rows) announceExport(job)
}

function announceExport(job: ExportJobRow): void {
  if (job.status !== 'completed' && job.status !== 'failed') return
  if (announcedExports.has(job.jobId)) return
  announcedExports.add(job.jobId)
  const state = useStore.getState()
  if (state.exportOpen) return
  if (job.status === 'failed') {
    state.notify(`Export failed: ${job.filename}${job.error ? ` — ${job.error}` : ''}`, true)
    return
  }
  const warnings = job.warnings?.length ?? 0
  const detail = warnings ? ` — ${warnings} warning${warnings === 1 ? '' : 's'}` : ''
  state.notify(
    `Export finished: ${job.filename}${detail}`,
    false,
    warnings
      ? {
          label: t('Show warnings'),
          run: () => useStore.setState({ exportOpen: true, exportFocusJob: job.jobId })
        }
      : undefined
  )
}

/**
 * `EditorView.applyAfterLayout` + `positionIfUnsaved` — the original applies each split's
 * default position only while that split has no saved frames, computed against the view it
 * lands in. Here the view is the window, so the percentages are taken once, at boot, from
 * the window that is actually open; every key the user then drags is stored over it.
 *
 * `Layout` constants are `Constants.swift`'s: mediaPanelDefault 500, inspectorDefault 340,
 * timelineDefaultHeightFraction 0.35, and buildLayout's 30 % / 55 % / 50 % / 55 %.
 */
function defaultSplitSizes(): Record<string, number> {
  const w = Math.max(1, window.innerWidth)
  const h = Math.max(1, window.innerHeight)
  return {
    'default.media': 500,
    'default.inspector': 340,
    'default.timeline': Math.round(h * 0.35),
    'media.left': Math.round(w * 0.3),
    'media.inspector': 340,
    'media.timeline': Math.round(h * 0.45),
    'vertical.left': Math.round(w * 0.5),
    'vertical.media': 500,
    'vertical.timeline': Math.round(h * 0.45),
    // Between `Layout.agentPanelMin` (240) and `agentPanelMax` (640).
    agent: 300
  }
}

// ---------------------------------------------------------------------------
// Preview-tab history helpers — `pushPreviewHistory` / `stepPreviewHistory`
// ---------------------------------------------------------------------------

/** `pushPreviewHistory` — truncate the forward tail, then append unless already last. */
function pushPreviewHistory(
  history: string[],
  index: number,
  id: string
): { history: string[]; index: number } {
  const kept = history.slice(0, index + 1)
  if (kept[kept.length - 1] === id) return { history: kept, index: Math.max(0, kept.length - 1) }
  kept.push(id)
  return { history: kept, index: kept.length - 1 }
}

/** `stepPreviewHistory` — move one entry; a repeat of the active tab only moves the index. */
function stepPreviewHistory(
  get: () => AppState,
  set: (partial: Partial<AppState>) => void,
  delta: number
): void {
  const state = get()
  const next = state.previewTabHistoryIndex + delta
  if (!state.previewTabHistory[next]) return
  const id = state.previewTabHistory[next]
  if (state.activePreviewTabId === id) {
    set({ previewTabHistoryIndex: next })
    return
  }
  set({
    previewTabHistoryIndex: next,
    activePreviewTabId: id,
    sourcePlaying: false,
    playing: id === TIMELINE_PREVIEW_TAB_ID ? state.playing : false
  })
}

export const useStore = create<AppState>((set, get) => ({
  snapshot: null,
  activeTimelineId: null,
  selection: [],
  playhead: 0,
  playing: false,
  zoom: DEFAULT_VIEW_ZOOM,
  scrollX: 0,
  viewStates: {},
  muted: false,
  busy: 0,
  toast: null,
  agentOpen: false,
  settingsOpen: false,
  settingsTab: null,
  settingsMismatch: null,
  settingsMismatchPlace: null,
  exportOpen: false,
  exportJobs: [],
  exportFocusJob: null,
  markerSel: [],
  markerEditorId: null,
  rangeSel: null,
  draft: '',
  mentions: [],
  toolMode: 'pointer',
  rippleMarkers: true,
  timelineTabsExpanded: null,
  scrubbing: false,
  focusedPanel: null,
  maximizedPanel: null,
  slipPreview: null,
  previewTabs: [TIMELINE_PREVIEW_TAB],
  activePreviewTabId: TIMELINE_PREVIEW_TAB_ID,
  previewTabHistory: [TIMELINE_PREVIEW_TAB_ID],
  previewTabHistoryIndex: 0,
  sourcePlayhead: 0,
  sourcePlaying: false,
  cropEditing: false,
  cropAspect: { kind: 'free' },
  chromaSampling: null,
  captionPreview: null,
  captionPreviewEnabled: true,
  captionPreviewCenter: { x: 0.5, y: 0.9 },
  keyframeLanes: [],
  layoutPreset: 'default',
  mediaPanelVisible: true,
  currentFolderId: null,
  inspectorPanelVisible: true,
  splitSizes: defaultSplitSizes(),
  timelineClipColors: {},
  clipboardTick: 0,

  async init() {
    const snap = await window.palmier.getDoc()
    const activeId = snap.doc.activeTimelineId ?? snap.doc.timelines[0]?.id ?? null
    // `applyProjectFile` seeds `liveViewStates` from the file and then restores the
    // active timeline, so a reopen lands on the playhead and scale the user left.
    const viewStates: Record<string, TimelineViewState> = { ...(snap.doc.viewStates ?? {}) }
    const activeTimeline = snap.doc.timelines.find((t) => t.id === activeId) ?? null
    const restored = restoreViewState(viewStates[activeId ?? ''], timelineFrames(activeTimeline))
    set({
      snapshot: snap,
      activeTimelineId: activeId,
      viewStates,
      playhead: restored.playheadFrame,
      zoom: restored.zoom,
      scrollX: restored.scrollX
    })
    // The toggle is a preference, not document state — one read at boot, then the
    // toggle writes it back through `settingsSet`. The workspace reads the same way:
    // panel flags and preset straight through, split frames merged over the defaults
    // (a key AppKit would call "no saved frames").
    void window.palmier.settingsGet().then((v) => set({
      rippleMarkers: v.rippleTimelineMarkers,
      layoutPreset: v.layoutPreset,
      mediaPanelVisible: v.mediaPanelVisible,
      inspectorPanelVisible: v.inspectorPanelVisible,
      agentOpen: v.agentPanelVisible,
      splitSizes: { ...defaultSplitSizes(), ...v.layoutSizes },
      timelineClipColors: { ...v.timelineClipColors }
    }))
    window.palmier.onDocChanged((next) => {
      const state = get()
      const preferred =
        next.doc.activeTimelineId && next.doc.timelines.some((t) => t.id === next.doc.activeTimelineId)
          ? next.doc.activeTimelineId
          : state.activeTimelineId
      const timeline = next.doc.timelines.find((t) => t.id === preferred)
        ?? next.doc.timelines[0]
        ?? null

      // Timeline switches stash the outgoing view state and restore the incoming one
      // (`stashActiveViewState` / `restoreActiveViewState`); opening another project
      // reseeds the whole map from `ProjectFile.viewStates`.
      let viewStates = state.viewStates
      let playhead = state.playhead
      let zoom = state.zoom
      let scrollX = state.scrollX
      const projectChanged = next.projectPath !== state.snapshot?.projectPath
      if (projectChanged) {
        viewStates = { ...(next.doc.viewStates ?? {}) }
      } else {
        // Main may know a state for a timeline this window has never visited; take
        // those entries without overwriting a fresher local stash.
        for (const [id, vs] of Object.entries(next.doc.viewStates ?? {})) {
          if (!(id in viewStates)) viewStates = { ...viewStates, [id]: vs }
        }
      }
      if (timeline && (projectChanged || timeline.id !== state.activeTimelineId)) {
        if (timeline.id !== state.activeTimelineId) {
          // The pending push belongs to the outgoing timeline; land it now, before the
          // active id moves, so it cannot be written against the new one.
          cancelViewStateSync()
          if (state.activeTimelineId) {
            const stash = stashViewState(state.playhead, state.zoom, state.scrollX)
            viewStates = { ...viewStates, [state.activeTimelineId]: stash }
            pushViewState(state.activeTimelineId, stash)
          }
        }
        const restored = restoreViewState(viewStates[timeline.id], timelineFrames(timeline))
        playhead = restored.playheadFrame
        zoom = restored.zoom
        scrollX = restored.scrollX
      }

      // Drop selections whose clips no longer exist.
      const live = new Set<string>()
      for (const t of next.doc.timelines) for (const tr of t.tracks) for (const c of tr.clips) live.add(c.id)
      let selection = state.selection.filter((id) => live.has(id))

      // Follow the agent: read tools record the clips they touched, writes clear the
      // list. A changed signature means an MCP caller just pointed somewhere.
      const highlights = next.highlightClipIds ?? []
      const highlightSig = highlights.join('|')
      if (highlightSig && highlightSig !== lastHighlightSig) {
        lastHighlightSig = highlightSig
        selection = highlights.filter((id) => live.has(id))
      }

      const range = next.highlightRange
      const rangeSig = range ? `${range.startFrame}:${range.endFrame}` : ''
      if (range && rangeSig && rangeSig !== lastRangeSig) {
        lastRangeSig = rangeSig
        playhead = range.startFrame
      }

      // Markers prune exactly like `selectedTimelineMarkerIds.formIntersection(...)`.
      const liveMarkers = new Set<string>()
      for (const m of timeline?.markers ?? []) liveMarkers.add(m.id)
      const markerSel = state.markerSel.filter((id) => liveMarkers.has(id))
      const markerEditorId = state.markerEditorId && liveMarkers.has(state.markerEditorId)
        ? state.markerEditorId
        : null

      // Media preview tabs die with their asset (`closePreviewTab` on delete), and
      // the history drops every closed id before the index is clamped.
      const liveMedia = new Set(next.manifest.entries.map((e) => e.id))
      const goneTabs = new Set(
        state.previewTabs.filter((t) => t.mediaRef && !liveMedia.has(t.mediaRef)).map((t) => t.id)
      )
      let previewTabs = state.previewTabs
      let previewTabHistory = state.previewTabHistory
      let previewTabHistoryIndex = state.previewTabHistoryIndex
      let activePreviewTabId = state.activePreviewTabId
      if (goneTabs.size) {
        previewTabs = previewTabs.filter((t) => !goneTabs.has(t.id))
        if (!previewTabs.length) previewTabs = [TIMELINE_PREVIEW_TAB]
        previewTabHistory = previewTabHistory.filter((id) => !goneTabs.has(id))
        if (!previewTabHistory.length) previewTabHistory = [TIMELINE_PREVIEW_TAB_ID]
        previewTabHistoryIndex = Math.min(previewTabHistoryIndex, previewTabHistory.length - 1)
        if (goneTabs.has(activePreviewTabId) || !previewTabs.some((t) => t.id === activePreviewTabId)) {
          activePreviewTabId = previewTabHistory[previewTabHistoryIndex] ?? TIMELINE_PREVIEW_TAB_ID
        }
      }

      set({
        snapshot: next,
        activeTimelineId: timeline?.id ?? null,
        selection,
        markerSel,
        markerEditorId,
        playhead,
        zoom,
        scrollX,
        viewStates,
        previewTabs,
        previewTabHistory,
        previewTabHistoryIndex,
        activePreviewTabId,
        sourcePlaying: activePreviewTabId === state.activePreviewTabId ? state.sourcePlaying : false,
        // `TimelineKeyframeLaneState.update` also resets when `timelineId` changes.
        keyframeLanes: timeline?.id === state.activeTimelineId ? state.keyframeLanes : []
      })
    })

    // Export queue feed for the sheet and the completion toast.
    window.palmier.onExportJobs((jobs) => get().applyExportJobs(jobs))
  },

  async run(name, args = {}) {
    set((s) => ({ busy: s.busy + 1 }))
    try {
      // Tools that place at the playhead (`add_text`, `add_clips` defaults) read main's
      // `viewState`; land the window's live value before the tool runs so a seek and an
      // immediate edit can't disagree for one debounce window.
      const live = activeViewState()
      if (live) await pushViewState(live.id, live.state)
      const result = await window.palmier.invokeTool(name, args)
      if (result.isError) {
        get().notify(`${name}: ${result.text}`, true)
        return null
      }
      return result
    } catch (e) {
      get().notify(`${name}: ${(e as Error)?.message ?? String(e)}`, true)
      return null
    } finally {
      set((s) => ({ busy: Math.max(0, s.busy - 1) }))
    }
  },

  select(ids) {
    // Clip selection clears marker selection (and its editor), as in the original.
    // `EditorViewModel+Selection` also clears `selectedTimelineRange` on every clip select.
    set({ selection: ids, markerSel: [], markerEditorId: null, rangeSel: null })
  },

  toggleSelect(id) {
    const cur = get().selection
    set({
      selection: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
      markerSel: [],
      markerEditorId: null,
      rangeSel: null
    })
  },

  setPlayhead(frame) {
    set({ playhead: Math.max(0, frame) })
    scheduleViewStateSync()
  },

  /** `setTimelineRange` — clears marker selection, keeps clip selection. */
  setRangeSel(range) {
    set({
      rangeSel: range ? { startFrame: Math.max(0, range.startFrame), endFrame: Math.max(0, range.endFrame) } : null,
      markerSel: [],
      markerEditorId: null
    })
  },

  /** `markTimelineRangeStart(atFrame:)` — the end stays put unless there is no range yet. */
  markRangeStart() {
    const s = get()
    const start = Math.max(0, Math.round(s.playhead))
    s.setRangeSel({ startFrame: start, endFrame: s.rangeSel?.endFrame ?? start })
  },

  /** `markTimelineRangeEnd(atFrame:)` — the start stays put unless there is no range yet. */
  markRangeEnd() {
    const s = get()
    const end = Math.max(0, Math.round(s.playhead))
    s.setRangeSel({ startFrame: s.rangeSel?.startFrame ?? end, endFrame: end })
  },

  clearRangeSel() {
    set({ rangeSel: null })
  },

  setPlaying(p) {
    set({ playing: p })
    // Playback's trailing update lands on pause even if the last tick was just sent.
    if (!p) scheduleViewStateSync()
  },

  setZoom(z) {
    // `ToolbarView.setZoomScale` - clamp to [minZoomScale, Zoom.max].
    set({ zoom: Math.min(40, Math.max(minZoomScale(get()), z)) })
    scheduleViewStateSync()
  },

  setScrollX(x) {
    set({ scrollX: Math.max(0, x) })
    scheduleViewStateSync()
  },

  setMuted(v) {
    set({ muted: v })
  },

  setScrubbing(v) {
    set({ scrubbing: v })
  },

  setFocusedPanel(p) {
    set({ focusedPanel: p })
  },

  setCurrentFolder(id) {
    set({ currentFolderId: id })
  },

  // `MediaTab.navigateUp()` → `navigateToFolder(folder.parentFolderId)`. The selection the
  // panel was holding is pruned on the next render (the `idSet` effect), which is how
  // `openFolder` clears it in the original too.
  mediaNavigateUp() {
    const id = get().currentFolderId
    if (id === null) return
    const folder = (get().snapshot?.manifest.folders ?? []).find((f) => f.id === id)
    set({ currentFolderId: folder?.parentFolderId ?? null })
  },

  /** `EditorWindowController.toggleMaximizePanelAction` — restore, or fill with the focused panel. */
  toggleMaximizedPanel() {
    const s = get()
    if (s.maximizedPanel) {
      set({ maximizedPanel: null })
      return
    }
    if (s.focusedPanel && s.focusedPanel !== 'agent') set({ maximizedPanel: s.focusedPanel })
  },

  setSlipPreview(v) {
    set({ slipPreview: v })
  },

  // ---------------------------------------------------------------------------
  // Preview tabs — `EditorViewModel+PreviewTabs.swift`
  // ---------------------------------------------------------------------------

  openPreviewTab(mediaRef, atSourceFrame = 0, syncSelection = true) {
    const state = get()
    const entry = state.snapshot?.manifest.entries.find((e) => e.id === mediaRef)
    if (!entry) return
    const id = mediaPreviewTabId(mediaRef)
    const tabs = state.previewTabs.some((t) => t.id === id)
      ? state.previewTabs
      : [...state.previewTabs, { id, mediaRef }]
    const history = pushPreviewHistory(state.previewTabHistory, state.previewTabHistoryIndex, id)
    set({
      previewTabs: tabs,
      activePreviewTabId: id,
      previewTabHistory: history.history,
      previewTabHistoryIndex: history.index,
      sourcePlayhead: Math.max(0, Math.round(atSourceFrame)),
      sourcePlaying: false,
      // `selectMediaAsset` clears the timeline selection before opening; the
      // toggle/range click path (syncSelection false) leaves it be.
      ...(syncSelection ? { selection: [], markerSel: [], markerEditorId: null } : {})
    })
  },

  closePreviewTab(id) {
    if (id === TIMELINE_PREVIEW_TAB_ID) return
    const state = get()
    const tabs = state.previewTabs.filter((t) => t.id !== id)
    if (tabs.length === state.previewTabs.length) return
    let history = state.previewTabHistory.filter((h) => h !== id)
    if (!history.length) history = [TIMELINE_PREVIEW_TAB_ID]
    const index = Math.min(state.previewTabHistoryIndex, history.length - 1)
    const active = state.activePreviewTabId === id
      ? history[index] ?? TIMELINE_PREVIEW_TAB_ID
      : state.activePreviewTabId
    set({
      previewTabs: tabs,
      previewTabHistory: history,
      previewTabHistoryIndex: index,
      activePreviewTabId: active,
      sourcePlaying: false,
      playing: active === TIMELINE_PREVIEW_TAB_ID ? state.playing : false
    })
  },

  selectPreviewTab(id) {
    const state = get()
    if (state.activePreviewTabId === id) return
    if (!state.previewTabs.some((t) => t.id === id)) return
    const history = pushPreviewHistory(state.previewTabHistory, state.previewTabHistoryIndex, id)
    set({
      activePreviewTabId: id,
      previewTabHistory: history.history,
      previewTabHistoryIndex: history.index,
      sourcePlaying: false,
      playing: id === TIMELINE_PREVIEW_TAB_ID ? state.playing : false
    })
  },

  selectAdjacentPreviewTab(delta) {
    const state = get()
    const ids = state.previewTabs.map((t) => t.id)
    const current = ids.indexOf(state.activePreviewTabId)
    if (current < 0 || ids.length < 2) return false
    const next = ids[((current + delta) % ids.length + ids.length) % ids.length]
    get().selectPreviewTab(next)
    return true
  },

  goBackPreviewTab() {
    stepPreviewHistory(get, set, -1)
  },

  goForwardPreviewTab() {
    stepPreviewHistory(get, set, 1)
  },

  closeAllPreviewTabs() {
    set({
      previewTabs: [TIMELINE_PREVIEW_TAB],
      activePreviewTabId: TIMELINE_PREVIEW_TAB_ID,
      previewTabHistory: [TIMELINE_PREVIEW_TAB_ID],
      previewTabHistoryIndex: 0,
      sourcePlaying: false,
      playing: false
    })
  },

  setSourcePlayhead(frame) {
    set({ sourcePlayhead: Math.max(0, frame) })
  },

  setSourcePlaying(v) {
    set({ sourcePlaying: v })
  },

  setCropEditing(v) {
    // Session state only — like the original's plain `cropEditingActive` var, never saved.
    set({ cropEditing: v })
  },

  setCropAspect(a) {
    set({ cropAspect: a })
  },

  setChromaSampling(id) {
    set({ chromaSampling: id })
  },

  setCaptionPreview(cfg) {
    set({ captionPreview: cfg })
  },

  setCaptionPreviewEnabled(v) {
    set({ captionPreviewEnabled: v })
  },

  setCaptionPreviewCenter(c) {
    set({ captionPreviewCenter: c })
  },

  // `TimelineKeyframeLaneState.toggle(trackId:)` — a Set in Swift, a small array here.
  toggleKeyframeLane(id) {
    const lanes = get().keyframeLanes
    set({ keyframeLanes: lanes.includes(id) ? lanes.filter((x) => x !== id) : [...lanes, id] })
  },

  setToolMode(mode) {
    set({ toolMode: mode })
  },

  setRippleMarkers(v) {
    set({ rippleMarkers: v })
    // No document change: the ripple engine re-reads the setting on the next edit.
    void window.palmier.settingsSet({ rippleTimelineMarkers: v })
  },

  setTimelineTabsExpanded(v) {
    // Session state only — `applyProjectFile` resets the original's override on every load,
    // so nothing here is ever written to settings.
    set({ timelineTabsExpanded: v })
  },

  setLayoutPreset(preset) {
    // `applyLayoutIfNeeded` clears the maximize when the workspace changes shape.
    set({ layoutPreset: preset, maximizedPanel: null })
    void window.palmier.settingsSet({ layoutPreset: preset })
  },

  setTimelineClipColor(kind, hex) {
    const next = { ...get().timelineClipColors, [kind]: hex }
    set({ timelineClipColors: next })
    void window.palmier.settingsSet({ timelineClipColors: next })
  },

  resetTimelineClipColors() {
    set({ timelineClipColors: {} })
    void window.palmier.settingsSet({ timelineClipColors: {} })
  },

  toggleMediaPanel() {
    // `applyMediaVisibility` is guarded on `currentMaximized == nil`: while a panel
    // fills the workspace the visibility flags neither change nor take effect.
    if (get().maximizedPanel) return
    const v = !get().mediaPanelVisible
    set({ mediaPanelVisible: v })
    void window.palmier.settingsSet({ mediaPanelVisible: v })
  },

  toggleInspectorPanel() {
    if (get().maximizedPanel) return
    const v = !get().inspectorPanelVisible
    set({ inspectorPanelVisible: v })
    void window.palmier.settingsSet({ inspectorPanelVisible: v })
  },

  setSplitSize(key, px) {
    // Live during the drag — the drag's own pointermove loop calls this, so nothing
    // is written to disk until `commitSplitSizes` runs on pointerup.
    set((s) => ({ splitSizes: { ...s.splitSizes, [key]: px } }))
  },

  commitSplitSizes() {
    void window.palmier.settingsSet({ layoutSizes: get().splitSizes })
  },

  bumpClipboard() {
    set((s) => ({ clipboardTick: s.clipboardTick + 1 }))
  },

  setActiveTimeline(id) {
    const s = get()
    if (!id || id === s.activeTimelineId) return
    // `activateTimeline` stashes the outgoing state before the switch and restores the
    // incoming one; a pending debounce must not land against the new timeline.
    cancelViewStateSync()
    const viewStates = { ...s.viewStates }
    if (s.activeTimelineId) {
      const stash = stashViewState(s.playhead, s.zoom, s.scrollX)
      viewStates[s.activeTimelineId] = stash
      pushViewState(s.activeTimelineId, stash)
    }
    const timeline = s.snapshot?.doc.timelines.find((t) => t.id === id) ?? null
    const restored = restoreViewState(viewStates[id], timelineFrames(timeline))
    // `TimelineKeyframeLaneState.update` resets when `timelineId` changes.
    set({
      activeTimelineId: id,
      selection: [],
      rangeSel: null,
      playhead: restored.playheadFrame,
      zoom: restored.zoom,
      scrollX: restored.scrollX,
      viewStates,
      keyframeLanes: []
    })
  },

  notify(text, error = false, action) {
    set({ toast: { id: ++toastSeq, text, error, action } })
  },

  setAgentOpen(v) {
    if (get().maximizedPanel) return
    set({ agentOpen: v })
    // UserDefaults's `agentPanelVisible` — the original persists this on every flip.
    void window.palmier.settingsSet({ agentPanelVisible: v })
  },

  setDraft(v) {
    set({ draft: v })
  },

  attachClipMentions(rows) {
    const state = get()
    // `pruneDetachedMentions()` — a token the user deleted stops being a mention.
    const mentions = state.mentions.filter((m) => state.draft.includes(`@${m.name}`))
    let draft = state.draft
    for (const row of rows) {
      if (mentions.some((m) => m.clipId === row.clipId)) continue
      // `appendMentionToken(_:)` — space-separate, then close the token.
      const needsSpace = draft.length > 0 && !draft.endsWith(' ') && !draft.endsWith('\n')
      draft += `${needsSpace ? ' ' : ''}@${row.name} `
      mentions.push(row)
    }
    set({ draft, mentions, agentOpen: true })
    // Docking the panel is the same visibility preference `agentPanelVisible` records.
    if (!state.agentOpen) void window.palmier.settingsSet({ agentPanelVisible: true })
  },

  attachAssetNames(names) {
    const state = get()
    // A media tile is not a clip, so its token rides the draft text alone (main forwards the
    // composer verbatim - the agent resolves the name against the library itself).
    let draft = state.draft
    for (const name of names) {
      const needsSpace = draft.length > 0 && !draft.endsWith(' ') && !draft.endsWith('\n')
      draft += `${needsSpace ? ' ' : ''}@${name} `
    }
    set({ draft, agentOpen: true })
    if (!state.agentOpen) void window.palmier.settingsSet({ agentPanelVisible: true })
  },

  clearMentions() {
    set({ mentions: [] })
  },

  setSettingsOpen(v, tab) {
    set({ settingsOpen: v, ...(v && tab ? { settingsTab: tab } : {}) })
  },

  setSettingsTab(tab) {
    set({ settingsTab: tab })
  },

  openSettingsMismatch(mismatch, place) {
    set({ settingsMismatch: mismatch, settingsMismatchPlace: place })
  },

  closeSettingsMismatch() {
    const place = get().settingsMismatchPlace
    set({ settingsMismatch: null, settingsMismatchPlace: null })
    place?.()
  },

  setExportOpen(v) {
    set({ exportOpen: v })
  },

  async refreshExports() {
    applyExportRows(await window.palmier.listExports())
  },

  applyExportJobs(jobs) {
    applyExportRows(jobs)
  },

  setMarkerSel(ids) {
    // Selecting markers clears the clip selection, as `beginMarkerDrag` does.
    // `beginMarkerDrag` also drops the timeline range.
    set({ markerSel: ids, selection: [], rangeSel: null })
  },

  toggleMarkerSel(id) {
    const cur = get().markerSel
    set({
      markerSel: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
      selection: [],
      rangeSel: null
    })
  },

  setMarkerEditor(id) {
    set({ markerEditorId: id })
  },

  async addMarker() {
    const state = get()
    const timeline = state.snapshot?.doc.timelines.find((t) => t.id === state.activeTimelineId)
      ?? state.snapshot?.doc.timelines[0]
    if (!timeline) return
    // `addTimelineMarkerAtSelection` — a valid timeline range becomes a range marker;
    // otherwise the marker lands on the playhead. The range clears after the create.
    const range = state.rangeSel
    const normalized = range
      ? { startFrame: Math.min(range.startFrame, range.endFrame), endFrame: Math.max(range.startFrame, range.endFrame) }
      : null
    const valid = normalized && normalized.endFrame > normalized.startFrame ? normalized : null
    // `nextMarkerName()`: "Marker 1", "Marker 2"… skipping names already in use.
    const used = new Set(timeline.markers.map((m) => m.name))
    let number = 1
    while (used.has(`Marker ${number}`)) number++
    const res = await state.run('manage_markers', {
      action: 'create',
      name: `Marker ${number}`,
      startFrame: valid ? valid.startFrame : Math.round(state.playhead),
      ...(valid ? { durationFrames: valid.endFrame - valid.startFrame } : {})
    })
    if (!res) return
    try {
      const receipt = JSON.parse(res.text) as { created?: { markerId?: string } }
      const id = receipt.created?.markerId
      if (id) {
        // The original clears clip selection and opens the editor right away.
        set({ markerSel: [id], selection: [], markerEditorId: id, rangeSel: null })
      }
    } catch {
      /* the receipt is not JSON only when the tool errored, which run() already reported */
    }
  },

  async addText() {
    const state = get()
    const timeline = state.snapshot?.doc.timelines.find((t) => t.id === state.activeTimelineId)
      ?? state.snapshot?.doc.timelines[0]
    if (!timeline) return
    const startFrame = Math.max(0, Math.round(state.playhead))
    // `Defaults.textDurationSeconds = 3`. No `trackIndex` → `add_texts` opens a fresh top
    // video track, which is the original's `insertTrack(at: 0, type: .video)`.
    const endFrame = startFrame + Math.max(1, Math.round(3 * timeline.fps))
    const res = await state.run('add_texts', { entries: [{ startFrame, endFrame, content: 'Text' }] })
    if (!res) return
    try {
      const receipt = JSON.parse(res.text) as { clips?: { clipId?: string }[] }
      const ids = (receipt.clips ?? []).map((c) => String(c.clipId ?? '')).filter(Boolean)
      // `selectedClipIds = [clipId]` — the Inspector lands on the new title.
      if (ids.length) set({ selection: ids })
    } catch {
      /* the receipt is not JSON only when the tool errored, which run() already reported */
    }
  },

  async deleteSelectedMarkers() {
    const state = get()
    if (!state.markerSel.length) return
    for (const markerId of [...state.markerSel]) {
      const res = await state.run('manage_markers', { action: 'delete', markerId })
      if (!res) return
    }
    set({ markerSel: [], markerEditorId: null })
  }
}))

// Dev aid (`PALMIER_SHOT=1`): expose the store so main can stage UI states — an
// open Inspector selection, the marker editor — before capturing a screenshot.
// Vite replaces `import.meta.env.DEV` with `false` in the production bundle.
if (import.meta.env.DEV) {
  ;(window as unknown as { __palmierStore?: typeof useStore }).__palmierStore = useStore
}

// --------------------------------------------------------------------------
// derived selectors
// --------------------------------------------------------------------------

export function useDoc(): ProjectFile | null {
  return useStore((s) => s.snapshot?.doc ?? null)
}

export function useManifest(): MediaManifest | null {
  return useStore((s) => s.snapshot?.manifest ?? null)
}

export function useTimeline(): Timeline | null {
  return useStore((s) => {
    const snap = s.snapshot
    if (!snap) return null
    return snap.doc.timelines.find((t) => t.id === s.activeTimelineId) ?? snap.doc.timelines[0] ?? null
  })
}

/**
 * `Timeline.displayFrames` from the Swift model: the authored end of the timeline —
 * last clip end, extended by any marker — with **no** artificial tail. Keeping this
 * equal to `get_timeline`'s `totalFrames` means the UI, the MCP view and the exporter
 * all agree on where the timeline stops.
 */
export function timelineFrames(timeline: Timeline | null): number {
  if (!timeline) return 0
  let last = 0
  for (const track of timeline.tracks) for (const clip of track.clips) last = Math.max(last, clipEnd(clip))
  for (const marker of timeline.markers) {
    last = Math.max(last, marker.startFrame + Math.max(1, marker.durationFrames))
  }
  return Math.max(last, 0)
}

/**
 * `EditorViewModel.minZoomScale` — never let a frame fall under 8 px wide, clamped to
 * `Zoom.min` 0.05 … `Zoom.max` 40. The zoom buttons and the slider both floor against it.
 * One deviation: Swift returns `Zoom.max` when the timeline has no content, which pins a
 * fresh project's slider hard right and disables zoom out; this port keeps the ordinary
 * floor there so the controls stay usable (documented in the README).
 */
export function minZoomScale(state: AppState): number {
  const doc = state.snapshot?.doc
  const timeline = doc
    ? doc.timelines.find((t) => t.id === state.activeTimelineId) ?? doc.timelines[0]
    : null
  const frames = timelineFrames(timeline)
  if (frames <= 0) return 0.05
  return Math.max(0.05, Math.min(40, 8 / frames))
}

export function findClipIn(timeline: Timeline | null, clipId: string): Clip | null {
  if (!timeline) return null
  for (const track of timeline.tracks) {
    const clip = track.clips.find((c) => c.id === clipId)
    if (clip) return clip
  }
  return null
}

export function clipTrackIndex(timeline: Timeline | null, clipId: string): number {
  if (!timeline) return -1
  return timeline.tracks.findIndex((t) => t.clips.some((c) => c.id === clipId))
}
