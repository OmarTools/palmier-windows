/**
 * ExportDialog — port of `Export/ExportView.swift`, the sheet the title-bar Export
 * button opens (`EditorViewModel.showExportDialog`).
 *
 * Left pane (600 px): destination picker, the per-destination settings, and the bottom
 * bar (duration/size summary, Close, Export). Right pane (420 px): the Export Queue,
 * fed straight from the main process's `ExportQueue` — the original reads that queue
 * in-process from the sheet.
 *
 * Submitting opens a save dialog first and then queues `export_project`, the same tool
 * the agent calls, so a click and an MCP request produce identical jobs.
 *
 * Deviation (see README): the HEVC 10-bit HDR encode runs through FFmpeg (`libx265`
 * Main10 plus a zscale SDR->BT.2020 HLG conversion) because this port has no
 * AVAssetWriter, so its bitrate/grain handling differs slightly from the original's
 * VideoToolbox encode while the colour pipeline stays the same.
 */
import { useEffect, useState } from 'react'
import type { AppPaths, ExportJobRow, PalmierSummary } from '@shared/api'
import { useStore, useTimeline, timelineFrames } from './store'
import { formatTimecode } from './timecode'
import { t as tx } from './i18n'

type Destination = 'video' | 'timeline' | 'palmier'
type TimelineFormat = 'xml' | 'fcpxml'
type FcpxmlTarget = 'resolve' | 'fcp'
type FcpxmlVersion = '1.10' | '1.11' | '1.12' | '1.13' | '1.14'
type Codec = 'H.264' | 'H.265' | 'ProRes' | 'HEVC 10-bit HDR'
type Resolution = '720p' | '1080p' | '2K' | '4K' | 'Match Timeline'

const DESTINATIONS: { id: Destination; label: string }[] = [
  { id: 'video', label: 'Video' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'palmier', label: 'Palmier Project' }
]

const CODECS: Codec[] = ['H.264', 'H.265', 'ProRes', 'HEVC 10-bit HDR']
const RESOLUTIONS: Resolution[] = ['720p', '1080p', '2K', '4K', 'Match Timeline']

/** `ExportResolution.shortSidePixels` — the side scaled to, before aspect is reapplied. */
const SHORT_SIDE: Record<string, number> = { '720p': 720, '1080p': 1080, '2K': 1440, '4K': 2160 }
const CONTAINER: Record<Codec, string> = {
  'H.264': 'MPEG-4 (.mp4)',
  'H.265': 'MPEG-4 (.mp4)',
  ProRes: 'QuickTime (.mov)',
  'HEVC 10-bit HDR': 'QuickTime (.mov)'
}
const FILE_EXT: Record<Codec, string> = {
  'H.264': 'mp4', 'H.265': 'mp4', ProRes: 'mov', 'HEVC 10-bit HDR': 'mov'
}
/** `ExportView.estimatedFileSize` - bytes per second per megapixel of output. */
const BYTES_PER_SEC_PER_MP: Record<Codec, number> = {
  'H.264': 0.63e6, 'H.265': 0.32e6, ProRes: 9.0e6, 'HEVC 10-bit HDR': 0.45e6
}

/** `TimelineExportFormat` — label, extension, the "v4" tag XMEML carries, blurb, compatibility. */
const FORMATS: Record<TimelineFormat, { label: string; ext: string; version: string; summary: string; compatibility: string }> = {
  xml: {
    label: 'XMEML',
    ext: '.xml',
    version: 'v4',
    summary:
      'Older interchange format, best when Premiere Pro is the destination. Supports basic edits and keyframes, but not text, color, effects, edge softness, or edge rounding.',
    compatibility: 'Premiere Pro and DaVinci Resolve'
  },
  fcpxml: {
    label: 'FCPXML',
    ext: '.fcpxml',
    version: '',
    summary:
      'Newer timeline format with better support for DaVinci Resolve and Final Cut Pro. Supports basic edits, keyframes, and text, but not color, effects, edge softness, or edge rounding.',
    compatibility: 'DaVinci Resolve and Final Cut Pro'
  }
}

/** `FCPXMLTarget.displayName` */
const TARGETS: { id: FcpxmlTarget; name: string }[] = [
  { id: 'resolve', name: 'DaVinci Resolve' },
  { id: 'fcp', name: 'Final Cut Pro' }
]

/** `FCPXMLVersion.compatibilityNote` - 1.10 is the broadest, higher needs newer apps. */
const FCPXML_VERSIONS: { id: FcpxmlVersion; note: string }[] = [
  { id: '1.10', note: 'DaVinci Resolve 18+, Final Cut Pro 10.6+' },
  { id: '1.11', note: 'DaVinci Resolve 21+, Final Cut Pro 10.7+' },
  { id: '1.12', note: 'DaVinci Resolve 21+, Final Cut Pro 10.8+' },
  { id: '1.13', note: 'DaVinci Resolve 21+, Final Cut Pro 11+' },
  { id: '1.14', note: 'DaVinci Resolve 21+, Final Cut Pro 12+' }
]

const RUNNING = new Set(['waiting', 'queued', 'preparing', 'exporting', 'canceling'])

/** `exportStatusIcon` / `exportStatusLabel` from `ExportView`. */
const STATUS_ICON: Record<string, string> = {
  waiting: '◷',
  queued: '◷',
  preparing: '↑',
  exporting: '↑',
  canceling: '↑',
  completed: '✓',
  failed: '!',
  canceled: '✕'
}
const STATUS_LABEL: Record<string, string> = {
  waiting: 'Queued',
  queued: 'Queued',
  preparing: 'Preparing',
  exporting: 'Rendering',
  canceling: 'Canceling',
  completed: 'Completed',
  failed: 'Failed',
  canceled: 'Canceled'
}

function joinPath(dir: string, name: string): string {
  const sep = window.palmier.platform === 'win32' ? '\\' : '/'
  return dir.replace(/[\\/]+$/, '') + sep + name
}

/** `ExportResolution.renderSize(for:)` — scale the short side to target, keep it even. */
function renderSize(resolution: Resolution, width: number, height: number): { w: number; h: number } {
  const shortSide = SHORT_SIDE[resolution]
  if (!shortSide) return evenSize(width, height)
  const canvasShort = Math.min(width, height)
  if (canvasShort <= 0) return { w: width, h: height }
  const scale = shortSide / canvasShort
  return evenSize(width * scale, height * scale)
}

function evenSize(w: number, h: number): { w: number; h: number } {
  return { w: Math.max(2, Math.round(w / 2) * 2), h: Math.max(2, Math.round(h / 2) * 2) }
}

/** `ExportView.estimatedFileSize` — bitrate scales with output pixel area. */
function estimateVideoBytes(codec: Codec, seconds: number, out: { w: number; h: number }): number {
  const megapixels = (out.w * out.h) / 1e6
  return BYTES_PER_SEC_PER_MP[codec] * Math.max(0.1, megapixels) * Math.max(0, seconds)
}

/** `ByteCountFormatter … countStyle: .file`, 1024-based. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} bytes`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`
}

function FolderGlyph(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M1.9 4.4a.9.9 0 0 1 .9-.9h2.9l1.4 1.7h6.1a.9.9 0 0 1 .9.9v6.1a.9.9 0 0 1-.9.9H2.8a.9.9 0 0 1-.9-.9z" />
    </svg>
  )
}

function TrashGlyph(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M2.8 4.3h10.4M6.3 4.3V2.9h3.4v1.4M4.6 4.3l.6 8.8h5.6l.6-8.8" />
    </svg>
  )
}

/**
 * One `ExportQueue` row — `exportLogRow(_:)` in `ExportView` — plus this port's detail
 * strip underneath: failed jobs show their reason inline (not just in a hover title), and
 * a job with `warnings` gets a toggle that expands the actual warning texts, so
 * "2 warnings" is always something you can read rather than a dead count.
 */
function QueueRow(props: { job: ExportJobRow; expanded: boolean; onToggle: () => void }): JSX.Element {
  const { job, expanded, onToggle } = props
  const label = tx(STATUS_LABEL[job.status] ?? job.status)
  const time = job.createdAt
    ? new Date(job.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : ''
  const warnings = job.warnings ?? []

  const act = ((): JSX.Element | null => {
    const call = (name: string, args: Record<string, unknown>): void => {
      void window.palmier.invokeTool(name, args)
    }
    switch (job.status) {
      case 'waiting':
      case 'queued':
        return (
          <button className="icon" title={tx('Remove from Queue')} aria-label={tx('Remove from Queue')}
            onClick={() => call('manage_exports', { action: 'cancel', jobId: job.jobId })}>
            ✕
          </button>
        )
      case 'preparing':
      case 'exporting':
        return (
          <button className="icon" title={tx('Cancel Export')} aria-label={tx('Cancel Export')}
            onClick={() => call('manage_exports', { action: 'cancel', jobId: job.jobId })}>
            ■
          </button>
        )
      case 'completed':
        return (
          <button className="icon" title={tx('Reveal in Explorer')} aria-label={tx('Reveal in Explorer')}
            onClick={() => void window.palmier.showItem(job.path)}>
            <FolderGlyph />
          </button>
        )
      case 'failed':
      case 'canceled':
        return (
          <button className="icon" title={tx('Dismiss')} aria-label={tx('Dismiss')}
            onClick={() => void window.palmier.clearFinishedExports(job.jobId)}>
            ✕
          </button>
        )
      default:
        return null // canceling — nothing to press yet
    }
  })()

  return (
    <div className="ex-log-entry" data-job={job.jobId}>
      <div className="ex-log-row" title={job.error || job.path}>
        <span className="ex-time">{time}</span>
        <span className={`ex-status ${job.status}`} title={label} aria-label={label}>
          {STATUS_ICON[job.status] ?? '•'}
        </span>
        <span className="ex-name">{job.filename}</span>
        <span className="ex-prog">
          {job.status === 'exporting' ? <i style={{ width: `${Math.min(100, Math.max(0, job.progress))}%` }} /> : null}
        </span>
        <span className="ex-pct">{job.status === 'exporting' ? `${job.progress}%` : ''}</span>
        <span className="ex-act">{act}</span>
      </div>
      {job.status === 'failed' && job.error ? <p className="ex-err">{job.error}</p> : null}
      {warnings.length ? (
        <button
          className={`ex-warn-toggle ${expanded ? 'on' : ''}`}
          aria-expanded={expanded}
          title={warnings.join('\n')}
          onClick={onToggle}
        >
          ⚠ {warnings.length} warning{warnings.length === 1 ? '' : 's'}
        </button>
      ) : null}
      {expanded && warnings.length ? (
        <ul className="ex-warn-list">
          {warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export function ExportDialog(): JSX.Element | null {
  const open = useStore((s) => s.exportOpen)
  const setOpen = useStore((s) => s.setExportOpen)
  const snapshot = useStore((s) => s.snapshot)
  const exportJobs = useStore((s) => s.exportJobs)
  const exportFocusJob = useStore((s) => s.exportFocusJob)
  const timeline = useTimeline()

  const [destination, setDestination] = useState<Destination>('video')
  const [format, setFormat] = useState<TimelineFormat>('fcpxml')
  const [target, setTarget] = useState<FcpxmlTarget>('resolve')
  const [fcpxmlVersion, setFcpxmlVersion] = useState<FcpxmlVersion>('1.10')
  const [codec, setCodec] = useState<Codec>('H.264')
  const [resolution, setResolution] = useState<Resolution>('Match Timeline')
  const [timelineId, setTimelineId] = useState<string>('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [paths, setPaths] = useState<AppPaths | null>(null)
  const [summary, setSummary] = useState<PalmierSummary | null>(null)
  const [preflight, setPreflight] = useState<{ warnings: string[] } | null>(null)
  const [expandedJobs, setExpandedJobs] = useState<ReadonlySet<string>>(new Set())

  const timelines = snapshot?.doc.timelines ?? []
  const exportTimeline =
    timelines.find((t) => t.id === timelineId) ?? timeline ?? timelines[0] ?? null

  // `ExportView.task` resets every picker when the sheet is presented.
  useEffect(() => {
    if (!open) return
    setDestination('video')
    setFormat('fcpxml')
    setTarget('resolve')
    setFcpxmlVersion('1.10')
    setCodec('H.264')
    setResolution('Match Timeline')
    setTimelineId(useStore.getState().activeTimelineId ?? '')
    setError(null)
    setSubmitting(false)
    setSummary(null)
    setPreflight(null)
    void useStore.getState().refreshExports()
    void window.palmier.appPaths().then((p) => setPaths(p))
  }, [open])

  // The toast's "Show warnings" action and the chip's warning count land here: expand
  // that job's row, bring it into view, then consume the focus request.
  useEffect(() => {
    if (!open || !exportFocusJob) return
    const jobId = exportFocusJob
    setExpandedJobs((prev) => new Set(prev).add(jobId))
    useStore.setState({ exportFocusJob: null })
    const id = window.setTimeout(() => {
      document
        .querySelector(`.ex-log-entry[data-job="${jobId}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    }, 50)
    return () => window.clearTimeout(id)
  }, [open, exportFocusJob])

  // Palmier summary is only worth computing for the destination that shows it.
  useEffect(() => {
    if (!open || destination !== 'palmier') return
    let alive = true
    void window.palmier.exportSummary().then((s) => {
      if (alive) setSummary(s)
    })
    return () => {
      alive = false
    }
  }, [open, destination])

  // Pre-flight: video exports build the ffmpeg graph without rendering (dryRun) and
  // list every approximation the render would make — skipped text animation, square
  // corners, frozen keyframes. The warnings appear BEFORE the Export button instead
  // of being buried in the finished job's list 125 seconds later.
  useEffect(() => {
    if (!open || destination !== 'video' || !exportTimeline) {
      setPreflight(null)
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      void window.palmier
        .invokeTool('export_project', {
          mode: 'video', codec, resolution, timelineId: exportTimeline.id, dryRun: true
        })
        .then((res) => {
          if (!alive) return
          if (res.isError) {
            setPreflight(null)
            return
          }
          try {
            const parsed = JSON.parse(res.text) as { warnings?: string[] }
            setPreflight({ warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [] })
          } catch {
            setPreflight(null)
          }
        })
        .catch(() => {
          if (alive) setPreflight(null)
        })
    }, 250)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [open, destination, codec, resolution, exportTimeline?.id])

  const hasActivity = exportJobs.some((j) => RUNNING.has(j.status))
  const pending = exportJobs.filter((j) => j.status === 'waiting' || j.status === 'queued').length
  const finishedCount = exportJobs.filter((j) => !RUNNING.has(j.status)).length

  const startExport = async (): Promise<void> => {
    if (submitting || !exportTimeline) return
    setError(null)
    const ext =
      destination === 'video'
        ? FILE_EXT[codec]
        : destination === 'timeline'
          ? (format === 'xml' ? 'xml' : 'fcpxml')
          : 'palmier'
    const base =
      destination === 'palmier'
        ? (snapshot?.projectName || 'Untitled').replace(/\.palmier$/i, '')
        : exportTimeline.name || 'Timeline'
    const filterName =
      destination === 'video'
        ? (codec === 'ProRes' || codec === 'HEVC 10-bit HDR' ? 'QuickTime Movie' : 'MPEG-4 Video')
        : destination === 'timeline'
          ? (format === 'xml' ? 'XML' : 'FCPXML')
          : 'Palmier Project'

    // The original's NSSavePanel — cancelling simply returns, nothing is queued.
    const out = await window.palmier.saveFile({
      defaultPath: paths ? joinPath(paths.downloadsDir, `${base}.${ext}`) : `${base}.${ext}`,
      filters: [{ name: filterName, extensions: [ext] }]
    })
    if (!out) return

    const mode = destination === 'video' ? 'video' : destination === 'palmier' ? 'palmier' : format
    const args: Record<string, unknown> = { mode, outputPath: out }
    if (destination !== 'palmier') args.timelineId = exportTimeline.id
    if (destination === 'video') {
      args.codec = codec
      args.resolution = resolution
    }
    if (destination === 'timeline' && format === 'fcpxml') {
      args.fcpxmlTarget = target
      args.fcpxmlVersion = fcpxmlVersion
    }

    setSubmitting(true)
    const res = await window.palmier.invokeTool('export_project', args)
    setSubmitting(false)
    if (res.isError) {
      setError(res.text)
      return
    }
    // The push from the queue makes the row appear immediately; this covers the gap.
    void useStore.getState().refreshExports()
  }

  // `.keyboardShortcut(.cancelAction)` / `.defaultAction` on the original's two buttons.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement | null
      const inField = !!el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
        return
      }
      if (e.key === 'Enter' && !inField) {
        e.preventDefault()
        void startExport()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, destination, format, target, fcpxmlVersion, codec, resolution, timelineId, submitting, paths])

  if (!open) return null

  const totalFrames = timelineFrames(exportTimeline)
  const fps = exportTimeline?.fps ?? 30
  const duration = formatTimecode(totalFrames, fps)
  const outSize = exportTimeline ? renderSize(resolution, exportTimeline.width, exportTimeline.height) : null
  const seconds = totalFrames / Math.max(1, fps)

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false)
      }}
    >
      <div className="modal export-dialog" role="dialog" aria-label={tx('Export')}>
        <div className="ex-left">
          <div className="ex-title">
            <h2>{tx('Export')}</h2>
            <button className="icon" aria-label={tx('Close')} onClick={() => setOpen(false)}>✕</button>
          </div>

          <div className="ex-settings">
            <div className="ex-dest-label">{tx('Destination')}</div>
            <div className="ex-dest">
              {DESTINATIONS.map((d) => (
                <button
                  key={d.id}
                  className={`ex-dest-btn ${destination === d.id ? 'on' : ''}`}
                  onClick={() => setDestination(d.id)}
                >
                  <i className="ex-radio" aria-hidden="true" />
                  <span>{tx(d.label)}</span>
                </button>
              ))}
            </div>

            <div className="ex-sep" />

            {timelines.length > 1 && destination !== 'palmier' && (
              <>
                <div className="ex-row">
                  <span className="ex-label">{tx('Timeline')}</span>
                  <select
                    className="ex-select"
                    value={exportTimeline?.id ?? ''}
                    onChange={(e) => setTimelineId(e.target.value)}
                  >
                    {timelines.map((t) => (
                      <option key={t.id} value={t.id}>{t.name || tx('Timeline')}</option>
                    ))}
                  </select>
                </div>
                <div className="ex-sep" />
              </>
            )}

            {destination === 'video' && (
              <>
                <div className="ex-row">
                  <span className="ex-label">{tx('Codec')}</span>
                  <select className="ex-select" value={codec} onChange={(e) => setCodec(e.target.value as Codec)}>
                    {CODECS.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div className="ex-sep" />
                <div className="ex-row">
                  <span className="ex-label">{tx('File Type')}</span>
                  <span className="ex-value">{CONTAINER[codec]}</span>
                </div>
                <div className="ex-sep" />
                <div className="ex-row">
                  <span className="ex-label">{tx('Resolution')}</span>
                  <select
                    className="ex-select"
                    value={resolution}
                    onChange={(e) => setResolution(e.target.value as Resolution)}
                  >
                    {RESOLUTIONS.map((r) => <option key={r} value={r}>{r === 'Match Timeline' ? tx('Match Timeline') : r}</option>)}
                  </select>
                </div>
                <div className="ex-sep" />
                <div className="ex-row">
                  <span className="ex-label">{tx('Frame Rate')}</span>
                  <span className="ex-value">{fps} fps</span>
                </div>
              </>
            )}

            {destination === 'timeline' && (
              <div className="ex-formats">
                <div className="ex-hint">{tx('Timeline Format')}</div>
                {(['fcpxml', 'xml'] as TimelineFormat[]).map((f) => {
                  const info = FORMATS[f]
                  const selected = format === f
                  return (
                    <div
                      key={f}
                      className={`ex-format ${selected ? 'on' : ''}`}
                      role="radio"
                      aria-checked={selected}
                      tabIndex={0}
                      onClick={() => setFormat(f)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setFormat(f)
                        }
                      }}
                    >
                      <i className={`ex-radio ${selected ? 'on' : ''}`} aria-hidden="true" />
                      <span className="ex-format-body">
                        <span className="ex-format-head">
                          <b>{info.label}</b>
                          <em>{info.ext}</em>
                          {info.version ? <em>{info.version}</em> : null}
                        </span>
                        <span className="ex-format-summary">{tx(info.summary)}</span>
                        <span className="ex-format-compat">{tx('Compatibility: ')}{tx(info.compatibility)}</span>
                        {selected && f === 'fcpxml' && (
                          <span className="ex-fcpxml" onClick={(e) => e.stopPropagation()}>
                            {tx('For')}
                            <select
                              className="ex-select sm"
                              value={target}
                              onChange={(e) => setTarget(e.target.value as FcpxmlTarget)}
                            >
                              {TARGETS.map((t) => <option key={t.id} value={t.id}>{tx(t.name)}</option>)}
                            </select>
                            {tx('Version')}
                            <select
                              className="ex-select sm"
                              value={fcpxmlVersion}
                              onChange={(e) => setFcpxmlVersion(e.target.value as FcpxmlVersion)}
                            >
                              {FCPXML_VERSIONS.map((v) => <option key={v.id} value={v.id}>{v.id}</option>)}
                            </select>
                            <span className="ex-fcpxml-note">
                              {tx(FCPXML_VERSIONS.find((v) => v.id === fcpxmlVersion)?.note ?? '')}
                            </span>
                          </span>
                        )}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}

            {destination === 'palmier' && (
              <>
                <p className="ex-note">
                  {tx('Saves a copy of this project with all media bundled inside, so it opens on any machine.')}
                </p>
                {summary && summary.missing > 0 && (
                  <p className="ex-missing">
                    {summary.missing === 1
                      ? tx('1 media file is missing and will be skipped.')
                      : `${summary.missing} media files are missing and will be skipped.`}
                  </p>
                )}
              </>
            )}

            {preflight && preflight.warnings.length > 0 && (
              <div className="ex-preflight" role="alert">
                <b>⚠ {tx('Before you export — this render will:')}</b>
                <ul>
                  {preflight.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            {error && <div className="ex-error">{error}</div>}
          </div>

          <div className="ex-bar">
            <span className="ex-summary">
              <span>⏱ {duration}</span>
              {destination === 'video' && outSize && (
                <>
                  <span>~{formatBytes(estimateVideoBytes(codec, seconds, outSize))}</span>
                  <span>{outSize.w}×{outSize.h}</span>
                  <span>{CONTAINER[codec]}</span>
                </>
              )}
              {destination === 'timeline' && exportTimeline && (
                <>
                  <span>{exportTimeline.width}×{exportTimeline.height}</span>
                  <span>{FORMATS[format].ext}</span>
                </>
              )}
              {destination === 'palmier' && (
                <>
                  <span>~{formatBytes(summary?.bytes ?? 0)}</span>
                  <span>.palmier</span>
                </>
              )}
            </span>
            <span className="ex-bar-actions">
              <button className="btn" onClick={() => setOpen(false)}>{tx('Close')}</button>
              <button
                className="btn primary"
                onClick={() => void startExport()}
                disabled={submitting || !exportTimeline}
              >
                {submitting ? tx('Opening…') : hasActivity ? tx('Add to Queue') : tx('Export')}
              </button>
            </span>
          </div>
        </div>

        <div className="ex-log">
          <div className="ex-log-head">
            <b>{tx('Export Queue')}</b>
            {pending > 0 ? <em>{pending}</em> : null}
            <span className="spacer" />
            <button
              className="icon"
              title={tx('Clear Finished')}
              aria-label={tx('Clear Finished')}
              disabled={finishedCount === 0}
              onClick={() => void window.palmier.clearFinishedExports()}
            >
              <TrashGlyph />
            </button>
          </div>
          <div className="ex-log-body">
            {exportJobs.length === 0 ? (
              <p className="ex-empty">{tx('No exports yet')}</p>
            ) : (
              exportJobs.map((job) => (
                <QueueRow
                  key={job.jobId}
                  job={job}
                  expanded={expandedJobs.has(job.jobId)}
                  onToggle={() =>
                    setExpandedJobs((prev) => {
                      const next = new Set(prev)
                      if (next.has(job.jobId)) next.delete(job.jobId)
                      else next.add(job.jobId)
                      return next
                    })
                  }
                />
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
