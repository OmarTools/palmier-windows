/**
 * Toolbar — the timeline pane's local command strip: timeline-tabs toggle, tool modes,
 * playhead edits, text/marker tools, Export, and zoom.
 *
 * The window-level commands that used to share this row now live in the native top bar
 * where the OS expects them: New/Open/Export in **File**, Undo/Redo and the playhead edits
 * in **Edit**, the Agent panel in **View**, Settings in the app menu, and the MCP endpoint
 * in **Help**. The project name moved to the window title (`useWindowTitle` in App.tsx),
 * and the signed-out account avatar is gone — this build has no account backend, so it was
 * a dead entry point. What remains is only what edits the timeline, so every control has
 * one clear home. Every button still runs through `runAction`, the same command as its
 * menu item and keyboard shortcut.
 */
import { useEffect, useRef, useState } from 'react'
import { useStore, minZoomScale } from './store'
import { runAction } from './actions'
import { t } from './i18n'

export function Toolbar(): JSX.Element {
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
  const timelineCount = useStore((s) => s.snapshot?.doc.timelines.length ?? 0)
  const tabsExpanded = useStore((s) => s.timelineTabsExpanded)

  // The zoom slider rides in log space, the way SwiftUI's `Slider` was fed `exp`/`log` in
  // `ToolbarView.zoomControls` — every notch is a proportional zoom, not a fixed one.
  const logMin = Math.log(minZoom)
  const logMax = Math.log(40)
  const zoomLog = Math.min(logMax, Math.max(logMin, Math.log(Math.min(40, Math.max(minZoom, zoom)))))

  // `EditorViewModel.isTimelineTabBarExpanded` — `timelineTabBarExpandedOverride ?? count > 1`.
  const tabsShown = tabsExpanded ?? timelineCount > 1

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

  return (
    <header className="toolbar">
      {/* `ToolbarView.timelineTabsButton` — first control, ahead of the tools. */}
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

      <span className="toolbar-divider" aria-hidden="true" />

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

      {/* Export stays one click away: it is the end of every timeline edit, and the only
          primary action in the strip. New/Open/Save live in File alongside it. */}
      <div className="toolbar-group">
        <button
          className="btn primary"
          onClick={() => setExportOpen(true)}
          title={t('Export sheet — modes, resolution, and the export queue (Ctrl+E)')}
        >
          {t('Export')}
        </button>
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
