/**
 * Marker browser — the Index tab's "Markers" section.
 *
 * Port of `Sources/PalmierPro/MediaPanel/IndexTab/MarkerBrowser.swift`: a searchable,
 * status-filterable list of the timeline's markers where each row can change the colour,
 * name target, time, duration, status or comment — or delete the marker. Every mutation is
 * a `manage_markers` call, so the browser, the ruler's popover and an MCP agent all write
 * the same document through the same validation. Clearing a comment needs `comment: ''` to
 * survive the tool door, which is exactly what `executeTool(..., 'manual')` preserves.
 *
 * `MarkerThumbnailView` is the one piece that needs care: compositing seeks the *shared*
 * `<video>` elements the preview uses, so renders are queued one at a time, skipped while
 * the preview is playing, and cached per `(timelineId, frame)`.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { MarkerStatus, ProjectFile, Timeline, TimelineMarker } from '@shared/model'
import { useStore, useTimeline, useDoc } from './store'
import { formatTimecode, parseTimecode } from './timecode'
import { compositeInto } from './compositor'
import { MARKER_PRESET_COLORS, rgbaToHex } from './MarkerEditor'
import { t } from './i18n'

/** `TimelineMarker.Status.titleKey` */
const STATUS_TITLE: Record<MarkerStatus, string> = {
  open: 'Open',
  review: 'Review',
  resolved: 'Resolved'
}

/** `AppTheme.Status.pendingColor` / `.warningColor` / `.successColor` (dark variants). */
const STATUS_COLOR: Record<MarkerStatus, string> = {
  open: '#ffd60a',
  review: '#ff9f0a',
  resolved: '#4fb85f'
}

const STATUSES: readonly MarkerStatus[] = ['open', 'review', 'resolved']

/** `AppTheme.MediaPanel.markerIndexThumbnailHeight` (62) trimmed to 52 so the row's
 *  controls fit the 264 px media column this port uses. */
const THUMB_H = 52

// --------------------------------------------------------------------------
// thumbnails
// --------------------------------------------------------------------------

/** `MarkerThumbnailMetrics.size` — width follows the timeline's aspect ratio. */
function thumbWidth(timeline: Timeline): number {
  if (timeline.height <= 0) return THUMB_H
  return Math.max(8, Math.round((timeline.width * THUMB_H) / timeline.height))
}

const thumbCache = new Map<string, string>()
let thumbChain: Promise<unknown> = Promise.resolve()

/** Serialise thumbnail renders — they all seek the same shared `<video>` elements. */
function queue<T>(work: () => Promise<T>): Promise<T> {
  const next = thumbChain.then(work, work)
  thumbChain = next.catch(() => undefined)
  return next
}

function MarkerThumbnail({
  doc,
  timeline,
  frame
}: {
  doc: ProjectFile
  timeline: Timeline
  frame: number
}): JSX.Element {
  const playing = useStore((s) => s.playing)
  const key = `${timeline.id}:${frame}`
  const [url, setUrl] = useState<string | null>(() => thumbCache.get(key) ?? null)

  useEffect(() => {
    const hit = thumbCache.get(key)
    if (hit) {
      setUrl(hit)
      return
    }
    // Never fight the preview: it is driving the same video elements frame by frame.
    if (playing) return
    const width = thumbWidth(timeline)
    let alive = true
    void queue(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = THUMB_H
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      await compositeInto({ doc, timeline, frame, ctx, outW: width, outH: THUMB_H })
      const data = canvas.toDataURL('image/png')
      thumbCache.set(key, data)
      if (alive) setUrl(data)
    }).catch(() => undefined)
    return () => {
      alive = false
    }
  }, [key, playing, doc, timeline, frame])

  return (
    <div className="ibm-thumb" style={{ width: thumbWidth(timeline), height: THUMB_H }}>
      {url && <img src={url} alt="" />}
    </div>
  )
}

// --------------------------------------------------------------------------
// shared bits
// --------------------------------------------------------------------------

/** Closes on outside mousedown or Escape — the popover behind each row's buttons. */
function Popover({
  onClose,
  children
}: {
  onClose: () => void
  children: ReactNode
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && ref.current.contains(e.target as Node)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])
  return (
    <div className="ib-pop" ref={ref}>
      {children}
    </div>
  )
}

/** `MarkerBrowserNavigation.sortedMarkers` — filter, then order by `(startFrame, id)`. */
export function sortedMarkers(
  markers: readonly TimelineMarker[],
  query: string,
  status: MarkerStatus | null
): TimelineMarker[] {
  const q = query.trim()
  return markers
    .filter(
      (m) =>
        (status === null || m.status === status) &&
        (q === '' ||
          m.name.toLowerCase().includes(q.toLowerCase()) ||
          m.comment.toLowerCase().includes(q.toLowerCase()))
    )
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function StatusMenu({
  value,
  onPick,
  onClose
}: {
  value: MarkerStatus
  onPick: (s: MarkerStatus) => void
  onClose: () => void
}): JSX.Element {
  return (
    <Popover onClose={onClose}>
      {STATUSES.map((s) => (
        <button
          key={s}
          className="ctx-item"
          onClick={() => {
            onPick(s)
            onClose()
          }}
        >
          <span className="ib-check">{value === s ? '✓' : ' '}</span>
          {t(STATUS_TITLE[s])}
        </button>
      ))}
    </Popover>
  )
}

function ColorMenu({
  value,
  onPick,
  onClose
}: {
  value: string
  onPick: (hex: string) => void
  onClose: () => void
}): JSX.Element {
  return (
    <Popover onClose={onClose}>
      <div className="ib-swatches">
        {MARKER_PRESET_COLORS.map((hex) => (
          <button
            key={hex}
            className={`ib-swatch ${hex.toUpperCase() === value.toUpperCase() ? 'on' : ''}`}
            style={{ background: hex }}
            title={hex}
            onClick={() => {
              onPick(hex)
              onClose()
            }}
          />
        ))}
      </div>
    </Popover>
  )
}

// --------------------------------------------------------------------------
// row
// --------------------------------------------------------------------------

function MarkerRow({
  marker,
  fps,
  doc,
  timeline
}: {
  marker: TimelineMarker
  fps: number
  doc: ProjectFile
  timeline: Timeline
}): JSX.Element {
  const run = useStore((s) => s.run)
  const selected = useStore((s) => s.markerSel.includes(marker.id))
  const [popup, setPopup] = useState<'status' | 'color' | null>(null)
  const [timeDraft, setTimeDraft] = useState<string | null>(null)
  const [durDraft, setDurDraft] = useState<string | null>(null)
  const [comment, setComment] = useState(marker.comment)
  const [commentFocused, setCommentFocused] = useState(false)

  // Keep the box in step with the document while nobody is typing in it.
  useEffect(() => {
    if (commentFocused) return
    setComment(marker.comment)
  }, [marker.comment, commentFocused])

  const stillThere = (): boolean => timeline.markers.some((m) => m.id === marker.id)

  /** `select(seek:)` */
  const select = (seek = true): void => {
    const s = useStore.getState()
    s.select([]) // clears clips *and* markers, exactly like the original
    s.setMarkerSel([marker.id])
    if (seek) s.setPlayhead(marker.startFrame)
  }

  const patch = async (fields: Record<string, unknown>): Promise<void> => {
    await run('manage_markers', { action: 'update', markerId: marker.id, ...fields })
  }

  const durationLabel =
    marker.durationFrames > 0 && fps > 0
      ? `${(marker.durationFrames / fps).toFixed(1)}s`
      : '-'

  const commitTime = (): void => {
    const raw = timeDraft
    setTimeDraft(null)
    if (raw === null) return
    const frames = parseTimecode(raw, fps)
    if (frames === null || frames === marker.startFrame) return
    void patch({ startFrame: Math.max(0, Math.round(frames)) })
  }

  const commitDuration = (): void => {
    const raw = durDraft
    setDurDraft(null)
    if (raw === null) return
    const seconds = parseFloat(raw.replace(/s$/i, ''))
    if (!Number.isFinite(seconds) || seconds < 0) return
    const frames = Math.max(0, Math.round(seconds * fps))
    if (frames === marker.durationFrames) return
    void patch({ durationFrames: frames })
  }

  const commitComment = (): void => {
    if (!stillThere()) return
    if (comment === marker.comment) return
    void patch({ comment })
  }

  const remove = (): void => {
    void run('manage_markers', { action: 'delete', markerId: marker.id })
  }

  return (
    <li
      className={`ibm-row ${selected ? 'is-active' : ''}`}
      onMouseDown={() => select(false)}
      onClick={() => select(true)}
    >
      <MarkerThumbnail doc={doc} timeline={timeline} frame={marker.startFrame} />

      <div className="ibm-main">
        <div className="ibm-top">
          <span className="ibm-flag-wrap">
            <button
              className="ibm-flag"
              style={{ background: rgbaToHex(marker.color) }}
              title={t('Color')}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                setPopup(popup === 'color' ? null : 'color')
              }}
            />
            {popup === 'color' && (
              <ColorMenu
                value={rgbaToHex(marker.color)}
                onPick={(hex) => void patch({ color: hex })}
                onClose={() => setPopup(null)}
              />
            )}
          </span>

          <span className="ibm-name" title={marker.name}>
            {marker.name}
          </span>
        </div>

        <div className="ibm-actions" onMouseDown={(e) => e.stopPropagation()}>
            <input
              className="ibm-field ibm-time"
              value={timeDraft ?? formatTimecode(marker.startFrame, fps)}
              title={t('Time')}
              onFocus={() => select(false)}
              onChange={(e) => setTimeDraft(e.target.value)}
              onBlur={commitTime}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setTimeDraft(null)
              }}
              onClick={(e) => e.stopPropagation()}
            />
            <input
              className="ibm-field ibm-dur"
              value={durDraft ?? durationLabel}
              title={t('Duration')}
              onFocus={() => select(false)}
              onChange={(e) => setDurDraft(e.target.value)}
              onBlur={commitDuration}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setDurDraft(null)
              }}
              onClick={(e) => e.stopPropagation()}
            />
            <span className="ibm-status-wrap">
              <button
                className="ibm-status"
                style={{ color: STATUS_COLOR[marker.status] }}
                title={`Status: ${t(STATUS_TITLE[marker.status])}`}
                onClick={(e) => {
                  e.stopPropagation()
                  setPopup(popup === 'status' ? null : 'status')
                }}
              >
                ●
              </button>
              {popup === 'status' && (
                <StatusMenu
                  value={marker.status}
                  onPick={(s) => void patch({ status: s })}
                  onClose={() => setPopup(null)}
                />
              )}
            </span>
            <button className="ibm-icon" title={t('Delete Marker')} onClick={remove}>
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <path
                  d="M3 4h10M6.5 4V2.8h3V4M4.4 4l.6 9.2h6l.6-9.2M6.6 6.4v4.4M9.4 6.4v4.4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>

        <textarea
          className="ibm-comment"
          placeholder={t('Add a comment')}
          value={comment}
          rows={2}
          title={comment}
          onFocus={() => {
            setCommentFocused(true)
            select(false)
          }}
          onChange={(e) => setComment(e.target.value)}
          onBlur={() => {
            setCommentFocused(false)
            commitComment()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setComment(marker.comment)
              ;(e.target as HTMLTextAreaElement).blur()
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              ;(e.target as HTMLTextAreaElement).blur()
            }
          }}
          onClick={(e) => e.stopPropagation()}
        />
      </div>
    </li>
  )
}

// --------------------------------------------------------------------------
// browser
// --------------------------------------------------------------------------

export function MarkerBrowser(props: { tabs: ReactNode }): JSX.Element {
  const timeline = useTimeline()
  const doc = useDoc()
  const markerSel = useStore((s) => s.markerSel)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<MarkerStatus | null>(null)
  const [filterOpen, setFilterOpen] = useState(false)

  const markers = timeline?.markers ?? []
  const rows = useMemo(
    () => sortedMarkers(markers, query, status),
    [markers, query, status]
  )

  if (!timeline || !doc) return <div className="ib-empty" />

  const hasMarkers = markers.length > 0
  const emptyText = query.trim()
    ? `No matches for “${query.trim()}”`
    : t('No markers match this filter.')

  return (
    <div className="ib-pane">
      <div className="ib-toolbar">
        {props.tabs}
        <span className="spacer" />
        <input
          className="ib-search"
          placeholder={t('Search…')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="ib-filter-wrap">
          <button
            className={`ib-filter ${status ? 'on' : ''}`}
            style={status ? { color: STATUS_COLOR[status] } : undefined}
            title={t('Filter markers by status')}
            aria-label={t('Status Filter')}
            onClick={() => setFilterOpen((v) => !v)}
          >
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path d="M2 3h12l-4.4 5.1v4.6l-3.2-1.6V8.1z" fill="currentColor" />
            </svg>
          </button>
          {filterOpen && (
            <Popover onClose={() => setFilterOpen(false)}>
              <button
                className="ctx-item"
                onClick={() => {
                  setStatus(null)
                  setFilterOpen(false)
                }}
              >
                <span className="ib-check">{status === null ? '✓' : ' '}</span>
                {t('All Statuses')}
              </button>
              {STATUSES.map((s) => (
                <button
                  key={s}
                  className="ctx-item"
                  onClick={() => {
                    setStatus(s)
                    setFilterOpen(false)
                  }}
                >
                  <span className="ib-check">{status === s ? '✓' : ' '}</span>
                  {t(STATUS_TITLE[s])}
                </button>
              ))}
            </Popover>
          )}
        </span>
      </div>

      <div className="ib-body">
        {!hasMarkers ? (
          <div className="ib-empty">
            <span className="ib-empty-flag" />
            <strong>{t('No markers')}</strong>
            <span>{t('Press M in the timeline to add a marker.')}</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="ib-none">{emptyText}</div>
        ) : (
          <ul className="ib-markers">
            {rows.map((m) => (
              <MarkerRow key={m.id} marker={m} fps={timeline.fps} doc={doc} timeline={timeline} />
            ))}
          </ul>
        )}
        {markerSel.length > 1 && <div className="ib-note">{markerSel.length} markers selected</div>}
      </div>
    </div>
  )
}
