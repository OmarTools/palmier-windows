/**
 * Preview tab strip — the port of `PreviewContainerView.tabBar` and `TabStrip.swift`.
 *
 * One timeline tab (never closeable, labelled with the active timeline's name) plus
 * one source tab per media asset opened from the library. Back/forward walk the
 * preview history; the overflow menu's only command is `Close All Tabs`. Tabs scroll
 * horizontally and the active tab is kept in view, exactly as `TabStrip`'s
 * `ScrollViewReader` does.
 */
import { useEffect, useRef } from 'react'
import { useStore, TIMELINE_PREVIEW_TAB_ID, type PreviewTabInfo } from './store'
import { BarMenu, BarMenuItem } from './PreviewBarMenu'
import { t as tx } from './i18n'

function useTabLabel(): (tab: PreviewTabInfo) => string {
  const snapshot = useStore((s) => s.snapshot)
  return (tab) => {
    if (tab.mediaRef === null) {
      const timeline = snapshot?.doc.timelines.find((t) => t.id === snapshot.doc.activeTimelineId)
        ?? snapshot?.doc.timelines[0]
      return timeline?.name ?? tx('Timeline')
    }
    return snapshot?.manifest.entries.find((e) => e.id === tab.mediaRef)?.name ?? tx('Media')
  }
}

export function PreviewTabs(): JSX.Element {
  const tabs = useStore((s) => s.previewTabs)
  const activeId = useStore((s) => s.activePreviewTabId)
  const historyIndex = useStore((s) => s.previewTabHistoryIndex)
  const history = useStore((s) => s.previewTabHistory)
  const selectPreviewTab = useStore((s) => s.selectPreviewTab)
  const closePreviewTab = useStore((s) => s.closePreviewTab)
  const goBack = useStore((s) => s.goBackPreviewTab)
  const goForward = useStore((s) => s.goForwardPreviewTab)
  const closeAll = useStore((s) => s.closeAllPreviewTabs)
  const labelOf = useTabLabel()
  const scrollRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLDivElement | null>(null)

  // `TabStrip.onChange(of: activeId)` — keep the newly active tab centred/visible.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId])

  // `mouseWheelScrollsHorizontally()` — a vertical wheel over the strip scrolls it.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey || e.metaKey) return
      if (el.scrollWidth <= el.clientWidth) return
      e.preventDefault()
      el.scrollLeft += e.deltaY || e.deltaX
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const canBack = historyIndex > 0
  const canForward = historyIndex < history.length - 1

  return (
    <div className="preview-tabs">
      <div className="preview-tab-nav-wrap">
        <button
          className="preview-tab-nav"
          disabled={!canBack}
          onClick={() => goBack()}
          title={tx('Back')}
          aria-label={tx('Back')}
        >
          ‹
        </button>
        <button
          className="preview-tab-nav"
          disabled={!canForward}
          onClick={() => goForward()}
          title={tx('Forward')}
          aria-label={tx('Forward')}
        >
          ›
        </button>
      </div>
      <div className="preview-tab-scroll" ref={scrollRef} role="tablist" aria-label={tx('Preview Tabs')}>
        {tabs.map((tab) => {
          const active = tab.id === activeId
          const closeable = tab.id !== TIMELINE_PREVIEW_TAB_ID
          return (
            <div
              key={tab.id}
              ref={active ? activeRef : undefined}
              className={`preview-tab${active ? ' active' : ''}`}
              role="tab"
              aria-selected={active}
            >
              <button
                className="preview-tab-label"
                onClick={() => selectPreviewTab(tab.id)}
                title={labelOf(tab)}
              >
                {labelOf(tab)}
              </button>
              {closeable && (
                <button
                  className="preview-tab-close"
                  onClick={(e) => {
                    e.stopPropagation()
                    closePreviewTab(tab.id)
                  }}
                  title={tx('Close Tab')}
                  aria-label={tx('Close Tab')}
                >
                  ✕
                </button>
              )}
            </div>
          )
        })}
      </div>
      <div className="preview-tab-overflow">
        <BarMenu label="⋯" title="More" down>
          {(close) => (
            <BarMenuItem
              label={tx('Close All Tabs')}
              disabled={tabs.length <= 1}
              onClick={() => {
                closeAll()
                close()
              }}
            />
          )}
        </BarMenu>
      </div>
    </div>
  )
}
