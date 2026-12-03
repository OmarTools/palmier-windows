/**
 * App shell — layout, global shortcuts, the application-menu bridge, the MCP frame
 * bridge, and toasts.
 */
import { useEffect, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { Toolbar } from './Toolbar'
import { TimelineTabBar } from './TimelineTabBar'
import { MediaPanel } from './MediaPanel'
import { Preview } from './Preview'
import { TimelinePanel } from './Timeline'
import { Inspector } from './Inspector'
import { AgentPanel } from './AgentPanel'
import { SettingsDialog } from './SettingsDialog'
import { SettingsMismatchDialog } from './SettingsMismatchDialog'
import { ExportDialog } from './ExportDialog'
import { useStore } from './store'
import { runAction } from './actions'
import { dispatchMediaPanelCommand } from './mediaPanelKeys'
import { clipboardEmpty } from './clipClipboard'
import { compositeInto, transformAt } from './compositor'
import { rasterizeText } from './text'
import { warpTextRaster } from './tilt'
import { TIMELINE_CLIP_COLOR_KINDS } from '@shared/api'
import type { LayoutPreset, PanelId, SplitKey } from '@shared/api'

function useFrameBridge(): void {
  useEffect(() => {
    window.palmier.rendererReady()
    const off = window.palmier.onRenderFrame((request) => {
      void (async () => {
        try {
          const doc = useStore.getState().snapshot?.doc
          if (!doc) throw new Error('No document is open')
          const timeline = doc.timelines.find((t) => t.id === request.timelineId) ?? doc.timelines[0]
          if (!timeline) throw new Error('Timeline not found')
          const outW = Math.max(16, Math.round(request.width ?? 960))
          const outH = Math.max(16, Math.round(request.height ?? (outW * timeline.height) / timeline.width))
          const canvas = document.createElement('canvas')
          canvas.width = outW
          canvas.height = outH
          const ctx = canvas.getContext('2d')
          if (!ctx) throw new Error('Canvas unavailable')
          await compositeInto({
            doc,
            timeline,
            frame: Math.max(0, Math.round(request.frame)),
            ctx,
            outW,
            outH,
            grid: request.grid,
            clipId: request.clipId,
            includeText: request.includeText
          })
          window.palmier.sendFrameResult({ requestId: request.requestId, dataUrl: canvas.toDataURL('image/png') })
        } catch (e) {
          window.palmier.sendFrameResult({ requestId: request.requestId, error: (e as Error)?.message ?? String(e) })
        }
      })()
    })
    return off
  }, [])
}

/**
 * Text raster bridge — the exporter needs the preview's real font shaping, not
 * FFmpeg's drawtext approximation. `rasterizeText` is the very function the
 * compositor calls, so the returned transparent PNG is the text box the preview
 * draws; main scales it into the clip's transform rect and overlays it.
 */
function useTextLayerBridge(): void {
  useEffect(() => {
    const off = window.palmier.onRenderTextLayer((request) => {
      void (async () => {
        try {
          const doc = useStore.getState().snapshot?.doc
          if (!doc) throw new Error('No document is open')
          const timeline = doc.timelines.find((t) => t.id === request.timelineId) ?? doc.timelines[0]
          if (!timeline) throw new Error('Timeline not found')
          const clip = timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === request.clipId)
          if (!clip) throw new Error(`Clip ${request.clipId} not found`)
          if (clip.mediaType !== 'text' && clip.mediaType !== 'caption') {
            throw new Error(`Clip ${request.clipId} is not a text clip`)
          }
          const raster = rasterizeText(clip, timeline.width, timeline.height, {
            relFrame: Math.max(0, Math.round(request.frame) - clip.startFrame)
          })
          if (!raster) throw new Error('Text raster is empty')
          // Tilted clips leave the renderer pre-warped: the same homography the preview
          // draws, so the exported PNG is the pixels the user saw, not a cosine squash.
          const frame = Math.max(0, Math.round(request.frame))
          const t = transformAt(clip, frame)
          const rect = {
            x: (t.centerX - t.width / 2) * timeline.width,
            y: (t.centerY - t.height / 2) * timeline.height,
            w: t.width * timeline.width,
            h: t.height * timeline.height
          }
          const warped = warpTextRaster(raster.canvas, rect, t, timeline.width, timeline.height)
          window.palmier.sendTextLayerResult({
            requestId: request.requestId,
            dataUrl: (warped?.canvas ?? raster.canvas).toDataURL('image/png'),
            width: warped?.w ?? raster.w,
            height: warped?.h ?? raster.h,
            ...(warped
              ? {
                  warped: {
                    x: warped.x / timeline.width,
                    y: warped.y / timeline.height,
                    w: warped.w / timeline.width,
                    h: warped.h / timeline.height
                  }
                }
              : {})
          })
        } catch (e) {
          window.palmier.sendTextLayerResult({
            requestId: request.requestId,
            error: (e as Error)?.message ?? String(e)
          })
        }
      })()
    })
    return off
  }, [])
}

/**
 * Keyboard shortcuts — the port of `EditorWindowController.handleKeyDown`.
 *
 * The renderer owns every key. The application menu deliberately declares no
 * `accelerator`, because Electron fires those *before* the page sees the key: they would
 * both double-fire against this handler and steal Ctrl+Z/X/C/V/A from text fields the
 * original explicitly lets keep them (`isTextInputFocused` returns early). The menu shows
 * the same hints in its labels instead, so the two stay in step by construction.
 *
/**
 * Not bound here, and why (README's gaps table repeats this):
 *   - the rest of the media-panel chord set (⌘F/⌘A/⌘X) — needs media focus, and ⌘F in
 *     particular is claimed here by `View ▸ Enter Full Screen`, exactly as the menu claims it.
 *     `⌘↑` *is* bound: it steps the media browser up a folder, gated on `focusedPanel`.
 * The `` ` `` maximize *is* bound now: a pointer press names the panel (`usePanelFocus`)
 * and this key asks the store to fill the workspace with it, exactly as
 * `EditorWindowController` keyCode 50 does.
 */
function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return
      if (target?.isContentEditable) return
      const mod = e.ctrlKey || e.metaKey
      const key = e.key
      const lower = key.toLowerCase()

      // --- modifier chords: one owner each, matched 1:1 with the menu's hints.
      if (mod && !e.altKey) {
        switch (lower) {
          case 'z':
            e.preventDefault()
            runAction(e.shiftKey ? 'redo' : 'undo')
            return
          case 'y': // Windows redo convention (⇧⌘Z is the original's; both are bound).
            e.preventDefault()
            runAction('redo')
            return
          case 'x': e.preventDefault(); runAction('cut'); return
          case 'c': e.preventDefault(); runAction('copy'); return
          case 'v': e.preventDefault(); runAction('paste'); return
          case 'a':
            e.preventDefault()
            // `EditorWindowController` keyCode 0: a focused media panel takes ⌘A for its
            // own items; every other focus keeps the timeline's Select All.
            if (
              useStore.getState().focusedPanel === 'media' &&
              dispatchMediaPanelCommand('selectAll')
            ) {
              return
            }
            runAction('selectAll')
            return
          case 'n': e.preventDefault(); runAction(e.shiftKey ? 'newFolder' : 'newProject'); return
          case 'o': e.preventDefault(); runAction('openProject'); return
          case 's': e.preventDefault(); runAction(e.shiftKey ? 'saveAs' : 'save'); return
          case 'i': e.preventDefault(); runAction('importMedia'); return
          case 'e': e.preventDefault(); runAction('export'); return
          case 'k': e.preventDefault(); runAction('splitAtPlayhead'); return
          case 'q': e.preventDefault(); runAction('quit'); return
          case ',': e.preventDefault(); runAction('settings'); return
          // `Help ▸ Keyboard Shortcuts` — the original's ⌘⇧/?. Shift turns `/` into `?`,
          // so both spellings are one chord (see `chordTokens`).
          case '/':
          case '?':
            e.preventDefault()
            void window.palmier.openHelp('shortcuts')
            return
          case 'f': e.preventDefault(); runAction('fullScreen'); return
          // `MediaTab`'s `⌘↑` (`EditorWindowController` forwards it when the media panel is
          // first responder) — step up one folder. Gated on `focusedPanel === 'media'`, the
          // port's stand-in for that, so the chord never walks a folder the panel isn't
          // showing; the rest of the media set (⌘F ⌘A ⌘X) stays unbound, as README says.
          case 'arrowup':
            if (useStore.getState().focusedPanel !== 'media') return
            e.preventDefault()
            useStore.getState().mediaNavigateUp()
            return
          // `LayoutPreset.shortcutKey` — ⌘1/⌘2/⌘3 pick the workspace preset, ⌘0 toggles
          // the media panel. Digits arrive as '0'…'3' whether or not Shift is held.
          case '1': e.preventDefault(); runAction('layoutDefault'); return
          case '2': e.preventDefault(); runAction('layoutMedia'); return
          case '3': e.preventDefault(); runAction('layoutVertical'); return
          case '0': e.preventDefault(); runAction('toggleMediaPanel'); return
          default: return // anything else belongs to the browser/OS
        }
      }
      // The two ⌥-chords the original binds (`EditorWindowController` forwards them with
      // `.command + .option`); alt alone still belongs to the OS (menu focus on Windows).
      if (mod && e.altKey) {
        switch (lower) {
          case '0': e.preventDefault(); runAction('toggleInspectorPanel'); return
          case 'a': e.preventDefault(); runAction('toggleAgentPanel'); return
          default: return
        }
      }
      if (e.altKey) return

      const state = useStore.getState()

      if (e.code === 'Space') {
        e.preventDefault()
        state.setPlaying(!state.playing)
        return
      }
      // `EditorWindowController`'s media arrows run before the frame-step keys and only
      // with no modifier held; a focused media panel swallows them either way.
      if (
        !e.shiftKey &&
        !e.altKey &&
        (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') &&
        state.focusedPanel === 'media'
      ) {
        e.preventDefault()
        dispatchMediaPanelCommand(
          key === 'ArrowLeft' ? 'left' : key === 'ArrowRight' ? 'right' : key === 'ArrowUp' ? 'up' : 'down'
        )
        return
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        // ←/→ step one frame; with Shift they skip five (`skipForward(frames: 5)`).
        e.preventDefault()
        runAction(key === 'ArrowLeft' ? (e.shiftKey ? 'skipBack' : 'stepBack') : (e.shiftKey ? 'skipForward' : 'stepForward'))
        return
      }
      if (key === 'Escape') {
        // Case 53's tail in Swift: drop the selection and put the tool back to Pointer.
        runAction('escape')
        return
      }
      if (key === 'Enter' && state.focusedPanel === 'media' && dispatchMediaPanelCommand('open')) {
        // `EditorWindowController` keyCode 36 — Return opens a lone selected folder tile.
        e.preventDefault()
        return
      }
      if (key === 'Enter' && state.cropEditing) {
        // `EditorWindowController` keyCode 36 — Return leaves crop editing after the
        // media panel's open-folder case above.
        e.preventDefault()
        state.setCropEditing(false)
        return
      }
      if (key === 'Delete' || key === 'Backspace') {
        // Original priority: markers before clips, then Shift = ripple.
        e.preventDefault()
        if (state.markerSel.length) {
          void state.deleteSelectedMarkers()
          return
        }
        runAction(e.shiftKey ? 'rippleDelete' : 'delete')
        return
      }

      // --- Tab: `EditorWindowController` keyCode 48, gated the way Swift gates it on
      // `focusedPanel == .timeline`. Focus inside `.timeline-pane` plays that role (the pane
      // takes it from a pointer press), and one open tab gives the monitor nothing to
      // return true for — so the browser's focus loop keeps the key, exactly as AppKit's
      // does when `adjacentId` comes back nil.
      if (key === 'Tab' && !mod && !e.altKey) {
        const state = useStore.getState()
        if (state.focusedPanel === 'preview') {
          if (state.previewTabs.length >= 2) {
            e.preventDefault()
            state.selectAdjacentPreviewTab(e.shiftKey ? -1 : 1)
          }
          return
        }
        const doc = state.snapshot?.doc
        const open = doc?.openTimelineIds?.length ? doc.openTimelineIds : (doc?.timelines.map((t) => t.id) ?? [])
        const inTimelinePane = document.activeElement?.closest('.timeline-pane') != null
        if (inTimelinePane && open.length >= 2) {
          e.preventDefault()
          runAction(e.shiftKey ? 'cycleTimelineBack' : 'cycleTimeline')
        }
        return
      }

      // --- unmodified letters
      // `EditorWindowController` keyCode 50 — `` ` `` toggles the maximize, with no
      // modifier held (any modifier hands the key back to the OS, as Swift does).
      if (key === '`' && !e.shiftKey) {
        e.preventDefault()
        runAction('maximizePanel')
        return
      }
      if (e.shiftKey) {
        if (lower === 'a') {
          e.preventDefault()
          runAction('selectForwardAll')
        }
        return
      }
      switch (lower) {
        case 'a': e.preventDefault(); runAction('selectForwardTrack'); return
        case 'i': e.preventDefault(); useStore.getState().markRangeStart(); return
        case 'o': e.preventDefault(); useStore.getState().markRangeEnd(); return
        case 'm': e.preventDefault(); runAction('addMarker'); return
        case 'v': e.preventDefault(); runAction('toolPointer'); return
        case 'c': e.preventDefault(); runAction('toolRazor'); return
        case 't': e.preventDefault(); runAction('toolTrim'); return
        case 'q': e.preventDefault(); runAction('trimStart'); return
        case 'w': e.preventDefault(); runAction('trimEnd'); return
        case '[': e.preventDefault(); runAction('trimStart'); return
        case ']': e.preventDefault(); runAction('trimEnd'); return
        case 's':
          // Not in the original — this build keeps its Split key beside ⌘K (README).
          e.preventDefault()
          runAction('splitAtPlayhead')
          return
        default: return
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

/**
 * Application menu — main owns the OS menu bar, the renderer owns every command it can
 * fire (`runAction`, shared with the toolbar and the keys). The reverse channel carries
 * what only the renderer can see: selection, clipboard, the ripple setting's value, and
 * the workspace's three panel flags plus the active layout preset (the View menu's
 * checkmarks and the `Layout ▸` radio group).
 */
function useMenu(): void {
  useEffect(() => window.palmier.onMenuAction((id) => {
    if (!runAction(id)) console.warn(`[menu] no action for "${id}"`)
  }), [])

  const snapshot = useStore((s) => s.snapshot)
  const selection = useStore((s) => s.selection)
  const markerSel = useStore((s) => s.markerSel)
  const ripple = useStore((s) => s.rippleMarkers)
  const clipboardTick = useStore((s) => s.clipboardTick)
  const mediaVisible = useStore((s) => s.mediaPanelVisible)
  const inspectorVisible = useStore((s) => s.inspectorPanelVisible)
  const agentVisible = useStore((s) => s.agentOpen)
  const preset = useStore((s) => s.layoutPreset)
  const focusedPanel = useStore((s) => s.focusedPanel)
  const maximizedPanel = useStore((s) => s.maximizedPanel)

  useEffect(() => {
    window.palmier.menuState({
      canUndo: !!snapshot?.canUndo,
      canRedo: !!snapshot?.canRedo,
      hasSelection: selection.length > 0 || markerSel.length > 0,
      canPaste: !clipboardEmpty(),
      rippleTimelineMarkers: ripple,
      mediaPanelVisible: mediaVisible,
      inspectorPanelVisible: inspectorVisible,
      agentPanelVisible: agentVisible,
      layoutPreset: preset,
      focusedPanel,
      maximizedPanel
    })
  }, [snapshot, selection, markerSel, ripple, clipboardTick,
      mediaVisible, inspectorVisible, agentVisible, preset, focusedPanel, maximizedPanel])
}

/**
 * The project name in the OS title bar. The original gets this from `NSWindow.title`
 * (`EditorWindowController` sets it whenever the document's name or dirty flag changes);
 * Electron follows `document.title`, so one effect puts the same string in the native top
 * bar and removes the need for a project-name label in the timeline toolbar. The dot is
 * the toolbar's old unsaved marker, kept because the title is now the only place the
 * document state shows.
 */
function useWindowTitle(): void {
  const name = useStore((s) => s.snapshot?.projectName)
  const dirty = useStore((s) => s.snapshot?.dirty)
  useEffect(() => {
    const project = name?.trim() || 'Untitled'
    document.title = `${dirty ? '● ' : ''}${project} — Palmier Pro`
  }, [name, dirty])
}

/**
 * `EditorWindowController`'s left-mouse-down monitor (its `handlePanelClick`): a press
 * that lands inside a panel *names* it, and the name is what `` ` `` maximizes and what
 * the View menu's enablement reads. A press that lands on a divider or in a dialog walks
 * up to no panel at all and leaves the current one named — Swift's accessibility-id walk
 * behaves the same way.
 */
const PANEL_SELECTORS: Array<[string, PanelId]> = [
  ['.media-panel', 'media'],
  ['.preview', 'preview'],
  ['.inspector', 'inspector'],
  ['.timeline-pane', 'timeline'],
  ['.agent-panel', 'agent']
]

function usePanelFocus(): void {
  const focused = useStore((s) => s.focusedPanel)
  const preset = useStore((s) => s.layoutPreset)
  const maximized = useStore((s) => s.maximizedPanel)

  // `PanelFocusRing` — one class in the DOM, moved to the focused panel. Re-applied on a
  // preset change *and* on maximize, because both rebuild the tree and swap every panel
  // element out from under the class.
  useEffect(() => {
    for (const node of document.querySelectorAll('.panel-focused')) node.classList.remove('panel-focused')
    if (!focused) return
    const entry = PANEL_SELECTORS.find(([, id]) => id === focused)
    const el = entry ? document.querySelector<HTMLElement>(entry[0]) : null
    el?.classList.add('panel-focused')
  }, [focused, preset, maximized])

  useEffect(() => {
    const onDown = (e: PointerEvent): void => {
      const target = e.target as HTMLElement | null
      if (!target?.closest) return
      for (const [sel, id] of PANEL_SELECTORS) {
        if (target.closest(sel)) {
          useStore.getState().setFocusedPanel(id)
          // `EditorWindowController.handlePanelFocus` — the two panels own separate
          // selections; naming one clears the other's.
          if (id === 'media') useStore.setState({ selection: [], markerSel: [], markerEditorId: null })
          else if (id === 'timeline') dispatchMediaPanelCommand('clear')
          return
        }
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [])
}

function Toast(): JSX.Element | null {
  const toast = useStore((s) => s.toast)
  useEffect(() => {
    if (!toast) return
    const id = window.setTimeout(() => useStore.setState({ toast: null }), 6000)
    return () => window.clearTimeout(id)
  }, [toast])
  if (!toast) return null
  return (
    <div className={`toast ${toast.error ? 'error' : ''}`} key={toast.id}>
      <span>{toast.text}</span>
      {toast.action ? (
        <button
          className="toast-action"
          onClick={() => {
            toast.action?.run()
            useStore.setState({ toast: null })
          }}
        >
          {toast.action.label}
        </button>
      ) : null}
      <button className="icon" onClick={() => useStore.setState({ toast: null })}>✕</button>
    </div>
  )
}

/**
 * One split divider — `NSSplitView`'s handle, reduced to a 1 px strip that both draws the
 * boundary and drags it. `sizeKey` names the split frame it writes (see `SPLIT_KEYS`),
 * `sign` says which way the panel it sets grows (the inspector and the timeline sit at the
 * trailing edge, so their size *falls* as the pointer moves down/right), and `otherMin` is
 * the space the sibling panels must keep — `max = parent − otherMin`, the clamp AppKit
 * applies from its `minimumThickness` values.
 *
 * The value only lands in settings on pointerup (`commitSplitSizes`), the way AppKit only
 * writes its autosave frame when the drag settles.
 */
function Divider(props: {
  axis: 'x' | 'y'
  sizeKey: SplitKey
  sign: 1 | -1
  min: number
  /** Minimum the *siblings* in this container need; ignored when `max` is given. */
  otherMin?: number
  /** Hard ceiling, for the one divider whose limit is a constant (the agent column). */
  max?: number
}): JSX.Element {
  const { axis, sizeKey, sign, min, otherMin = 0, max } = props

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const el = e.currentTarget
    const parent = el.parentElement
    if (!parent) return
    const horiz = axis === 'x'
    const parentSize = horiz ? parent.getBoundingClientRect().width : parent.getBoundingClientRect().height
    const start = useStore.getState().splitSizes[sizeKey] ?? min
    const origin = horiz ? e.clientX : e.clientY
    const hi = max ?? Math.max(min, Math.round(parentSize - otherMin))

    // A synthetic pointer (the PALMIER_SHOT probe) has no live pointer to capture, and
    // Chromium raises on the attempt — the `window` listeners below need neither.
    try { el.setPointerCapture(e.pointerId) } catch { /* nothing to capture */ }
    document.body.classList.add('divider-dragging')

    const move = (ev: PointerEvent): void => {
      const delta = (horiz ? ev.clientX : ev.clientY) - origin
      const next = Math.min(hi, Math.max(min, Math.round(start + sign * delta)))
      if (next !== useStore.getState().splitSizes[sizeKey]) {
        useStore.getState().setSplitSize(sizeKey, next)
      }
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      document.body.classList.remove('divider-dragging')
      useStore.getState().commitSplitSizes()
    }
    // `window` rather than the handle: a real drag keeps firing once the cursor is past
    // the 1 px strip, and so does a synthetic one dispatched anywhere in the tree.
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  return (
    <div
      className={`divider ${axis === 'x' ? 'v' : 'h'}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      onPointerDown={onPointerDown}
    />
  )
}

/**
 * The workspace's split geometry as CSS variables. One set per preset, read straight out
 * of the store, so a divider drag re-renders the flexes and never the panels inside them.
 *
 * Fallbacks are `buildLayout`'s own numbers: `Layout.mediaPanelDefault` (500),
 * `Layout.inspectorDefault` (340), `timelineDefaultHeightFraction` (0.35) and the
 * 30 % / 55 % / 50 % / 55 % positions its three presets apply while unsaved.
 */
function workspaceVars(preset: LayoutPreset, sizes: Record<string, number>): CSSProperties {
  const w = typeof window === 'undefined' ? 1680 : window.innerWidth
  const h = typeof window === 'undefined' ? 1040 : window.innerHeight
  const n = (key: SplitKey, fallback: number): number => sizes[key] ?? fallback
  const media = preset === 'media' ? n('media.left', Math.round(w * 0.3))
    : preset === 'vertical' ? n('vertical.media', 500)
      : n('default.media', 500)
  const inspector = preset === 'media' ? n('media.inspector', 340) : n('default.inspector', 340)
  const timeline = preset === 'media' ? n('media.timeline', Math.round(h * 0.45))
    : preset === 'vertical' ? n('vertical.timeline', Math.round(h * 0.45))
      : n('default.timeline', Math.round(h * 0.35))
  return {
    ['--media-w' as string]: `${media}px`,
    ['--inspector-w' as string]: `${inspector}px`,
    ['--timeline-h' as string]: `${timeline}px`,
    ['--left-w' as string]: `${n('vertical.left', Math.round(w * 0.5))}px`,
    ['--agent-w' as string]: `${n('agent', 300)}px`
  } as CSSProperties
}

/**
 * `TimelinePaneView` — `TimelineTabBar` (while `EditorViewModel.isTimelineTabBarExpanded`
 * holds) over `ToolbarView` + the timeline itself.
 * The toolbar belongs to this pane, not to the window: in the original it sits directly
 * above the timeline, so it follows that pane into whichever column the preset puts it in.
 *
 * The pane is focusable (`tabIndex={-1}`) and takes focus from a pointer press that lands
 * on something that isn't a control — that is this build's stand-in for the original's
 * `focusedPanel == .timeline`, which is what `Tab` and the other focus-gated keys read.
 */
function TimelinePane(): JSX.Element {
  const paneRef = useRef<HTMLDivElement>(null)
  const expanded = useStore((s) => s.timelineTabsExpanded)
  const timelineCount = useStore((s) => s.snapshot?.doc.timelines.length ?? 0)
  const activeId = useStore((s) => s.activeTimelineId)

  // The original does both of these *inside* `activateTimeline` /
  // `revealTimelineTabBarIfMultiple`; the renderer can only see their signals (a switch, a
  // timeline arriving), never who asked for it. So: a switch pauses playback, and a strip
  // pinned shut comes back when there is more than one timeline to show — which is what
  // the Tab key, the MCP's create/activate paths and a new timeline all expect.
  // Known overshoot: opening a timeline from the media panel re-reveals the strip too,
  // where the original's `activateTimeline` alone would not.
  useEffect(() => {
    const s = useStore.getState()
    if (s.playing) s.setPlaying(false)
    if (s.timelineTabsExpanded === false && (s.snapshot?.doc.timelines.length ?? 0) > 1) {
      s.setTimelineTabsExpanded(null)
    }
  }, [activeId, timelineCount])

  const focusPane = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null
    if (target?.closest?.('input, textarea, select, button, a, [contenteditable]')) return
    paneRef.current?.focus({ preventScroll: true })
  }

  return (
    <div className="timeline-pane" ref={paneRef} tabIndex={-1} onPointerDown={focusPane}>
      {(expanded ?? timelineCount > 1) && <TimelineTabBar />}
      <Toolbar />
      <TimelinePanel />
    </div>
  )
}

/**
 * The three `LayoutPreset` arrangements from `EditorView.buildLayout`, each a flex tree
 * mirroring that preset's split-view hierarchy:
 *
 *   default  [media | preview | inspector] over [toolbar + timeline]
 *   media    [media] | ([preview | inspector] over [toolbar + timeline])
 *   vertical ([media | inspector] over [toolbar + timeline]) | [preview]
 *
 * The agent column sits outside the preset root (the original's `editor.root` split), on
 * the left and full height, which is where `buildLayout` puts it.
 */
function WorkspaceBody(props: {
  preset: LayoutPreset
  mediaOn: boolean
  inspectorOn: boolean
  px: (key: SplitKey, fallback: number) => number
}): JSX.Element {
  const { preset, mediaOn, inspectorOn, px } = props

  if (preset === 'media') {
    return (
      <div className="preset-root preset-media">
        {mediaOn && <MediaPanel />}
        {mediaOn && (
          <Divider axis="x" sizeKey="media.left" sign={1} min={352} /* Layout.mediaPanelMin */
            otherMin={1 + 400 + 1 + (inspectorOn ? px('media.inspector', 340) : 0)} />
        )}
        <div className="split-col">
          <div className="split-row">
            <Preview />
            {inspectorOn && (
              <Divider axis="x" sizeKey="media.inspector" sign={-1} min={300} otherMin={400 + 1} />
            )}
            {inspectorOn && <Inspector />}
          </div>
          <Divider axis="y" sizeKey="media.timeline" sign={-1} min={100} otherMin={320 + 1} />
          <TimelinePane />
        </div>
      </div>
    )
  }

  if (preset === 'vertical') {
    // `buildLayout` gives this preset's top row no minimum (only the preview rows get
    // `Layout.previewMinHeight`), so the port keeps a small floor of its own — see README.
    const showRow = mediaOn || inspectorOn
    const leftMin = Math.max(100, (mediaOn ? 352 : 0) + (inspectorOn ? 300 : 0) + 1)
    return (
      <div className="preset-root preset-vertical">
        <div className="split-col">
          {showRow && (
            <div className="split-row no-min">
              {mediaOn && <MediaPanel />}
              {mediaOn && (
                <Divider axis="x" sizeKey="vertical.media" sign={1} min={352} /* Layout.mediaPanelMin */
                  otherMin={1 + (inspectorOn ? 300 : 0)} />
              )}
              {inspectorOn && <Inspector />}
            </div>
          )}
          {showRow && (
            <Divider axis="y" sizeKey="vertical.timeline" sign={-1} min={100} otherMin={180 + 1} />
          )}
          <TimelinePane />
        </div>
        <Divider axis="x" sizeKey="vertical.left" sign={1} min={leftMin} otherMin={400 + 1} />
        <Preview />
      </div>
    )
  }

  return (
    <div className="preset-root preset-default">
      <div className="split-row">
        {mediaOn && <MediaPanel />}
        {mediaOn && (
          <Divider axis="x" sizeKey="default.media" sign={1} min={352} /* Layout.mediaPanelMin */
            otherMin={1 + 400 + 1 + (inspectorOn ? px('default.inspector', 340) : 0)} />
        )}
        <Preview />
        {inspectorOn && (
          <Divider axis="x" sizeKey="default.inspector" sign={-1} min={300}
            otherMin={(mediaOn ? px('default.media', 500) : 0) + 1 + 400 + 1} />
        )}
        {inspectorOn && <Inspector />}
      </div>
      <Divider axis="y" sizeKey="default.timeline" sign={-1} min={100} otherMin={320 + 1} />
      <TimelinePane />
    </div>
  )
}

/**
 * `EditorSplitViewController.applyMaximize` with the panel's siblings collapsed: the
 * chosen leaf fills the whole preset root — dividers, sibling panes and the outer agent
 * column all go with them — and Escape (or the key again) brings the tree back. The
 * agent column is excluded upstream, in `toggleMaximizedPanel`, exactly as Swift's
 * `panel != .agent` check excludes it.
 */
function MaximizedBody(props: { panel: PanelId }): JSX.Element {
  const { panel } = props
  switch (panel) {
    case 'media':
      return <div className="preset-root preset-max" key={panel}><MediaPanel /></div>
    case 'preview':
      return <div className="preset-root preset-max" key={panel}><Preview /></div>
    case 'inspector':
      return <div className="preset-root preset-max" key={panel}><Inspector /></div>
    case 'timeline':
      return <div className="preset-root preset-max" key={panel}><TimelinePane /></div>
    default:
      // Unreachable — the store refuses to maximize the agent column.
      return <div className="preset-root preset-max" />
  }
}

export function App(): JSX.Element {
  useFrameBridge()
  useTextLayerBridge()
  useShortcuts()
  useMenu()
  useWindowTitle()
  usePanelFocus()
  const agentOpen = useStore((s) => s.agentOpen)
  const preset = useStore((s) => s.layoutPreset)
  const mediaOn = useStore((s) => s.mediaPanelVisible)
  const inspectorOn = useStore((s) => s.inspectorPanelVisible)
  const maximized = useStore((s) => s.maximizedPanel)
  const sizes = useStore((s) => s.splitSizes)
  const px = (key: SplitKey, fallback: number): number => sizes[key] ?? fallback

  // `TimelineClipColorStore` → the stylesheet: overrides become `--tl-clip-*` custom
  // properties (absent kind = the rule's built-in default), so one write repaints every
  // clip — the original's `.timelineClipColorsDidChange` post does the same job.
  const clipColors = useStore((s) => s.timelineClipColors)
  useEffect(() => {
    const root = document.documentElement
    for (const kind of TIMELINE_CLIP_COLOR_KINDS) {
      const hex = clipColors[kind]
      if (hex) root.style.setProperty(`--tl-clip-${kind}`, hex)
      else root.style.removeProperty(`--tl-clip-${kind}`)
    }
  }, [clipColors])

  return (
    <div className="app">
      <div className="workspace" style={workspaceVars(preset, sizes)}>
        {maximized ? (
          <MaximizedBody panel={maximized} />
        ) : (
          <>
            {agentOpen && <AgentPanel />}
            {agentOpen && <Divider axis="x" sizeKey="agent" sign={1} min={240} max={640} />}
            {/* key: switching presets rebuilds the tree, as `buildLayout` tears its split
                view down and re-adds every item. */}
            <WorkspaceBody key={preset} preset={preset} mediaOn={mediaOn} inspectorOn={inspectorOn} px={px} />
          </>
        )}
      </div>
      <SettingsDialog />
      {/* The original's `.sheet(item: $editor.pendingSettingsMismatch)` — a user placement
          paused on a settings mismatch. Both of its buttons release the parked `add_clips`. */}
      <SettingsMismatchDialog />
      <ExportDialog />
      <Toast />
    </div>
  )
}
