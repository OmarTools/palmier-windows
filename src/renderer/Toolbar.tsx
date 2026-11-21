/**
 * Toolbar — the timeline-tabs toggle, project, history, tool modes, playhead edits, zoom,
 * export, and MCP status.
 *
 * Layout follows `ToolbarView.swift`: `timelineTabsButton` leads (before Undo/Redo and the
 * tool-mode buttons — switching timelines is the tab strip's job now, this only shows and
 * hides it) · undo/redo · Pointer/Razor/Trim · Split/Trim Start/Trim End · Add Text/
 * Marker(+Ripple menu) … spacer … Agent/Settings/MCP/Export … account avatar … Zoom −/slider/+.
 * Every button runs through `runAction`, so it is the same command as the menu item
 * and the key that does the same job. The avatar after Export is the title bar's
 * `UserAvatarButton` (`TitleBarTrailingView` puts it right behind the Export capsule) —
 * see `AccountChrome.tsx`.
 */
import { useEffect, useRef, useState } from 'react'
import { useStore, minZoomScale } from './store'
import { runAction } from './actions'
import { UserAvatarButton } from './AccountChrome'
import { t } from './i18n'

export function Toolbar(): JSX.Element {
  const snapshot = useStore((s) => s.snapshot)
  const agentOpen = useStore((s) => s.agentOpen)
  const setAgentOpen = useStore((s) => s.setAgentOpen)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const setExportOpen = useStore((s) => s.setExportOpen)
  const selection = useStore((s) => s.selection)
  const toolMode = useStore((s) => s.toolMode)
  const zoom = useStore((s) => s.zoom)
  const setZoom = useStore((s) => s.setZoom)
  // Floor for zoom-out: `EditorViewModel.minZoomScale` (8 px per frame at minimum).
  const minZoom = useStore((s) => minZoomScale(s))
  const rippleMarkers = useStore((s) => s.rippleMarkers)
  const [rippleMenu, setRippleMenu] = useState(false)
  const rippleRef = useRef<HTMLSpanElement | null>(null)
  const [ripplePos, setRipplePos] = useState<{ top: number; left: number } | null>(null)
  const canUndo = snapshot?.canUndo ?? false
  const canRedo = snapshot?.canRedo ?? false
  const timelineCount = useStore((s) => s.snapshot?.doc.timelines.length ?? 0)
  const tabsExpanded = useStore((s) => s.timelineTabsExpanded)
  const [mcp, setMcp] = useState(true)

  // The zoom slider rides in log space, the way SwiftUI's `Slider` was fed `exp`/`log` in
  // `ToolbarView.zoomControls` — every notch is a proportional zoom, not a fixed one.
  const logMin = Math.log(minZoom)
  const logMax = Math.log(40)
  const zoomLog = Math.min(logMax, Math.max(logMin, Math.log(Math.min(40, Math.max(minZoom, zoom)))))

  const projectName = snapshot?.projectName || t('Untitled')
  // `EditorViewModel.isTimelineTabBarExpanded` — `timelineTabBarExpandedOverride ?? count > 1`.
  const tabsShown = tabsExpanded ?? timelineCount > 1

  const undo = async (): Promise<void> => {
    await window.palmier.undo()
  }
  const redo = async (): Promise<void> => {
    await window.palmier.redo()
  }

  const closeRipple = (): void => {
    setRipplePos(null)
    setRippleMenu(false)
  }
  /**
   * Opens measured at the chevron's viewport rect (`position: fixed`): the tool row
   * scrolls sideways in the narrow presets, and its `overflow-x: auto` would clip an
   * absolutely anchored menu away entirely — fixed escapes the scroller.
   */
  const toggleRipple = (): void => {
    if (rippleMenu) return closeRipple()
    const r = rippleRef.current?.getBoundingClientRect()
    if (!r) return
    setRipplePos({ top: Math.round(r.bottom + 6), left: Math.round(r.left) })
    setRippleMenu(true)
  }

  // The ripple chevron menu dismisses on any click outside it (same guard as the
  // timeline menu above); scrolling would strand it at stale coordinates, so that
  // dismisses it too.
  useEffect(() => {
    if (!rippleMenu) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null
      if (!target || typeof target.closest !== 'function' || !target.closest('.ripple-menu-wrap')) {
        closeRipple()
      }
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('scroll', closeRipple, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('scroll', closeRipple, true)
    }
  }, [rippleMenu])

  // MCP pill: poll the local endpoint every 5 s (the toolbar no longer carries an export
  // status chip — completion is the top-right toast, and the sheet owns the queue).
  useEffect(() => {
    let alive = true
    const probe = async (): Promise<void> => {
      try {
        const res = await fetch('http://127.0.0.1:19789/mcp', { method: 'OPTIONS' })
        if (alive) setMcp(res.status < 500)
      } catch {
        if (alive) setMcp(false)
      }
    }
    void probe()
    const id = window.setInterval(() => void probe(), 5000)
    return () => {
      alive = false
      window.clearInterval(id)
    }
  }, [])

  return (
    <header className="toolbar">
      <div className="brand">
        <span className="brand-mark">◑</span>
        <span className="brand-name">Palmier</span>
        <span className="brand-ed">Pro · Windows</span>
      </div>

      {/* `ToolbarView.timelineTabsButton` — first control, ahead of Undo/Redo. */}
      <div className="toolbar-group">
        <button
          className={`btn tabs-btn${tabsShown ? ' active' : ''}`}
          aria-pressed={tabsShown}
          title={tabsShown ? t('Hide Timeline Tabs') : t('Show Timeline Tabs')}
          aria-label={tabsShown ? t('Hide Timeline Tabs') : t('Show Timeline Tabs')}
          onClick={() => runAction('toggleTimelineTabs')}
        >
          ⧉
        </button>
      </div>

      <div className="toolbar-group">
        <button className="btn" onClick={() => runAction('newProject')}>{t('New')}</button>
        <button className="btn" onClick={() => runAction('openProject')}>{t('Open')}</button>
        <span className="project-name" title={snapshot?.projectPath ?? ''}>
          {projectName}
          {snapshot?.dirty ? <i className="dot" title={t('Unsaved changes')} /> : null}
        </span>
      </div>

      <div className="toolbar-group">
        <button className="btn" onClick={() => void undo()} disabled={!canUndo} title={snapshot?.undoActionName ?? t('Undo (Ctrl+Z)')}>
          {t('↶ Undo')}
        </button>
        <button className="btn" onClick={() => void redo()} disabled={!canRedo} title={snapshot?.redoActionName ?? t('Redo (Ctrl+Shift+Z)')}>
          {t('↷ Redo')}
        </button>
      </div>

      {/* `toolModeButton` — Pointer / Razor / Trim */}
      <div className="toolbar-group tool-group" role="group" aria-label={t('Tools')}>
        <button
          className={`btn tool ${toolMode === 'pointer' ? 'active' : ''}`}
          aria-pressed={toolMode === 'pointer'}
          title={t('Pointer (V)')}
          aria-label={t('Pointer (V)')}
          onClick={() => runAction('toolPointer')}
        >
          ↖
        </button>
        <button
          className={`btn tool ${toolMode === 'razor' ? 'active' : ''}`}
          aria-pressed={toolMode === 'razor'}
          title={t('Razor (C) — click a clip to cut it')}
          aria-label={t('Razor (C)')}
          onClick={() => runAction('toolRazor')}
        >
          ✂
        </button>
        <button
          className={`btn tool ${toolMode === 'trim' ? 'active' : ''}`}
          aria-pressed={toolMode === 'trim'}
          title={t('Trim (T) — drag a clip body to slip its source')}
          aria-label={t('Trim (T)')}
          onClick={() => runAction('toolTrim')}
        >
          ↔
        </button>
      </div>

      {/* `toolbarButton("square.split.2x1")` + the two bracket buttons */}
      <div className="toolbar-group">
        <button
          className="btn"
          title={t('Split at Playhead (Ctrl+K)')}
          aria-label={t('Split at Playhead')}
          disabled={!selection.length}
          onClick={() => runAction('splitAtPlayhead')}
        >
          {t('Split')}
        </button>
        <button
          className="btn"
          title={t('Trim Start to Playhead (Q or [)')}
          aria-label={t('Trim Start to Playhead')}
          disabled={!selection.length}
          onClick={() => runAction('trimStart')}
        >
          [
        </button>
        <button
          className="btn"
          title={t('Trim End to Playhead (W or ])')}
          aria-label={t('Trim End to Playhead')}
          disabled={!selection.length}
          onClick={() => runAction('trimEnd')}
        >
          ]
        </button>
      </div>

      <div className="toolbar-group">
        {/* `ToolbarView.textGlyphButton("T", help: "Add Text")` */}
        <button
          className="btn"
          title={t('Add Text')}
          aria-label={t('Add Text')}
          onClick={() => void useStore.getState().addText()}
        >
          T
        </button>
        <button
          className="btn marker-btn"
          title={t('Add Marker (M)')}
          aria-label={t('Add Marker (M)')}
          onClick={() => void useStore.getState().addMarker()}
        >
          <svg width="12" height="13" viewBox="0 0 10 12" aria-hidden="true">
            <polygon points="0,0 10,0 10,7 5,12 0,7" fill="currentColor" />
          </svg>
        </button>
        {/* `Menu { Toggle("Ripple Timeline Markers", …) }` — the marker button's chevron. */}
        <span className="ripple-menu-wrap" ref={rippleRef}>
          <button
            className="btn icon ripple-toggle"
            title={t('Ripple Timeline Markers')}
            aria-label={t('Ripple Timeline Markers')}
            aria-expanded={rippleMenu}
            onClick={toggleRipple}
          >
            ▾
          </button>
          {rippleMenu && ripplePos && (
            <div className="ctx-menu ripple-menu" style={{ top: ripplePos.top, left: ripplePos.left }}>
              <button
                className={`ctx-item ${rippleMarkers ? 'checked' : ''}`}
                onClick={() => {
                  runAction('toggleRippleMarkers')
                  closeRipple()
                }}
              >
                {t('Ripple Timeline Markers')}
              </button>
            </div>
          )}
        </span>
      </div>

      <div className="spacer" />

      <div className="toolbar-group">
        <button
          className={`btn ${agentOpen ? 'primary' : ''}`}
          onClick={() => setAgentOpen(!agentOpen)}
          title={t("In-app agent chat (the original's AI panel)")}
        >
          {t('✦ Agent')}
        </button>
        <button className="btn" onClick={() => setSettingsOpen(true)} title={t('Settings')}>
          ⚙
        </button>
        <span className={`mcp-pill ${mcp ? 'on' : 'off'}`} title={t('MCP endpoint for agent control')}>
          MCP :19789 {mcp ? '●' : '○'}
        </span>
        <button
          className="btn primary"
          onClick={() => setExportOpen(true)}
          title={t('Export sheet — modes, resolution, and the export queue (Ctrl+E)')}
        >
          {t('Export')}
        </button>
        {/* `TitleBarTrailingView`'s last item: Export · UserAvatarButton. */}
        <UserAvatarButton />
      </div>

      {/* Zoom — `zoomButton("minus.magnifyingglass")` · slider · `zoomButton("plus.magnifyingglass")`,
          stepped ×1.25 (`Zoom.toolbarStepFactor`) like the original's toolbar cluster, with the
          slider mapped exponentially over [minZoomScale, Zoom.max] and both ends gated on it. */}
      <div className="toolbar-group zoom-group">
        <button
          className="btn icon"
          title={t('Zoom Out')}
          aria-label={t('Zoom Out')}
          disabled={zoom <= minZoom}
          onClick={() => runAction('zoomOut')}
        >
          −
        </button>
        <input
          className="toolbar-zoom"
          type="range"
          min={logMin}
          max={logMax}
          step={0.01}
          value={zoomLog}
          aria-label={t('Timeline zoom')}
          onChange={(e) => setZoom(Math.exp(Number(e.target.value)))}
        />
        <button
          className="btn icon"
          title={t('Zoom In')}
          aria-label={t('Zoom In')}
          disabled={zoom >= 40}
          onClick={() => runAction('zoomIn')}
        >
          +
        </button>
      </div>
    </header>
  )
}
