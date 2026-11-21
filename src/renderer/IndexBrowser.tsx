/**
 * Index browser — the Media panel's "Index" tab.
 *
 * Port of `IndexTab.swift` (+ `TranscriptBrowser.swift`): two sections, Transcript and
 * Markers, switched by `IndexModeTabs`. The transcript comes from `get_transcript`
 * (`granularity: 'segments'`, the same rows `remove_words` consumes) and the caption groups
 * already on the timeline are offered as alternate sources — `TranscriptSourceMenu`'s
 * fallbacks, built exactly as `TranscriptBrowserNavigation.captionFallbacks` does.
 *
 * When there is no transcript the original swaps in the caption generator inline; here that
 * is a button that opens the Captions tab, which hosts the same generator.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Timeline, Track } from '@shared/model'
import { useStore, useTimeline } from './store'
import { MarkerBrowser } from './MarkerBrowser'
import { formatTimecode } from './timecode'
import { t } from './i18n'

export type IndexSection = 'transcript' | 'markers'

export type TranscriptSource = 'automatic' | 'transcript' | { captions: string }

interface TranscriptRow {
  id: string
  clipId: string
  text: string
  startFrame: number
  endFrame: number
}

interface TranscriptDoc {
  fps: number
  rows: TranscriptRow[]
  sourceTrackId?: string
  sourceCaptionGroupId?: string
}

/** `IndexBrowserSection` */
const SECTIONS: ReadonlyArray<{ id: IndexSection; title: string }> = [
  { id: 'transcript', title: 'Transcript' },
  { id: 'markers', title: 'Markers' }
]

export function IndexModeTabs(props: {
  value: IndexSection
  onChange: (v: IndexSection) => void
}): JSX.Element {
  return (
    <span className="ib-tabs">
      {SECTIONS.map((s) => (
        <button
          key={s.id}
          className={`ib-tab ${props.value === s.id ? 'on' : ''}`}
          onClick={() => props.onChange(s.id)}
        >
          {t(s.title)}
        </button>
      ))}
    </span>
  )
}

// --------------------------------------------------------------------------
// caption sources
// --------------------------------------------------------------------------

const byStartThenId = (a: { startFrame: number; id: string }, b: { startFrame: number; id: string }): number =>
  a.startFrame - b.startFrame || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

const orderedTracks = (timeline: Timeline): Track[] =>
  timeline.tracks.filter((t) => !t.hidden).concat(timeline.tracks.filter((t) => t.hidden))

/** `TranscriptBrowserNavigation.captionFallbacks(in:)` */
function captionFallbacks(timeline: Timeline): TranscriptDoc[] {
  const docs: TranscriptDoc[] = []
  for (const track of orderedTracks(timeline)) {
    const seen = new Set<string>()
    const groupIds = track.clips
      .map((c) => c.captionGroupId)
      .filter((g): g is string => !!g && !seen.has(g) && (seen.add(g), true))
    for (const groupId of groupIds) {
      const rows = track.clips
        .filter((c) => (c.mediaType === 'text' || c.mediaType === 'caption') && c.captionGroupId === groupId)
        .slice()
        .sort(byStartThenId)
        .map((c) => ({
          id: c.id,
          clipId: c.id,
          text: c.textContent ?? '',
          startFrame: c.startFrame,
          endFrame: c.startFrame + c.durationFrames
        }))
      docs.push({ fps: timeline.fps, rows, sourceTrackId: track.id, sourceCaptionGroupId: groupId })
    }
  }
  return docs
}

function trackCode(timeline: Timeline, trackId?: string): string {
  if (!trackId) return ''
  const index = timeline.tracks.findIndex((t) => t.id === trackId)
  return index === -1 ? '' : String(index + 1)
}

// --------------------------------------------------------------------------
// transcript index — `TranscriptBrowserTimelineIndex`
// --------------------------------------------------------------------------

class TranscriptIndex {
  private readonly rows: TranscriptRow[]
  private readonly longestEndingRowByPrefix: number[] = []

  constructor(rows: TranscriptRow[]) {
    this.rows = rows
    if (rows.length) {
      let longestEndingIndex = 0
      for (let index = 0; index < rows.length; index++) {
        if (rows[index].endFrame >= rows[longestEndingIndex].endFrame) longestEndingIndex = index
        this.longestEndingRowByPrefix.push(longestEndingIndex)
      }
    }
  }

  currentRow(frame: number): TranscriptRow | null {
    let lowerBound = 0
    let upperBound = this.rows.length
    while (lowerBound < upperBound) {
      const midpoint = lowerBound + Math.floor((upperBound - lowerBound) / 2)
      if (this.rows[midpoint].startFrame <= frame) lowerBound = midpoint + 1
      else upperBound = midpoint
    }
    if (!lowerBound) return null
    const latestIndex = lowerBound - 1
    const latest = this.rows[latestIndex]
    if (frame < latest.endFrame) return latest
    if (!latestIndex) return null
    const fallback = this.rows[this.longestEndingRowByPrefix[latestIndex - 1]]
    return frame < fallback.endFrame ? fallback : null
  }
}

/** `TranscriptBrowserMetrics.durationLabel` */
function durationLabel(durationFrames: number, fps: number): string | null {
  if (durationFrames <= 0 || fps <= 0) return null
  const seconds = durationFrames / fps
  return Number.isFinite(seconds) ? `${seconds.toFixed(1)}s` : null
}

// --------------------------------------------------------------------------
// transcript document from get_transcript
// --------------------------------------------------------------------------

interface TranscriptPayload {
  fps?: number
  clips?: Array<{
    clipId?: string
    segments?: unknown[][]
    words?: unknown[][]
  }>
  skipped?: Array<{ file: string; reason: string }>
}

function rowsFromPayload(payload: TranscriptPayload): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (const clip of payload.clips ?? []) {
    const clipId = String(clip.clipId ?? '')
    const source = clip.segments ?? clip.words ?? []
    for (let i = 0; i < source.length; i++) {
      const row = source[i]
      if (!Array.isArray(row) || row.length < 3) continue
      const text = String(row[1] ?? '').trim()
      const startFrame = Number(row[2])
      if (!text || !Number.isFinite(startFrame)) continue
      const endFrame = row.length > 3 && Number.isFinite(Number(row[3])) ? Number(row[3]) : startFrame
      rows.push({
        id: `${clipId}:${startFrame}:${i}`,
        clipId,
        text,
        startFrame: Math.max(0, Math.round(startFrame)),
        endFrame: Math.max(0, Math.round(endFrame))
      })
    }
  }
  return rows.sort(byStartThenId)
}

// --------------------------------------------------------------------------
// browser
// --------------------------------------------------------------------------

export function IndexBrowser(props: { onOpenCaptions: () => void }): JSX.Element {
  const timeline = useTimeline()
  const run = useStore((s) => s.run)
  const playhead = useStore((s) => s.playhead)
  const selection = useStore((s) => s.selection)

  const [section, setSection] = useState<IndexSection>('transcript')
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<TranscriptSource>('automatic')
  const [transcript, setTranscript] = useState<TranscriptDoc | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const [jumpTarget, setJumpTarget] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const timelineId = timeline?.id ?? null
  const captionSources = useMemo(
    () => (timeline ? captionFallbacks(timeline) : []),
    [timeline]
  )

  // Word→project-frame mapping depends on clip placement, trim and speed; anything else
  // (a marker, a colour) leaves the transcript valid, so only this signature reloads it.
  const clipSig = useMemo(() => {
    if (!timeline) return ''
    return timeline.tracks
      .flatMap((t) => t.clips)
      .map((c) => `${c.id},${c.startFrame},${c.durationFrames},${c.trimStartFrame ?? 0},${c.speed ?? 1}`)
      .join(';')
  }, [timeline])

  // Load (or reload) the transcript whenever the timeline's clip layout changes.
  useEffect(() => {
    if (!timelineId || !clipSig) return
    if (loadedFor === clipSig) return
    let alive = true
    setLoading(true)
    void run('get_transcript', { granularity: 'segments' })
      .then((res) => {
        if (!alive) return
        if (!res || res.isError) setTranscript(null)
        else {
          try {
            setTranscript({
              fps: timeline?.fps ?? 30,
              rows: rowsFromPayload(JSON.parse(res.text) as TranscriptPayload)
            })
          } catch {
            setTranscript(null)
          }
        }
        setLoadedFor(clipSig)
        setLoading(false)
      })
      .catch(() => {
        if (!alive) return
        setTranscript(null)
        setLoadedFor(clipSig)
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [timelineId, clipSig, loadedFor, run, timeline?.fps])

  // Switching timelines drops any caption source that no longer exists.
  useEffect(() => {
    setSource('automatic')
  }, [timelineId])

  const displayed: TranscriptDoc | null = (() => {
    if (source === 'automatic') return transcript ?? captionSources[0] ?? null
    if (source === 'transcript') return transcript
    return captionSources.find((c) => c.sourceCaptionGroupId === source.captions) ?? null
  })()

  // The menu shows only what the original does: "Transcript" plus a row per caption group.
  // `automatic` is not a menu entry — it resolves to whichever source is on screen.
  const sourceValue =
    source === 'automatic'
      ? transcript
        ? 'transcript'
        : (captionSources[0]?.sourceCaptionGroupId ?? 'transcript')
      : source === 'transcript'
        ? 'transcript'
        : source.captions

  const rows = useMemo(() => {
    const all = displayed?.rows ?? []
    const q = query.trim().toLowerCase()
    return q ? all.filter((r) => r.text.toLowerCase().includes(q)) : all
  }, [displayed, query])

  const index = useMemo(() => new TranscriptIndex(displayed?.rows ?? []), [displayed])
  const currentRow = index.currentRow(Math.round(playhead))
  const fps = displayed?.fps ?? timeline?.fps ?? 30

  // `TranscriptJumpToPlayheadButton` — scroll the row under the playhead into view.
  const jumpToPlayhead = (): void => {
    if (!currentRow) return
    setQuery('')
    setJumpTarget(currentRow.id)
  }

  useEffect(() => {
    if (!jumpTarget) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(jumpTarget)}"]`)
    el?.scrollIntoView({ block: 'center' })
    setJumpTarget(null)
  }, [jumpTarget, rows.length])

  /** `TranscriptBrowserRow.select()` — the clip and its link partners, then seek. */
  const selectRow = (row: TranscriptRow): void => {
    const s = useStore.getState()
    const tl = s.snapshot?.doc.timelines.find((t) => t.id === s.activeTimelineId)
    const clip = tl?.tracks.flatMap((t) => t.clips).find((c) => c.id === row.clipId)
    let ids = [row.clipId]
    if (clip?.linkGroupId) {
      ids = tl
        ? tl.tracks.flatMap((t) => t.clips)
            .filter((c) => c.linkGroupId === clip.linkGroupId)
            .map((c) => c.id)
        : ids
    }
    s.setMarkerSel([])
    s.select(ids)
    s.setPlayhead(row.startFrame)
  }

  const tabs = (
    <IndexModeTabs
      value={section}
      onChange={(v) => {
        setSection(v)
        setQuery('')
      }}
    />
  )

  if (!timeline) return <div className="ib-pane" />

  return (
    <div className="ib-root">
      {section === 'markers' ? (
        <MarkerBrowser tabs={tabs} />
      ) : (
        <div className="ib-pane">
          <div className="ib-toolbar">
            {tabs}
            <span className="spacer" />
            {captionSources.length > 0 && (
              <select
                className="ib-source"
                value={sourceValue}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === 'transcript') setSource('transcript')
                  else setSource({ captions: v })
                }}
              >
                <option value="transcript">{t('Transcript')}</option>
                {captionSources.map((c) => (
                  <option key={c.sourceCaptionGroupId} value={c.sourceCaptionGroupId}>
                    Caption {trackCode(timeline, c.sourceTrackId)}
                  </option>
                ))}
              </select>
            )}
            <input
              className="ib-search"
              placeholder={t('Search…')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              className="ib-filter"
              title={t('Jump to Playhead')}
              disabled={!currentRow}
              onClick={jumpToPlayhead}
            >
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <rect x="2" y="4.5" width="12" height="7" fill="none" stroke="currentColor" strokeWidth="1.2" />
                <path d="M8 1.5v13" stroke="currentColor" strokeWidth="1.2" />
              </svg>
            </button>
          </div>

          <div className="ib-body" ref={listRef}>
            {loading ? (
              <div className="ib-none">{t('Loading transcript…')}</div>
            ) : !displayed || displayed.rows.length === 0 ? (
              <div className="ib-empty">
                <strong>{t('No transcript yet')}</strong>
                <span>{t("Transcribe the timeline's spoken audio to browse it here.")}</span>
                <button className="btn primary" onClick={props.onOpenCaptions}>
                  {t('Generate captions')}
                </button>
              </div>
            ) : rows.length === 0 ? (
              <div className="ib-none">No matches for “{query.trim()}”</div>
            ) : (
              <ul className="ib-rows">
                {rows.map((row) => {
                  const isCurrent = currentRow?.id === row.id
                  const active = selection.includes(row.clipId)
                  return (
                    <li
                      key={row.id}
                      data-row={row.id}
                      className={`ib-row ${active ? 'is-active' : ''}`}
                      onClick={() => selectRow(row)}
                    >
                      <span className="ib-time">{formatTimecode(row.startFrame, fps)}</span>
                      <span className="ib-dur">{durationLabel(row.endFrame - row.startFrame, fps) ?? ''}</span>
                      <span className={`ib-text ${isCurrent ? 'now' : ''}`}>{row.text}</span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
