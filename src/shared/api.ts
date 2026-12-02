/**
 * The renderer ⇄ main contract, shared by the preload script and the UI so both
 * sides agree on one type. It deliberately mirrors the MCP surface: anything the
 * UI can change goes through `invokeTool`, which lands in the same `executeTool`
 * dispatcher the MCP server uses.
 */
import type { ProjectFile, MediaManifest, Clip, ProjectSettingsPlacementCheck } from './model'
import type { AgentEvent, AgentStateView } from './agent'
import type { AgentProvider, ReasoningEffort } from './agent-settings'
import type { LanguageId, LanguageSelection } from './languages'
import type {
  SkillsStateView, SkillCreateResult, SkillActionResult, SkillCopyResult, SkillExternalAgentId
} from './skills'

export interface DocSnapshot {
  doc: ProjectFile
  manifest: MediaManifest
  projectPath: string | null
  projectName: string
  revision: number
  dirty: boolean
  canUndo: boolean
  canRedo: boolean
  undoActionName: string | null
  redoActionName: string | null
  highlightClipIds: string[]
  highlightRange: { startFrame: number; endFrame: number } | null
}

export interface ToolResult {
  text: string
  isError?: boolean
  structuredContent?: unknown
}

export interface FrameRequest {
  requestId: string
  timelineId: string
  frame: number
  width?: number
  height?: number
  grid?: boolean
  scale?: number
  includeText?: boolean
  /** Render only this clip's layer (graded + cropped), scaled to fit the output. */
  clipId?: string
}

/**
 * One text raster request for the exporter — the renderer's own `rasterizeText`
 * output (natural text box, transparent) at a project frame. The export graph scales
 * the PNG into the clip's transform rect, so the file keeps the preview's real font,
 * wrapping, tracking, shadow and background instead of approximating them with drawtext.
 */
export interface TextLayerRequest {
  requestId: string
  timelineId: string
  clipId: string
  /** Timeline frame; the renderer subtracts `clip.startFrame` for the raster. */
  frame: number
}

export interface TextLayerResult {
  requestId: string
  /** Transparent PNG data URL. */
  dataUrl?: string
  width?: number
  height?: number
  /**
   * Set when the renderer pre-warped a tilted clip. The PNG already carries X/Y tilt,
   * Z rotation and flips; this is its bounding box normalized to the timeline canvas,
   * so the exporter overlays it 1:1 instead of scaling/rotating the natural box.
   */
  warped?: { x: number; y: number; w: number; h: number }
  error?: string
}

export interface AppPaths {
  storageDir: string
  documentsDir: string
  /** Where `export_project` writes when no path is given (the original's `~/Downloads`). */
  downloadsDir: string
}

/**
 * One row of the Export sheet's queue: the same projection `manage_exports { action:
 * 'list' }` returns (`jobId`, `filename`, `path`, `status`, `progress` 0–100, `error`,
 * `warnings`, `queuePosition`) plus `createdAt` and `source`, which `ExportView` reads
 * straight off `ExportJob` in-process on macOS.
 */
export interface ExportJobRow {
  jobId: string
  filename: string
  path: string
  status: string
  progress: number
  /** enqueue time in ms */
  createdAt?: number
  /** who queued it — main notifies `agent` jobs, the sheet announces `manual` ones. */
  source?: 'agent' | 'manual'
  queuePosition?: number
  error?: string
  warnings?: string[]
}

/** `ExportView.computePalmierSummary` — the Palmier Project destination's size estimate. */
export interface PalmierSummary {
  /** external files the package has to copy in */
  collect: number
  /** referenced files missing on disk (they get skipped) */
  missing: number
  /** bytes on disk for everything that resolves */
  bytes: number
}

/** `Extract Audio` outcome - on success the freshly written `.m4a` and its asset name. */
export type ExtractAudioResult =
  | { ok: true; path: string; name: string }
  | { ok: false; error: string }

/**
 * `Create Matte` outcome - on success the `.png` the renderer drew, written under
 * `<storage>/mattes` so the ordinary `import_media` tool can bring it into the library.
 */
export type MatteResult = { ok: true; path: string } | { ok: false; error: string }

/**
 * One parsed subtitle cue for the subtitle preview tab — `SubtitlePreviewView`'s
 * `SubtitleCue` (index, timing in source seconds, text). Parsed in main by the same
 * `parseSubtitles` the caption tools use, so SRT and WebVTT read identically.
 */
export interface MediaCue {
  index: number
  startSeconds: number
  endSeconds: number
  text: string
}

/**
 * Timeline clip waveform — `MediaVisualCache`'s audio half, pulled lazily per media
 * file: a dense peak envelope plus whole-file dead-air runs (the renderer windows
 * them per clip, so a trim drag never round-trips).
 */
export interface WaveformData {
  /** Peak envelope rounded to 3dp: 0 = loudest, 1 = silent (≤ −50 dB). */
  samples: number[]
  /** Per-channel metering envelopes, same normalization as `samples`: the audio
   *  meter's L and R peaks (`samples` is their mono mix, for drawing). */
  samplesL: number[]
  samplesR: number[]
  /** Seconds the envelope spans (the whole file). */
  durationSec: number
  /** Removable (dead-air) runs in whole-file source seconds, cell aligned. */
  deadAir: Array<[number, number]>
  /** The renderer's edge snap (`cellCount(speechPaddingSeconds)`), in seconds. */
  edgePadSec: number
}

/**
 * One scrub-audio PCM window — `media:audioWindow` answers with raw 48 kHz stereo
 * s16 samples for `[startSec, startSec + seconds)` (`ScrubAudioEngine`'s random-access
 * reads), `{ noAudio: true }` when the file has no audio stream at all, and `null`
 * on a transient decode failure (the caller retries after a one-second backoff).
 */
export type AudioWindowResult = { samples: Int16Array } | { noAudio: true }

/**
 * One voice-denoise bake — `media:denoiseBake` answers with the wet file to play
 * (cached hit or a fresh `afftdn` bake) or `null` on failure (no audio track,
 * ffmpeg error). The renderer memoizes the outcome per mediaRef like
 * `EditorViewModel.denoiseBaked/denoiseFailed`; the MCP surface stays at 50 tools.
 */
export interface DenoiseBakeResult {
  path: string
  /** True when the cache already had this bake (no ffmpeg run). */
  cached: boolean
}

/** One clip snapshot in the renderer's clipboard (`ClipClipboardEntry` in Swift). */
export interface ClipboardClip {
  /** frozen copy of the clip as it looked when Copy ran */
  clip: Clip
  /** destination track = the paste click's track index + this offset */
  trackOffset: number
  /** destination frame = the paste click's frame + this offset */
  frameOffset: number
}

/** `Paste Clips` outcome — the clones created, plus any nest the paste refused. */
export type PasteClipsResult =
  | { ok: true; clipIds: string[]; skipped: string[] }
  | { ok: false; error: string }

/** `Set Track Height` outcome — the height the timeline kept (clamped `TrackSize` 32…200). */
export type SetTrackHeightResult = { ok: true; height: number } | { ok: false; error: string }

/** `Duplicate Clip` outcome - the clones created by an Option+drag landing. */
export type DuplicateClipsResult =
  | { ok: true; clipIds: string[] }
  | { ok: false; error: string }

/**
 * `Ripple Trim` outcome - the resized clips, the shifted-follower count and (on a
 * clamped shrink) the sync-locked obstacle (`RippleTrimPlan.blockedAtFrame`).
 */
export type RippleTrimResult =
  | {
      ok: true
      durationDelta: number
      blockedAtFrame?: number
      resizedClipIds: string[]
      shiftedClips: number
    }
  | { ok: false; error: string }

/**
 * Timeline tab-strip ops — `EditorViewModel+Timelines`' `closeTimelineTab`,
 * `closeOtherTimelineTabs`, `closeOtherTimelineTabs(keeping:)` with nothing left to keep,
 * and "Show All Tabs". UI-only like `setTrackHeight` (the original's MCP exposes no
 * timeline-tab tool either), so the tool surface stays at 50.
 */
export type TimelineTabOp = 'close' | 'closeOthers' | 'closeAll' | 'openAll'

/** Outcome of a tab op: the open-tab list as main now has it, or the reason it refused. */
export type TimelineTabsResult = { ok: true; openTimelineIds: string[]; activeTimelineId: string | null } | { ok: false; error: string }

/** Settings as the UI sees them — API keys are masked hints, never plaintext. */
/**
 * `LayoutPreset` — `WorkspaceLayout.swift`'s three workspace arrangements, switched from
 * `View ▸ Layout` (⌘1/2/3). The port renders each as a different flex tree; the original
 * rebuilds its split-view controller for the same three cases.
 */
export type LayoutPreset = 'default' | 'media' | 'vertical'

/**
 * `TimelineClipColor` — the fill each clip kind draws in the timeline
 * (`TimelineClipColors.swift`, shown in Settings ▸ Appearance ▸ Timeline colors).
 * The original has a sixth kind, `animation` (Lottie clips); this build imports no
 * Lottie/animation clips, so the row that customizes them would change nothing and is
 * left out. Generated captions ride `text` — the port's `.type-text, .type-caption`
 * rule is one fill for both, the way the original's subtitle clips share the text fill.
 */
export const TIMELINE_CLIP_COLOR_KINDS = ['video', 'audio', 'image', 'text', 'sequence'] as const
export type TimelineClipColorKind = (typeof TIMELINE_CLIP_COLOR_KINDS)[number]

/** `EditorViewModel.FocusedPanel` — which panel a pointer press names and `` ` `` maximizes. */
export type PanelId = 'media' | 'preview' | 'inspector' | 'timeline' | 'agent'

/**
 * Split positions the workspace keeps, named for the divider that sets them. The original
 * stores AppKit's `NSSplitView Subview Frames <autosave>` frames and reads them back with
 * `setPosition(_:ofDividerAt:)`, so each key below names the port's divider and the
 * original's autosave name and index (`EditorView.buildLayout` / `SplitAutosave`):
 *
 * | key                 | original divider                                   | default |
 * |---------------------|----------------------------------------------------|---------|
 * | `agent`             | `editor.root` 0 (agent is split item 0)            | 300 px, inside 240–640 |
 * | `default.timeline`  | `editor.default.preset` 0                          | 35% of the editor height |
 * | `default.media`     | `editor.default.h` 0                               | `Layout.mediaPanelDefault` (500) |
 * | `default.inspector` | `editor.default.h` 1                               | `Layout.inspectorDefault` (340) |
 * | `media.left`        | `editor.media.preset` 0                            | 30% of the editor width |
 * | `media.timeline`    | `editor.media.right` 0                             | 45% of the editor height |
 * | `media.inspector`   | `editor.media.top` 0                               | 340 |
 * | `vertical.left`     | `editor.vertical.preset` 0                         | 50% of the editor width |
 * | `vertical.timeline` | `editor.vertical.left` 0                           | 45% of the editor height |
 * | `vertical.media`    | `editor.vertical.top` 0                            | 500 |
 *
 * Values are px — the size of the panel each divider sets. AppKit records a trailing
 * panel's divider as an offset from the leading edge instead, which is the same number
 * read from the other side. A missing key means "never saved", so that divider takes its
 * default (`EditorView.positionIfUnsaved`).
 */
export const SPLIT_KEYS = [
  'default.media',
  'default.inspector',
  'default.timeline',
  'media.left',
  'media.inspector',
  'media.timeline',
  'vertical.left',
  'vertical.media',
  'vertical.timeline',
  'agent'
] as const

export type SplitKey = (typeof SPLIT_KEYS)[number]

export interface SettingsView {
  provider: AgentProvider
  model: string
  reasoningEffort: ReasoningEffort
  anthropic: { baseUrl: string; keyHint: string }
  openai: { baseUrl: string; keyHint: string }
  /**
   * `EditorViewModel.rippleTimelineMarkers` — a UserDefaults-backed preference in the
   * original, so it lives beside the agent settings here even though its control sits in
   * the toolbar and the Edit menu rather than in Settings.
   */
  rippleTimelineMarkers: boolean
  /** `WorkspaceLayoutStore.selection` — UserDefaults's `layoutPreset`. */
  layoutPreset: LayoutPreset
  /**
   * Panel visibility — all three are UserDefaults-backed in the original
   * (`mediaPanelVisible` / `inspectorPanelVisible` / `agentPanelVisible`).
   */
  mediaPanelVisible: boolean
  inspectorPanelVisible: boolean
  agentPanelVisible: boolean
  /**
   * Split positions — AppKit's `NSSplitView Subview Frames <name>` autosave, which has no
   * public query API in the original. Keys are the port's name for each divider (documented
   * beside `SPLIT_KEYS`); values are px, the unit `setPosition(_:ofDividerAt:)` takes. A
   * missing key means "unsaved", so that divider falls back to the original's default
   * position — `EditorView.positionIfUnsaved`.
   */
  layoutSizes: Record<string, number>
  /**
   * `TimelineClipColorPalette` — per-kind fill overrides (UserDefaults's
   * `timelineClipColor.<kind>` arrays, kept as hex here). Only overrides are stored:
   * a missing kind means "use the default", which is also what makes Reset All a
   * `hasOverrides`-style check (`Object.keys(...).length > 0`).
   */
  timelineClipColors: Partial<Record<TimelineClipColorKind, string>>
  /** `MCPService.isEnabledPreference` — UserDefaults's `io.palmier.pro.mcp.enabled` (default true). */
  mcpEnabled: boolean
  /**
   * `io.palmier.pro.notifications.enabled` (default true) — gates the system
   * notification posted for a finished agent export (`AppNotifications`; generation
   * notifications don't apply here because generation is an honest stub).
   */
  notificationsEnabled: boolean
  /**
   * UI language — UserDefaults's `appLanguage` (`AppLanguage.defaultsKey`):
   * `'system'` or one of the 28 shipped `.lproj` identifiers.
   */
  language: LanguageSelection
  /**
   * `language` resolved against the OS locale *now* — what selecting it would
   * render (the original's `AppLocalization` computes the same pair for
   * `requiresRestart`).
   */
  selectedLanguage: LanguageId
  /**
   * `AppLocalization.activeIdentifier` — the language THIS window booted with.
   * It stays frozen until the window reloads, so `selectedLanguage !== activeLanguage`
   * is the original's `requiresRestart`: the Settings ▸ General restart row.
   */
  activeLanguage: LanguageId
}

/**
 * Patch for `settingsSet`. On key fields: `null`/absent = leave unchanged,
 * `''` = clear. `baseUrl` applies to `baseUrlProvider` (default: active provider).
 */
export interface SettingsPatch {
  provider?: AgentProvider
  model?: string
  reasoningEffort?: ReasoningEffort
  baseUrl?: string
  baseUrlProvider?: AgentProvider
  anthropicApiKey?: string | null
  openaiApiKey?: string | null
  rippleTimelineMarkers?: boolean
  layoutPreset?: LayoutPreset
  mediaPanelVisible?: boolean
  inspectorPanelVisible?: boolean
  agentPanelVisible?: boolean
  /** Replaces the whole split-frame record (the workspace pushes it once per drag). */
  layoutSizes?: Record<string, number>
  /** Replaces the whole override map — send `{}` to Reset All. */
  timelineClipColors?: Partial<Record<TimelineClipColorKind, string>>
  /** Persisted only; the MCP server start/stop rides `mcpSetEnabled`. */
  mcpEnabled?: boolean
  /** `io.palmier.pro.notifications.enabled` — applied at post time, no restart needed. */
  notificationsEnabled?: boolean
  /** `appLanguage` — `'system'` or a shipped identifier; validated, unknown values ignored. */
  language?: LanguageSelection
}

/**
 * What the application menu needs to know to enable/disable and check its items —
 * the renderer owns selection and clipboard state, main owns the undo stacks, so
 * each side reports what only it can see.
 */
export interface MenuState {
  canUndo: boolean
  canRedo: boolean
  hasSelection: boolean
  canPaste: boolean
  rippleTimelineMarkers: boolean
  /** View menu checkmarks — the three panel toggles and the `Layout ▸` radio group. */
  mediaPanelVisible: boolean
  inspectorPanelVisible: boolean
  agentPanelVisible: boolean
  layoutPreset: LayoutPreset
  /**
   * `View ▸ Maximize Focused Panel`: `checked` while a panel fills the workspace,
   * `enabled` whenever a panel other than the agent column can be named.
   */
  focusedPanel: PanelId | null
  maximizedPanel: PanelId | null
}

/** Result of a project lifecycle command (`File` menu). */
export interface ProjectActionResult {
  ok: boolean
  error?: string
  name?: string
  path?: string
}

/** Settings ▸ Storage — cache size report (`ByteCountFormatter`'s input, in bytes). */
export interface StorageInfo {
  path: string
  bytes: number
}

/** Settings ▸ Agent ▸ Integrations — MCP listener state + the address it serves. */
export interface McpStatus {
  running: boolean
  port: number
}

/**
 * What the application menu can fire. The menu lives in the main process but every one
 * of these executes in the renderer through `runAction`, next to the toolbar button and
 * the key that does the same job — one code path per command, no drift between them.
 *
 * Deliberately absent: the `Help` menu's own items (they name no action — they open the
 * Help window over IPC) and anything the original routes through a focus state this build
 * still has no model for (the media panel's selection, the timeline's range).
 */
export type MenuActionId =
  | 'settings'
  | 'quit'
  | 'newProject'
  | 'newFolder'
  | 'openProject'
  | 'save'
  | 'saveAs'
  | 'importMedia'
  | 'export'
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'selectForwardTrack'
  | 'selectForwardAll'
  | 'splitAtPlayhead'
  | 'trimStart'
  | 'trimEnd'
  | 'delete'
  | 'rippleDelete'
  | 'toggleRippleMarkers'
  /** `EditorActions.toggleMediaPanel` — `View ▸ Media Panel` (⌘0). */
  | 'toggleMediaPanel'
  /** `EditorActions.toggleInspectorPanel` — `View ▸ Inspector Panel` (⌥⌘0). */
  | 'toggleInspectorPanel'
  /** `EditorActions.toggleAgentPanel` — `View ▸ Agent Panel` (⌥⌘A). */
  | 'toggleAgentPanel'
  /** `EditorWindowController.toggleMaximizePanelAction` — `View ▸ Maximize Focused Panel` (`). */
  | 'maximizePanel'
  /** `EditorActions.setLayoutDefault` — `View ▸ Layout ▸ Default` (⌘1). */
  | 'layoutDefault'
  /** `EditorActions.setLayoutMedia` — `View ▸ Layout ▸ Media` (⌘2). */
  | 'layoutMedia'
  /** `EditorActions.setLayoutVertical` — `View ▸ Layout ▸ Vertical` (⌘3). */
  | 'layoutVertical'
  /** `NSWindow.toggleFullScreen` — `View ▸ Enter Full Screen` (⌘F); main runs it. */
  | 'fullScreen'

/** The Help window's two panes (`HelpTab` in Swift): `ShortcutsPane` and `MCPInstructionsPane`. */
export type HelpTab = 'shortcuts' | 'mcp'

/**
 * One card in the Home window's grid — `ProjectRegistry.ProjectEntry` as `MyProjectsSection`
 * reads it: the registry row itself plus what the card has to draw (a missing package gets
 * the "File missing" overlay, the live project is the one already open).
 */
export interface HomeProjectEntry {
  id: string
  name: string
  path: string
  createdDate: string
  lastOpenedDate: string
  /** The package is still reachable on disk. */
  accessible: boolean
  /** The package carries `thumbnail.jpg` (backfilled on list when it predates the feature). */
  hasThumbnail: boolean
  /** This session's open project. */
  isOpen: boolean
}

/**
 * Home ▸ delete (`ProjectDeletionResult`): what made it to the Recycle Bin and what didn't.
 * The original reports its failures as a joined sentence; this keeps them as rows so the
 * dialog can name each project that is still there.
 */
export interface HomeDeleteResult {
  deleted: string[]
  failed: { name: string; error: string }[]
}

/**
 * The application menu prints its accelerator inside the label (`Save  Ctrl+S`) instead of
 * handing it to Electron, so the renderer stays the only place a key is interpreted (the
 * Wave 2 design — a real accelerator and a renderer key would both fire). The Help window
 * is a second renderer with no store of its own, so for it those printed hints become a
 * lookup table: it sends the chord it saw, main finds the same item and forwards it to the
 * editor exactly as a menu click would.
 */
export function chordFromLabel(label: string): string | null {
  const i = label.lastIndexOf('  ')
  if (i < 0) return null
  const parts = label
    .slice(i + 2)
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return null
  const key = parts.pop()
  // One key token: `Ctrl+Shift+N`, `A`, `Shift+Delete`, `Ctrl+,` … never a sentence.
  if (!key || key.length > 10 || parts.some((p) => !['Ctrl', 'Shift', 'Alt'].includes(p))) return null
  return chordTokens(parts, key)
}

/** The same shape, from a Help-window keydown (`chordFromLabel`'s other half). */
export function chordFromEvent(e: { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; key: string }): string | null {
  const key = e.key
  if (!key) return null
  return chordTokens(
    [e.ctrlKey ? 'Ctrl' : '', e.shiftKey ? 'Shift' : '', e.altKey ? 'Alt' : ''].filter(Boolean),
    key
  )
}

function chordTokens(mods: string[], key: string): string {
  const lower = key.toLowerCase()
  // Two spellings that must find one item: Shift makes `?` out of `/`, and the menu says
  // Delete where the key says Backspace.
  const norm = lower === '?' ? '/' : lower === 'backspace' ? 'delete' : lower
  return [...mods.map((m) => m.toLowerCase()), norm].join('+')
}

export interface PalmierApi {
  getDoc(): Promise<DocSnapshot>
  /** Walk the shared undo history. The MCP only exposes `undo`; redo is UI-only. */
  undo(): Promise<{ done: boolean; action: string | null }>
  redo(): Promise<{ done: boolean; action: string | null }>
  onDocChanged(cb: (snapshot: DocSnapshot) => void): () => void
  invokeTool(name: string, args: Record<string, unknown>): Promise<ToolResult>
  onRenderFrame(cb: (request: FrameRequest) => void): () => void
  sendFrameResult(payload: { requestId: string; dataUrl?: string; error?: string }): void
  /** Tells main this window can serve frame/text raster requests (the editor App mounted). */
  rendererReady(): void
  onRenderTextLayer(cb: (request: TextLayerRequest) => void): () => void
  sendTextLayerResult(payload: TextLayerResult): void
  openFiles(options?: Record<string, unknown>): Promise<string[]>
  openDirectory(options?: Record<string, unknown>): Promise<string[]>
  saveFile(options?: Record<string, unknown>): Promise<string | null>
  appPaths(): Promise<AppPaths>
  openPath(target: string): Promise<string>
  showItem(target: string): Promise<boolean>
  exists(target: string): Promise<boolean>
  /** Resolves a manifest media id to a `palmier://` URL the renderer can play. */
  mediaUrl(mediaRef: string): Promise<string | null>
  mediaPath(mediaRef: string): Promise<string | null>
  /**
   * Subtitle preview tab: `SubtitleFileParser.parseFile(at:)` — the parsed cue list,
   * or null when the asset/file cannot be read. UI-only; the MCP surface is unchanged.
   */
  mediaCues(mediaRef: string): Promise<MediaCue[] | null>
  /** Timeline clip waveform: envelope + dead-air runs for a media file, or null when it has no decodable audio. */
  waveformData(mediaRef: string): Promise<WaveformData | null>
  /** Scrub audio: a 48 kHz stereo PCM window for `media:audioWindow` (see `AudioWindowResult`). `denoised` reads the cached denoise bake instead of the source. */
  audioWindow(mediaRef: string, startSec: number, seconds: number, denoised?: boolean): Promise<AudioWindowResult | null>
  /** Voice denoise: the baked wet file for a media (`media:denoiseBake`, see `DenoiseBakeResult`). */
  denoiseBake(mediaRef: string): Promise<DenoiseBakeResult | null>
  /**
   * Absolute path of a dragged-in file (`webUtils.getPathForFile`). Not IPC — the answer
   * is in the File object itself, so it is synchronous; '' means the payload has no path.
   */
  getPathForFile(file: File): string
  /** Media panel: `Extract Audio` - ffmpeg writes the asset's audio track to a new file. */
  extractAudio(mediaRef: string): Promise<ExtractAudioResult>
  /** Media panel ⋯ menu: `Create Matte` - the renderer's canvas PNG, written to disk. */
  createMatte(pngB64: string): Promise<MatteResult>
  /** Timeline: `Paste Clips` — the renderer clipboard lands here (UI-only, one undo step). */
  pasteClips(payload: { entries: ClipboardClip[]; atTrack: number; atFrame: number }): Promise<PasteClipsResult>
  /** Timeline: Option+drag duplicate - clone one clip at a drop target (UI-only, one undo step). */
  duplicateClips(payload: { clipId: string; toTrack: number; toFrame: number }): Promise<DuplicateClipsResult>
  /**
   * Timeline: Shift+drag a trim edge - ripple trim (UI-only like duplicate; the
   * original exposes no MCP tool for it either). One "Ripple Trim" undo step.
   */
  rippleTrim(payload: {
    clipId: string
    edge: 'left' | 'right'
    deltaFrames: number
    propagateToLinked?: boolean
  }): Promise<RippleTrimResult>
  /**
   * Timeline: drag a track header's bottom edge — `setTrackHeight(trackIndex:height:)`.
   * UI-only like the original (`manage_tracks` carries no `displayHeight` there either),
   * so it rides its own channel and the tool surface stays at 50.
   */
  setTrackHeight(payload: { trackId: string; height: number }): Promise<SetTrackHeightResult>
  /** Timeline tab strip: close / close others / close all / show all open tabs. */
  timelineTabs(payload: { op: TimelineTabOp; timelineId?: string }): Promise<TimelineTabsResult>
  /**
   * Per-timeline playhead / zoom / horizontal scroll (`ProjectFile.viewStates`).
   * UI-only, like `timelineTabs`; the tool surface stays at 50.
   */
  viewStateSet(payload: {
    timelineId: string
    playheadFrame?: number
    zoom?: number
    scrollX?: number
  }): Promise<void>
  /** Export sheet: drop finished queue rows (one `jobId`, or all when omitted). */
  clearFinishedExports(jobId?: string | null): Promise<number>
  /** Export sheet: Palmier Project size estimate (`computePalmierSummary`). */
  exportSummary(): Promise<PalmierSummary>
  /** Export sheet: one pull of the queue (the live feed is `onExportJobs`). */
  listExports(): Promise<ExportJobRow[]>
  /** Main pushes the whole queue on every change; returns the unsubscribe. */
  onExportJobs(cb: (jobs: ExportJobRow[]) => void): () => void
  /** Settings (agent provider/model/keys) — see `SettingsPatch` semantics. */
  settingsGet(): Promise<SettingsView>
  settingsSet(patch: SettingsPatch): Promise<SettingsView>
  /** In-app Agent chat: state, session management, the send/cancel entry points. */
  agentGetState(): Promise<AgentStateView>
  agentNewSession(): Promise<void>
  agentSelectSession(id: string): Promise<void>
  agentDeleteSession(id: string): Promise<void>
  agentSend(text: string): Promise<void>
  agentCancel(): Promise<void>
  onAgentEvent(cb: (event: AgentEvent) => void): () => void
  /**
   * Application menu (`Menu.setApplicationMenu`) → renderer. Main runs the items that
   * belong in the main process (About, Quit) itself and forwards the rest here, where
   * `runAction` executes them — same entry points the toolbar and the keys use.
   */
  onMenuAction(cb: (id: string) => void): () => void
  /** Enablement + checkmarks for the menu, pushed whenever selection/clipboard change. */
  menuState(state: MenuState): void
  /** `File ▸ New` — a fresh package in the Palmier Pro folder (see `manage_projects`). */
  projectNew(name?: string): Promise<ProjectActionResult>
  /** `File ▸ Open…` — the folder picker's `.palmier` package. */
  projectOpen(path: string): Promise<ProjectActionResult>
  /** `File ▸ Save` — flush now (no path means Save As decides where it lands). */
  projectSave(): Promise<ProjectActionResult>
  /** `File ▸ Save As…` — copy the package to `path`, then make it the live project. */
  projectSaveAs(path: string): Promise<ProjectActionResult>
  /**
   * The pre-placement settings gate (`project:placementCheck`) the renderer asks before a
   * *user* adds media to the timeline — `mismatch` raises the Clip Settings Mismatch sheet
   * before the deferred `add_clips`; a silent `proceed` may have adopted the first clip's
   * settings. Agent-driven `add_clips` never comes through here (as in the original).
   */
  placementCheck(mediaRefs: string[]): Promise<ProjectSettingsPlacementCheck>
  /** `Quit Palmier Pro` — the renderer handles Ctrl+Q, main handles the menu item. */
  quit(): void
  /** `NSWindow.toggleFullScreen` — `View ▸ Enter Full Screen` (⌘F) and its key. */
  fullScreen(): void
  /**
   * `AppDelegate.restart()` (Settings ▸ General, after a language pick) — the original
   * relaunches the whole app so the menu bar and every window come back in the new
   * language together; the port reloads every live window instead, which re-runs each
   * preload's `i18n:lang` fetch (and that rebuilds the menu in main).
   */
  reloadWindows(): void
  /**
   * The Help window (`HelpWindowController`) — raise the one Help window and choose which
   * pane it shows, exactly as the controller swaps its `rootView`. Both the editor's
   * Ctrl+Shift+/ and the `Help ▸ …` menu items go through here.
   */
  openHelp(tab?: HelpTab): Promise<boolean>
  /** Main → the Help window: a `Help ▸ …` item clicked while the window is already open. */
  onHelpShow(cb: (tab: HelpTab) => void): () => void
  /**
   * The Help window → main: a menu chord it saw pressed (it has no store of its own, so it
   * forwards instead of acting). Resolves with the action id main ran, or null when no live
   * menu item claims that chord.
   */
  helpKey(chord: string): Promise<string | null>

  // ---- Home window (`HomeWindowController`) — the project browser the app opens to
  /** The registry's projects, newest first — the grid's data and `ProjectEntry` for a card. */
  homeList(): Promise<HomeProjectEntry[]>
  /** A card double-clicked: `manage_project open`, then the editor window comes forward. */
  homeOpen(path: string): Promise<ProjectActionResult>
  /** Home ▸ New Project — `NSSavePanel` in the Palmier Pro folder; the package lands where the user picked (`null` = the panel was cancelled). */
  homeNew(): Promise<ProjectActionResult | null>
  /** Home ▸ Open Project — `NSOpenPanel` filtered to `.palmier` packages (`null` = cancelled). */
  homeOpenDialog(): Promise<ProjectActionResult | null>
  /** Card context menu ▸ Remove from Recents — the registry row goes, the package stays. */
  homeRemove(path: string): Promise<HomeProjectEntry[]>
  /** Card trash / Delete N — the packages go to the Recycle Bin, then out of the registry. */
  homeDelete(paths: string[]): Promise<HomeDeleteResult>
  /** Card context menu ▸ Reveal in Explorer (`NSWorkspace.activateFileViewerSelecting`). */
  homeReveal(path: string): Promise<string>
  /** Home ▸ Settings… — the port keeps settings inside the editor, so the editor comes up first. */
  homeSettings(): Promise<boolean>
  /** Main → Home: an already-open Home window is raised again and its grid may be stale. */
  onHomeShow(cb: () => void): () => void
  /** Main → Home: one or more packages wrote `thumbnail.jpg`; the grid re-lists. */
  onHomeThumbs(cb: () => void): () => void
  /** Open a URL with the OS (`shell.openExternal`) — '' means it launched. */
  openExternal(url: string): Promise<string>
  /**
   * Settings ▸ Storage: the temporary-file folders the port actually keeps on disk
   * (`transcripts`, `export-tmp`) — total bytes plus the storage root for display.
   * Playback/thumbnail caches are computed live here, so unlike the original's
   * `DiskCache` there is nothing else to count.
   */
  storageInfo(): Promise<StorageInfo>
  /** Settings ▸ Storage ▸ Clear cache — drops those folders (they rebuild on demand). */
  storageClearCache(): Promise<StorageInfo>
  /** Settings ▸ Agent ▸ Integrations: is this instance's MCP listener up? */
  mcpStatus(): Promise<McpStatus>
  /**
   * Settings ▸ Agent ▸ Integrations — `AppState.setMCPEnabled`: persists
   * `mcpEnabled` and starts/stops the server to match.
   */
  mcpSetEnabled(enabled: boolean): Promise<McpStatus>
  /**
   * Settings ▸ Skills — `SkillStore` + `SkillCatalog` views. `skillsState` re-reads
   * the folder; `skillsSync` also refreshes the community catalog and runs the
   * launch-sync auto-installs (the original's `syncSkills`).
   */
  skillsState(): Promise<SkillsStateView>
  skillsSync(): Promise<SkillsStateView>
  /** The raw SKILL.md document for the detail sheet's edit mode. */
  skillsRead(id: string): Promise<string>
  /** Draft ▸ Save — `SkillStore.createSkill`; returns the generated id. */
  skillsCreate(raw: string): Promise<SkillCreateResult>
  /** Detail sheet save — validates the whole document before writing. */
  skillsSave(id: string, raw: string): Promise<SkillActionResult>
  /** Title rename — updates only the `name` frontmatter field. */
  skillsRename(id: string, name: string): Promise<SkillActionResult>
  /** Delete confirmation — removes the folder and suppresses the id in the ledger. */
  skillsDelete(id: string): Promise<SkillActionResult>
  /** Row Install/Update — installs or updates from the community catalog. */
  skillsInstall(id: string): Promise<SkillActionResult>
  skillsOpenFolder(): Promise<void>
  skillsReveal(id: string): Promise<void>
  /** Detail sheet ▸ Add to External Agent — copies under the `palmier-` prefix. */
  skillsCopyToAgent(id: string, agent: SkillExternalAgentId): Promise<SkillCopyResult>
  /**
   * The active UI language for this window's load — the preload fetches it with one
   * sync IPC before the bundle evaluates, so `i18n.t()` can be synchronous and static
   * (changing the language takes effect on the Settings ▸ General restart reload,
   * exactly like the original's relaunch).
   */
  uiLang: LanguageId
  platform: string
}
