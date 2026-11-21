/**
 * `TimelineTabBar.swift` — the open-timeline tab strip that `TimelinePaneView` sits above
 * `ToolbarView`, shown while `EditorViewModel.isTimelineTabBarExpanded` holds
 * (`timelineTabBarExpandedOverride ?? timelines.count > 1`).
 *
 * The strip is where timeline CRUD lives now that it exists: activate on click, rename on
 * double-click (the original's `TapGesture(count: 2)` → `InlineRenameField`), close on the
 * hover ✕, `Duplicate`/`Delete Timeline` in the per-tab context menu, a `+` that runs
 * `create_timeline`, and the left `⋯` for `Show All Tabs` / `Close All Tabs`.
 *
 * Everything that edits the document still leaves through the MCP entry point
 * (`create_timeline`, `organize_media`) so it is one undo step with the agent's own edits;
 * only *which tabs are open* rides the dedicated `timeline:tabs` channel, because the
 * original's `closeTimelineTab` is document state that registers no undo at all.
 */
import { useEffect, useRef, useState } from 'react'
import type { TimelineTabOp } from '@shared/api'
import type { Timeline } from '@shared/model'
import { useStore } from './store'
import { activateTimeline } from './actions'
import { t } from './i18n'

/** Where a right-click opened the per-tab menu. */
interface TabMenuState {
  x: number
  y: number
  id: string
}

export function TimelineTabBar(): JSX.Element {
  const snapshot = useStore((s) => s.snapshot)
  const activeId = useStore((s) => s.activeTimelineId)
  const run = useStore((s) => s.run)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [ctx, setCtx] = useState<TabMenuState | null>(null)
  const [more, setMore] = useState(false)
  const skipBlur = useRef(false)
  const activeRef = useRef<HTMLDivElement | null>(null)

  const doc = snapshot?.doc
  const all: Timeline[] = doc?.timelines ?? []
  // Tabs are the *open* list in document order (`editor.openTimelineIds.compactMap`).
  const openIds = doc?.openTimelineIds?.length ? doc.openTimelineIds : all.map((t) => t.id)
  const tabs = openIds
    .map((id) => all.find((t) => t.id === id))
    .filter((t): t is Timeline => t !== undefined)
  const canClose = tabs.length > 1

  // `TabStrip.onChange(of: activeId)` — follow the active tab so it stays in view.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [activeId, tabs.length])

  // Both menus dismiss on a click away or Escape — the contract the clip menu keeps.
  useEffect(() => {
    if (!ctx && !more) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null
      if (target?.closest?.('[data-tabmenu]')) return
      setCtx(null)
      setMore(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setCtx(null)
      setMore(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [ctx, more])

  /**
   * `closeTimelineTab` / `closeOtherTimelineTabs` / `closeAllTimelineTabs` /
   * `openAllTimelineTabs`. The neighbour pick and the "the last tab stays" guard live in
   * main beside the document they edit; a close that hands over the active tab still
   * switches timelines the way every other switch does.
   */
  const tabOp = async (op: TimelineTabOp, timelineId?: string): Promise<void> => {
    const before = useStore.getState().activeTimelineId
    const res = await window.palmier.timelineTabs({ op, timelineId })
    if (!res.ok) {
      useStore.getState().notify(res.error, true)
      return
    }
    if (res.activeTimelineId && res.activeTimelineId !== before) {
      const s = useStore.getState()
      if (s.playing) s.setPlaying(false)
      s.setActiveTimeline(res.activeTimelineId)
    }
  }

  /** `createTimeline` / `duplicateTimeline` with `activate: true` — pause, clear, start at 0. */
  const create = async (from?: string): Promise<void> => {
    const res = await run('create_timeline', from ? { from } : {})
    if (!res) return
    const s = useStore.getState()
    if (s.playing) s.setPlaying(false)
    s.select([])
    s.setPlayhead(0)
  }

  const startRename = (tab: Timeline): void => {
    setDraft(tab.name)
    setRenamingId(tab.id)
  }

  /** `renameTimeline(_:to:)` — trim, and leave the name alone when it did not change. */
  const commitRename = (): void => {
    const id = renamingId
    const before = tabs.find((t) => t.id === id)?.name ?? ''
    const name = draft.trim()
    setRenamingId(null)
    if (!id || !name || name === before) return
    void run('organize_media', { renames: [{ item: id, name }] })
  }

  /** `deleteTimeline(_:)` — refuses the last timeline, undoing restores the tab with it. */
  const deleteTimeline = (id: string): void => {
    void run('organize_media', { deletes: [id] })
  }

  const ctxTab = ctx ? tabs.find((t) => t.id === ctx.id) ?? null : null

  return (
    <div className="tl-tabbar" role="tablist" aria-label={t('Open timelines')}>
      {/* `overflowMenu` — pinned left of the strip, exactly where the original puts it. */}
      <span className="tl-tabbar-more" data-tabmenu="more">
        <button
          className="tl-tab-icon"
          title={t('More')}
          aria-label={t('More')}
          aria-haspopup="menu"
          aria-expanded={more}
          onClick={() => setMore((v) => !v)}
        >
          ⋯
        </button>
        {more && (
          <div className="ctx-menu tl-tabbar-more-menu" data-tabmenu="more" role="menu">
            <button
              className="ctx-item"
              disabled={tabs.length >= all.length}
              onClick={() => {
                setMore(false)
                void tabOp('openAll')
              }}
            >
              {t('Show All Tabs')}
            </button>
            <button
              className="ctx-item"
              disabled={tabs.length <= 1}
              onClick={() => {
                setMore(false)
                void tabOp('closeAll')
              }}
            >
              {t('Close All Tabs')}
            </button>
          </div>
        )}
      </span>

      <div className="tl-tabs">
        {tabs.map((tab) => {
          const isActive = tab.id === activeId
          const renaming = renamingId === tab.id
          const closeable = canClose && !renaming
          return (
            <div
              key={tab.id}
              ref={isActive ? activeRef : undefined}
              role="tab"
              aria-selected={isActive}
              className={`tl-tab${isActive ? ' active' : ''}${closeable ? ' closeable' : ''}`}
              title={tab.name}
              onClick={() => void activateTimeline(tab.id)}
              onDoubleClick={() => startRename(tab)}
              onContextMenu={(e) => {
                e.preventDefault()
                setCtx({ x: e.clientX, y: e.clientY, id: tab.id })
              }}
            >
              {renaming ? (
                <input
                  className="tl-tab-rename"
                  autoFocus
                  value={draft}
                  aria-label={t('Timeline name')}
                  onChange={(e) => setDraft(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onBlur={() => {
                    if (skipBlur.current) {
                      skipBlur.current = false
                      return
                    }
                    commitRename()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                    if (e.key === 'Escape') {
                      skipBlur.current = true
                      setRenamingId(null)
                    }
                  }}
                />
              ) : (
                <span className="tl-tab-name">{tab.name}</span>
              )}
              {closeable && (
                <span
                  className="tl-tab-close"
                  aria-hidden="true"
                  onClick={(e) => {
                    e.stopPropagation()
                    void tabOp('close', tab.id)
                  }}
                >
                  ✕
                </span>
              )}
            </div>
          )
        })}

        {/* `addButton` — "New timeline". */}
        <button
          className="tl-tab-icon tl-tab-add"
          title={t('New timeline')}
          aria-label={t('New timeline')}
          onClick={() => void create()}
        >
          +
        </button>
      </div>

      {ctx && ctxTab && (
        <div
          className="ctx-menu"
          data-tabmenu="ctx"
          role="menu"
          style={{ left: ctx.x, top: ctx.y }}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            className="ctx-item"
            onClick={() => {
              setCtx(null)
              startRename(ctxTab)
            }}
          >
            {t('Rename')}
          </button>
          <button
            className="ctx-item"
            onClick={() => {
              setCtx(null)
              void create(ctxTab.id)
            }}
          >
            {t('Duplicate')}
          </button>
          <div className="ctx-sep" />
          <button
            className="ctx-item"
            disabled={!canClose}
            onClick={() => {
              const id = ctxTab.id
              setCtx(null)
              void tabOp('close', id)
            }}
          >
            {t('Close Tab')}
          </button>
          <button
            className="ctx-item"
            disabled={!canClose}
            onClick={() => {
              const id = ctxTab.id
              setCtx(null)
              void tabOp('closeOthers', id)
            }}
          >
            {t('Close Other Tabs')}
          </button>
          <div className="ctx-sep" />
          <button
            className="ctx-item danger"
            disabled={all.length <= 1}
            title={all.length <= 1 ? t('A project always keeps its last timeline') : undefined}
            onClick={() => {
              const id = ctxTab.id
              setCtx(null)
              deleteTimeline(id)
            }}
          >
            {t('Delete Timeline')}
          </button>
        </div>
      )}
    </div>
  )
}
