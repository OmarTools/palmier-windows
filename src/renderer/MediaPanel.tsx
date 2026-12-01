/**
 * Media library — imports assets and drops them onto the timeline.
 *
 * `import_media` and `add_clips` are MCP tools, so the panel, the CLI and an
 * agent all produce the same document mutations.
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { MediaFolder, MediaManifestEntry, Timeline } from '@shared/model'
import { useStore, useManifest, useTimeline, timelineFrames } from './store'
import { media } from './media'
import { droppedPath } from './dropfiles'
import { importMediaDialog, importMediaPaths } from './mediaimport'
import { placeWithSettingsCheck } from './SettingsMismatchDialog'
import { IndexBrowser } from './IndexBrowser'
import { CaptionsTab, AudioTab } from './MediaPanelTabs'
import { setMediaPanelCommandHandler, type MediaPanelCommand } from './mediaPanelKeys'
import { t } from './i18n'

const ICON: Record<string, string> = {
  video: '🎬',
  image: '🖼',
  audio: '🎵',
  text: '🔤',
  caption: '💬',
  generator: '▦',
  sequence: '⧉'
}

/** `MediaTab.ThumbnailPreset` — Small / Medium / Large / Extra Large (80…200 px). */
const TILE_PRESETS: ReadonlyArray<{ id: string; title: string; size: number }> = [
  { id: 'small', title: 'Small', size: 80 },
  { id: 'medium', title: 'Medium', size: 110 },
  { id: 'large', title: 'Large', size: 150 },
  { id: 'xlarge', title: 'Extra Large', size: 200 }
]

/** `MediaTab.ViewMode` — the folder drill-in, every asset flat, or folder sections. */
type MediaViewMode = 'folder' | 'flat' | 'grouped'
const VIEW_MODES: ReadonlyArray<{ id: MediaViewMode; title: string }> = [
  { id: 'folder', title: 'Folders' },
  { id: 'flat', title: 'Flat' },
  { id: 'grouped', title: 'Grouped' }
]

/** `MediaTab.SortMode` — `dateAdded` is the manifest's own order (no createdAt field). */
type MediaSortMode = 'dateAdded' | 'name' | 'duration' | 'type'
const SORT_MODES: ReadonlyArray<{ id: MediaSortMode; title: string }> = [
  { id: 'dateAdded', title: 'Date Added' },
  { id: 'name', title: 'Name' },
  { id: 'duration', title: 'Duration' },
  { id: 'type', title: 'Type' }
]

/** `MediaTab.filterableTypes` — the types a media asset can actually carry. */
const FILTER_TYPES: ReadonlyArray<{ id: string; title: string }> = [
  { id: 'video', title: 'Video' },
  { id: 'audio', title: 'Audio' },
  { id: 'image', title: 'Image' },
  { id: 'subtitle', title: 'Subtitle' }
]

/**
 * `MediaTab.passesFilters` + `sortAndFilter` — type set, the AI-generated flag and the
 * search name filter, then the chosen order. `dateAdded` keeps the manifest's order:
 * the `.palmier` entry has no createdAt, so that *is* the date-added order.
 */
const sortAndFilter = (
  list: MediaManifestEntry[],
  q: string,
  filterTypes: Set<string>,
  filterAI: boolean,
  sortMode: MediaSortMode
): MediaManifestEntry[] => {
  const filtered = list.filter((e) => {
    const typeOk = filterTypes.size === 0 || filterTypes.has(e.type)
    const aiOk = !filterAI || Boolean(e.generationInput)
    const nameOk = !q || e.name.toLowerCase().includes(q)
    return typeOk && aiOk && nameOk
  })
  switch (sortMode) {
    case 'name':
      return filtered
        .slice()
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    case 'duration':
      return filtered.slice().sort((a, b) => b.duration - a.duration)
    case 'type':
      return filtered
        .slice()
        .sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0))
    default:
      return filtered
  }
}

/** `AppTheme.Spacing.md` — the grid's spacing, and its padding (md each side). */
const TILE_SPACING = 10

/**
 * `asset.type.themeColor` for the 2 px "this asset is on the timeline" capsule: the port's
 * clip foreground tints, because its clip *backgrounds* (see `.tl-clip.type-*`) are too dark
 * to read as a 2 px bar.
 */
const TYPE_TINT: Record<string, string> = {
  video: '#dbe1f2',
  audio: '#bfe8d5',
  image: '#e2d5f5',
  text: '#f4e3cf',
  caption: '#f4e3cf',
  generator: '#cfe9f2',
  sequence: '#cfe9f2'
}

/** `formatMediaTileDuration` — rounded seconds: `1:04:03`, `4:03`, else `12s`. */
const tileDuration = (seconds?: number): string => {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '0s'
  const total = Math.max(1, Math.round(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const two = (n: number): string => (n < 10 ? `0${n}` : String(n))
  if (h > 0) return `${h}:${two(m)}:${two(s)}`
  if (m > 0) return `${m}:${two(s)}`
  return `${s}s`
}

/** `Text(...).truncationMode(.middle)` — keep both ends so the extension survives. */
const middleTruncate = (name: string, maxChars: number): string => {
  if (maxChars < 8 || name.length <= maxChars) return name
  const head = Math.ceil((maxChars - 1) / 2)
  const tail = Math.floor((maxChars - 1) / 2)
  return `${name.slice(0, head)}…${name.slice(name.length - tail)}`
}

/** How a tile was clicked — `MediaPanelSelectionMode(modifierFlags:)`. */
type MediaSelectMode = 'replacing' | 'toggling' | 'range' | 'extendingRange'

const modeOf = (e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): MediaSelectMode => {
  const meta = e.ctrlKey || e.metaKey
  if (meta && e.shiftKey) return 'extendingRange'
  if (meta) return 'toggling'
  if (e.shiftKey) return 'range'
  return 'replacing'
}

/** `MatteAspect` — `project` uses the timeline's own size, the rest a fixed ratio. */
type MatteAspectId = 'project' | '16:9' | '9:16' | '1:1' | '4:3' | '9:14' | '2.4:1'

const MATTE_ASPECTS: ReadonlyArray<{ id: MatteAspectId; ratio: [number, number] | null }> = [
  { id: 'project', ratio: null },
  { id: '16:9', ratio: [16, 9] },
  { id: '9:16', ratio: [9, 16] },
  { id: '1:1', ratio: [1, 1] },
  { id: '4:3', ratio: [4, 3] },
  { id: '9:14', ratio: [9, 14] },
  { id: '2.4:1', ratio: [24, 10] }
]

/** `Matte.even` — every dimension is even and at least 2 px. */
const evenDim = (n: number): number => Math.max(2, Math.floor(Math.max(2, n) / 2) * 2)

/** `MatteAspect.pixelSize(timelineWidth:timelineHeight:)` — scaled from the short edge. */
function matteSize(
  aspect: MatteAspectId,
  w: number,
  h: number
): { width: number; height: number } {
  const ratio = MATTE_ASPECTS.find((a) => a.id === aspect)?.ratio ?? null
  if (!ratio) return { width: evenDim(w), height: evenDim(h) }
  const edge = Math.max(2, Math.min(w, h))
  const [aw, ah] = ratio
  return aw >= ah
    ? { width: evenDim(Math.round((edge * aw) / ah)), height: evenDim(edge) }
    : { width: evenDim(edge), height: evenDim(Math.round((edge * ah) / aw)) }
}

/**
 * One tile's artwork — `AssetThumbnailView.thumbnailContent`'s ordinary branch: the file
 * itself for video and images, the type icon for everything else (audio gets no waveform
 * here, the original falls back to `asset.thumbnail` which this build doesn't bake), and
 * the "Media Offline" placeholder once main says the path can't be resolved.
 */
function TileThumb({ entry }: { entry: MediaManifestEntry }): JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const art = entry.type === 'video' || entry.type === 'image'

  useEffect(() => {
    let alive = true
    setUrl(null)
    setFailed(false)
    if (!art) return
    void media.url(entry.id).then((u) => {
      if (!alive) return
      if (u) setUrl(u)
      else setFailed(true)
    })
    return () => {
      alive = false
    }
  }, [entry.id, art])

  if (failed) {
    return (
      <div className="mi-offline" title={t("Palmier couldn't load this source file. It may be missing, on an ejected drive, or unreadable.")}>
        <span className="mi-offline-mark">⚠</span>
        <span className="mi-offline-text">{t('Media Offline')}</span>
      </div>
    )
  }
  if (art && url) {
    return entry.type === 'image' ? (
      <img className="mi-img" src={url} alt="" />
    ) : (
      <video className="mi-video" src={url} preload="metadata" muted playsInline />
    )
  }
  return <span className="mi-icon">{ICON[entry.type] ?? '📄'}</span>
}

/**
 * `film.stack` — the timeline tile's top-leading badge (poster present) and its centred
 * placeholder glyph (no poster). One stroke-drawn stack of frames, sized by CSS.
 */
function FilmStackGlyph({ className }: { className?: string }): JSX.Element {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="7" width="14" height="14" rx="2" />
      <path d="M7 7V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-2" />
    </svg>
  )
}

/** One `search_media` spoken hit — the `TranscriptSearch.Hit` `spokenRow` renders. */
interface SpokenHit {
  mediaRef: string
  name: string
  startSeconds: number
  endSeconds: number
  text: string
}

/** `timecode(_:)` in `MediaTab+Search` — `m:ss`, or `h:mm:ss` past the hour. */
const searchTimecode = (seconds: number): string => {
  const s = Math.max(0, Math.round(seconds))
  const two = (n: number): string => (n < 10 ? `0${n}` : String(n))
  return s >= 3600
    ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`
    : `${Math.floor(s / 60)}:${two(s % 60)}`
}

/**
 * `MomentThumbnail` — a search hit's artwork: the video frame at `time` (the element seeks
 * itself once metadata lands), or the black plate the original's image generator leaves
 * for assets with no video track — carrying the type icon the way `TileThumb` does.
 */
function HitThumb({
  entry,
  time,
  width,
  height
}: {
  entry: MediaManifestEntry | null
  time: number
  width: number
  height: number
}): JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const id = entry?.id ?? ''
  const isVideo = entry?.type === 'video'

  useEffect(() => {
    let alive = true
    setUrl(null)
    if (!isVideo || !id) return
    void media.url(id).then((u) => {
      if (alive && u) setUrl(u)
    })
    return () => {
      alive = false
    }
  }, [id, isVideo, time])

  if (isVideo && url) {
    return (
      <video
        className="ms-thumb"
        style={{ width, height }}
        src={url}
        preload="metadata"
        muted
        playsInline
        onLoadedMetadata={(e) => {
          const el = e.currentTarget
          if (Number.isFinite(time) && time > 0) el.currentTime = time
        }}
      />
    )
  }
  return (
    <span className="ms-thumb" style={{ width, height }}>
      {entry && <span className="mi-icon">{ICON[entry.type] ?? '📄'}</span>}
    </span>
  )
}

/** `waveform` — the Spoken section header's icon (SF Symbol in the original). */
function WaveGlyph(): JSX.Element {
  return (
    <svg className="ms-ic" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
    </svg>
  )
}

/** `doc` — the Files section header's icon. */
function DocGlyph(): JSX.Element {
  return (
    <svg className="ms-ic" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
      <path d="M14 3v5h5" />
    </svg>
  )
}

/**
 * `MatteSheet.swift` — colour, aspect, the resulting pixel size, one Create button. The
 * colour field is a native picker rather than the original's `ColorField` swatch control.
 */
function MatteSheet({
  width,
  height,
  onClose,
  onCreate
}: {
  width: number
  height: number
  onClose: () => void
  onCreate: (hex: string, aspect: MatteAspectId) => Promise<void>
}): JSX.Element {
  const [color, setColor] = useState('#000000')
  const [aspect, setAspect] = useState<MatteAspectId>('project')
  const [busy, setBusy] = useState(false)
  const dims = matteSize(aspect, width, height)

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal matte-sheet" role="dialog" aria-label={t('Create Matte')}>
        <div className="modal-header">
          <h2>{t('Create Matte')}</h2>
          <button className="icon" onClick={onClose} aria-label={t('Close')}>
            ✕
          </button>
        </div>
        <div className="matte-row">
          <span className="matte-label">{t('Colour')}</span>
          <input
            type="color"
            className="matte-color"
            value={color}
            aria-label={t('Matte colour')}
            onChange={(e) => setColor(e.target.value)}
          />
        </div>
        <div className="matte-row">
          <span className="matte-label">{t('Aspect')}</span>
          <select value={aspect} onChange={(e) => setAspect(e.target.value as MatteAspectId)}>
            {MATTE_ASPECTS.map((a) => (
              <option key={a.id} value={a.id}>
                {a.id}
              </option>
            ))}
          </select>
        </div>
        <div className="matte-row">
          <span className="matte-label">{t('Size')}</span>
          <span className="matte-size">
            {dims.width}×{dims.height}
          </span>
        </div>
        <button
          className="btn primary matte-create"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void onCreate(color, aspect).finally(() => setBusy(false))
          }}
        >
          {busy ? t('Creating…') : t('Create Matte')}
        </button>
      </div>
    </div>
  )
}

/**
 * `folderPath(for:)` — a folder's slash path. `organize_media` addresses folders by path
 * (never by id), so the Move-to-Folder menu speaks paths too.
 */
const folderPathOf = (folders: MediaFolder[], folderId?: string): string => {
  const byId = new Map(folders.map((f) => [f.id, f]))
  const parts: string[] = []
  const seen = new Set<string>()
  let cur = folderId ? byId.get(folderId) : undefined
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    parts.unshift(cur.name)
    cur = cur.parentFolderId ? byId.get(cur.parentFolderId) : undefined
  }
  return parts.join('/')
}

/**
 * `folderPath(for:)` — the ancestor chain, root first, for the breadcrumb. Like
 * `folderPathOf` it walks parents with a cycle guard, but it keeps the folders.
 */
const folderChain = (folders: MediaFolder[], folderId: string | null): MediaFolder[] => {
  const byId = new Map(folders.map((f) => [f.id, f]))
  const chain: MediaFolder[] = []
  const seen = new Set<string>()
  let cur = folderId ? byId.get(folderId) : undefined
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    chain.unshift(cur)
    cur = cur.parentFolderId ? byId.get(cur.parentFolderId) : undefined
  }
  return chain
}

/** `canExtractAudio(from:)` — a video asset that still has an extractable audio track. */
const canExtractAudio = (entry: MediaManifestEntry): boolean =>
  entry.type === 'video' && entry.hasAudio !== false && !entry.generationStatus

function MediaBrowser(): JSX.Element {
  const manifest = useManifest()
  const run = useStore((s) => s.run)
  const attachAssetNames = useStore((s) => s.attachAssetNames)
  const busy = useStore((s) => s.busy)
  const playhead = useStore((s) => s.playhead)
  const snapshot = useStore((s) => s.snapshot)
  // `MediaTab.currentFolderId` — the folder we are standing in, held in the store so
  // `Ctrl+↑` (App.tsx) and a section switch both reach the same place.
  const currentFolderId = useStore((s) => s.currentFolderId)
  const setCurrentFolder = useStore((s) => s.setCurrentFolder)
  const timeline = useTimeline()
  /** The active timeline — `TimelineTileView.isActive` (the name row's dot). */
  const activeTimelineId = useStore((s) => s.activeTimelineId)
  const [query, setQuery] = useState('')
  // `MediaTab+Search`: the debounced `scheduleMomentSearch()` results (spoken scope — this
  // build ships no visual embedding backend, so Moments never has hits) plus the section
  // titles the user folded away (`collapsedSearchSections`).
  const [spokenHits, setSpokenHits] = useState<SpokenHit[]>([])
  const [collapsedSearch, setCollapsedSearch] = useState<Set<string>>(new Set())
  // Right-click menus + inline rename, ported from `AssetThumbnailView.contextMenuItems`,
  // plus the panel's own `mediaBrowserContextMenu` (empty space) and `overflowMenu` (⋯).
  const [menu, setMenu] = useState<{
    x: number
    y: number
    ids: string[]
    entry: MediaManifestEntry
  } | null>(null)
  /** `FolderTileView`'s menu — Open / Rename / Delete, exactly its three items. */
  const [folderMenu, setFolderMenu] = useState<{
    x: number
    y: number
    folder: MediaFolder
  } | null>(null)
  /** `TimelineTileView`'s menu — Open / Rename / Duplicate / ─ / Delete (last refuses). */
  const [tlMenu, setTlMenu] = useState<{ x: number; y: number; timeline: Timeline } | null>(null)
  const [bgMenu, setBgMenu] = useState<{ x: number; y: number } | null>(null)
  /** The four toolbar menus — ⋯, display, sort, filter — one at a time. */
  const [popup, setPopup] = useState<'more' | 'display' | 'sort' | 'filter' | null>(null)
  /** `MediaTab.viewMode` — folder drill-in (default), flat library, or folder sections. */
  const [viewMode, setViewMode] = useState<MediaViewMode>('folder')
  /** `MediaTab.folderReturnViewMode` — flat/grouped come back when the root chip is hit. */
  const [returnViewMode, setReturnViewMode] = useState<MediaViewMode | null>(null)
  const [sortMode, setSortMode] = useState<MediaSortMode>('dateAdded')
  const [filterTypes, setFilterTypes] = useState<Set<string>>(new Set())
  const [filterAI, setFilterAI] = useState(false)
  /** `collapsedGroupedKeys` — grouped sections folded shut ("" is the Library section). */
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const [renamingId, setRenamingId] = useState<string | null>(null)
  // A folder is renamed by *path* (`libraryItem` resolves folders that way, never by id),
  // and the path is known before the manifest refreshes — which is what lets `New Folder`
  // open its field the instant the create lands.
  const [renamingFolderPath, setRenamingFolderPath] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  /** The folder *path* a tile-drag or breadcrumb chip is hovering (its drop-target border). */
  const [dropPath, setDropPath] = useState<string | null>(null)
  // `MediaPanelDropArea` — true while Explorer files hover over the browser.
  const [dragOver, setDragOver] = useState(false)
  // `editor.selectedMediaAssetIds` + `mediaPanelSelectionAnchor`, kept in display order
  // because that is the order `mediaPanelSelectionRange(through:)` walks.
  const [sel, setSel] = useState<string[]>([])
  const [anchor, setAnchor] = useState<string | null>(null)
  // `MarqueeSelection.rect`, in viewport coordinates so the overlay needs no conversion.
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const [marqueeActive, setMarqueeActive] = useState(false)
  const marqueeRef = useRef<{
    startX: number
    startY: number
    began: boolean
    extending: boolean
    base: string[]
    rects: Array<{ id: string; r: DOMRect }>
  } | null>(null)
  // `thumbnailSize` — the four `ThumbnailPreset` sizes (80 / 110 / 150 / 200).
  const [thumb, setThumb] = useState(80)
  // Measured panel width, so the column maths can match `MediaTab.gridDimensions(for:)`.
  const gridRef = useRef<HTMLDivElement | null>(null)
  const [gridW, setGridW] = useState(0)
  // `canOrganize` in `overflowMenu` — the original asks `AccountService.isMisconfigured`.
  const [canOrganize, setCanOrganize] = useState(false)
  // `MatteSheet.isPresented` — the ⋯ menu's `Create Matte` sheet.
  const [matteOpen, setMatteOpen] = useState(false)
  const selRef = useRef(sel)
  selRef.current = sel
  /** The ordered id list (folders + assets), for the marquee's `mousemove`. */
  const orderedRef = useRef<string[]>([])
  /** The live media-panel key handler — `mediaPanelKeys.ts` reaches it from `App.tsx`. */
  const mediaKeysRef = useRef<(command: MediaPanelCommand) => boolean>(() => false)
  /**
   * A range/toggle click opens the source tab but `syncSelectionToActiveTab` must not
   * overwrite the selection the click just made; the active-id effect consumes this.
   */
  const skipPreviewTabSync = useRef(false)
  const activePreviewTabId = useStore((s) => s.activePreviewTabId)

  const POPUP_IDS = [
    'media-ctx-menu',
    'media-folder-menu',
    'media-timeline-menu',
    'media-bg-menu',
    'media-more-menu',
    'media-zoom-menu',
    'media-sort-menu',
    'media-filter-menu'
  ]

  useEffect(() => {
    if (!menu && !folderMenu && !tlMenu && !bgMenu && !popup) return
    const onDown = (e: MouseEvent): void => {
      for (const id of POPUP_IDS) {
        const el = document.getElementById(id)
        if (el && el.contains(e.target as Node)) return // let clicks land on the menu itself
      }
      setMenu(null)
      setFolderMenu(null)
      setTlMenu(null)
      setBgMenu(null)
      setPopup(null)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setMenu(null)
      setFolderMenu(null)
      setTlMenu(null)
      setBgMenu(null)
      setPopup(null)
      setRenamingId(null)
      setRenamingFolderPath(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu, folderMenu, tlMenu, bgMenu, popup])

  /**
   * `syncSelectionToActiveTab()` — the tab strip, back/forward, a close and an asset
   * click all land here. A plain click already wrote the panel selection, so
   * `skipPreviewTabSync` swallows the effect for the resulting id change.
   */
  useEffect(() => {
    if (skipPreviewTabSync.current) {
      skipPreviewTabSync.current = false
      return
    }
    const s = useStore.getState()
    const tab = s.previewTabs.find((t) => t.id === s.activePreviewTabId)
    if (tab?.mediaRef) {
      setSel([tab.mediaRef])
      setAnchor(tab.mediaRef)
    } else {
      setSel([])
      setAnchor(null)
    }
  }, [activePreviewTabId])

  // Column count comes from the measured width: `gridDimensions(for:)`'s formula.
  useEffect(() => {
    const el = gridRef.current
    if (!el) return
    const measure = (): void => setGridW(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    let alive = true
    void window.palmier.settingsGet().then((v) => {
      if (!alive) return
      const cfg = v[v.provider]
      setCanOrganize(Boolean(cfg.keyHint) || Boolean(cfg.baseUrl))
    })
    return () => {
      alive = false
    }
  }, [])

  /**
   * `scheduleMomentSearch()` — the original waits 250 ms, then runs `TranscriptSearch`
   * alongside the visual coordinator. Here the same split goes through the shared
   * `search_media` tool at spoken scope (subtitle files and stored transcripts), and no
   * *visual* index ships in this build — so the Moments section can never have hits and
   * stays absent, exactly like the original hiding an empty one.
   */
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setSpokenHits([])
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      void window.palmier
        .invokeTool('search_media', { query: q, scope: 'spoken', limit: 50 })
        .then((res) => {
          if (!alive) return
          if (res.isError) {
            setSpokenHits([])
            return
          }
          try {
            const payload = JSON.parse(res.text) as { results?: { spoken?: unknown } }
            const rows = Array.isArray(payload.results?.spoken) ? payload.results.spoken : []
            setSpokenHits(
              rows
                .map((r) => r as Partial<SpokenHit>)
                .filter((r) => typeof r.mediaRef === 'string' && typeof r.text === 'string')
                .map((r) => ({
                  mediaRef: r.mediaRef as string,
                  name: typeof r.name === 'string' ? r.name : '',
                  startSeconds: typeof r.startSeconds === 'number' ? r.startSeconds : 0,
                  endSeconds: typeof r.endSeconds === 'number' ? r.endSeconds : 0,
                  text: r.text as string
                }))
            )
          } catch {
            setSpokenHits([])
          }
        })
        .catch(() => {
          if (alive) setSpokenHits([])
        })
    }, 250)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query])

  /** `beginRename()` — swap the tile's label for an inline field. */
  const beginRename = (entry: MediaManifestEntry): void => {
    setMenu(null)
    setRenamingFolderPath(null)
    setRenameDraft(entry.name)
    setRenamingId(entry.id)
  }

  /** `FolderTileView`'s Rename — the same field, addressed by the folder's path. */
  const beginFolderRename = (folder: MediaFolder): void => {
    setFolderMenu(null)
    setMenu(null)
    setRenamingId(null)
    setRenameDraft(folder.name)
    setRenamingFolderPath(folderPathOf(manifest?.folders ?? [], folder.id))
  }

  const commitRename = async (): Promise<void> => {
    const id = renamingId
    const folderPath = renamingFolderPath
    const name = renameDraft.trim()
    setRenamingId(null)
    setRenamingFolderPath(null)
    const item = folderPath ?? id
    if (!item || !name) return
    // `organize_media` takes a folder by path, an asset by id, or a timeline by id
    // (`libraryItem`) — the tab bar renames the same way.
    await run('organize_media', { renames: [{ item, name }] })
  }

  /**
   * `MediaTab.openFolder(id:)` + `navigateToFolder(_:)` — drilling in from Flat/Grouped
   * remembers the mode so the Library chip (or `Ctrl+↑` to the root) can come back to it;
   * a menu pick calls `setViewMode`, which drops the memory, exactly as the original.
   */
  const openFolder = (id: string | null): void => {
    setFolderMenu(null)
    setMenu(null)
    setRenamingId(null)
    setRenamingFolderPath(null)
    if (id !== null) {
      if (viewMode !== 'folder') {
        setReturnViewMode(viewMode)
        setViewMode('folder')
      }
    } else if (returnViewMode) {
      setViewMode(returnViewMode)
      setReturnViewMode(null)
    }
    setCurrentFolder(id)
  }

  /** `MediaTab.setViewMode(_:)` — the menu's View section; a pick forgets the return mode. */
  const chooseViewMode = (mode: MediaViewMode): void => {
    setViewMode(mode)
    setReturnViewMode(null)
    setPopup(null)
  }

  /** One toolbar menu at a time, and a second click on the same button closes it. */
  const togglePopup = (which: 'more' | 'display' | 'sort' | 'filter'): void => {
    setMenu(null)
    setFolderMenu(null)
    setTlMenu(null)
    setBgMenu(null)
    setPopup((p) => (p === which ? null : which))
  }

  /**
   * `navigateUp()` reaches the store directly (`Ctrl+↑`), so the return mode is restored
   * here when that lands on the Library root.
   */
  useEffect(() => {
    if (currentFolderId === null && returnViewMode) {
      setViewMode(returnViewMode)
      setReturnViewMode(null)
    }
  }, [currentFolderId, returnViewMode])

  /** `MediaTab.navigateUp()` — the context row has no button in the original: `⌘↑`. */
  const navigateUp = (): void => {
    setFolderMenu(null)
    useStore.getState().mediaNavigateUp()
  }

  /** `revealInFinder(ids:)` — Windows reveals one path per window, so each id gets its own. */
  const revealPaths = async (ids: string[]): Promise<void> => {
    let shown = 0
    for (const id of ids) {
      const p = await window.palmier.mediaPath(id)
      if (p) {
        await window.palmier.showItem(p)
        shown++
      }
    }
    if (!shown) useStore.getState().notify(t('These assets have no file on disk.'), true)
    else if (ids.length > 1) {
      useStore.getState().notify(`Revealed ${shown} files — Explorer opens one window each.`)
    }
  }

  /** `copyPaths(ids:)` — the original joins the paths with newlines on one clipboard write. */
  const copyPaths = async (ids: string[]): Promise<void> => {
    const paths: string[] = []
    for (const id of ids) {
      const p = await window.palmier.mediaPath(id)
      if (p) paths.push(p)
    }
    if (!paths.length) {
      useStore.getState().notify(t('These assets have no file on disk.'), true)
      return
    }
    await navigator.clipboard.writeText(paths.join('\n'))
    useStore.getState().notify(paths.length > 1 ? `${paths.length} paths copied` : t('Path copied'))
  }

  /** `moveAssetsToFolder(assetIds:folderId:)` — one `organize_media` call, so it stays undoable. */
  const moveToFolder = (ids: string[], folderPath: string | null): void => {
    setMenu(null)
    const moves = [{ items: ids, ...(folderPath ? { into: folderPath } : {}) }]
    void run('organize_media', { moves })
  }

  /** The name `createNewFolderInCurrent` picks, deduped against this folder's children. */
  const freshFolderName = (): string => {
    const folders = manifest?.folders ?? []
    const here = currentFolderId ?? null
    const taken = new Set(
      folders.filter((f) => (f.parentFolderId ?? null) === here).map((f) => f.name)
    )
    let name = 'New Folder'
    for (let n = 2; taken.has(name); n++) name = `New Folder ${n}`
    return name
  }

  /** A child path of the folder we are standing in — `createFolders` addresses by path. */
  const currentChildPath = (name: string): string => {
    const parent = currentFolderId ? folderPathOf(manifest?.folders ?? [], currentFolderId) : ''
    return parent ? `${parent}/${name}` : name
  }

  /**
   * `createFolder(name:in:)` + a move into it. `createNewFolderInCurrent` then opens an
   * inline rename on the new folder row, so the field is armed with the path we just asked
   * for — it appears on the tile the moment the create lands, and nowhere if it fails.
   */
  const newFolderFor = (ids: string[]): void => {
    setMenu(null)
    setBgMenu(null)
    const name = freshFolderName()
    const path = currentChildPath(name)
    const moves = ids.length ? [{ items: ids, into: path }] : []
    setRenameDraft(name)
    setRenamingFolderPath(path)
    void run('organize_media', { createFolders: [path], ...(moves.length ? { moves } : {}) }).then(
      (res) => {
        if (!res) setRenamingFolderPath(null)
      }
    )
  }

  /** `createNewFolderInCurrent` from the panel's own menu — a folder, and nothing in it. */
  const newFolder = (): void => {
    setBgMenu(null)
    setPopup(null)
    // `createNewFolderInCurrent` calls `setViewMode(.folder)` so the armed rename is visible.
    setViewMode('folder')
    setReturnViewMode(null)
    const name = freshFolderName()
    const path = currentChildPath(name)
    setRenameDraft(name)
    setRenamingFolderPath(path)
    void run('organize_media', { createFolders: [path] }).then((res) => {
      if (!res) setRenamingFolderPath(null)
    })
  }

  /** `extractAudio(from:)` — one file per asset, each imported like any other file. */
  const extractAudio = async (ids: string[]): Promise<void> => {
    setMenu(null)
    for (const id of ids) {
      const res = await window.palmier.extractAudio(id)
      if (!res.ok) {
        useStore.getState().notify(`Extract Audio failed: ${res.error}`, true)
        continue
      }
      const entry = manifest?.entries.find((e) => e.id === id)
      const folder = entry ? folderPathOf(manifest?.folders ?? [], entry.folderId) : ''
      const out = await run('import_media', {
        source: { path: res.path },
        name: res.name,
        ...(folder ? { folder } : {})
      })
      if (out) useStore.getState().notify(`Extracted audio: ${res.name}`)
    }
  }

  /** `deleteMediaPanelItems(targeting:)` — no confirm, undoable, exactly as the original. */
  const removeAsset = (ids: string[]): void => {
    setMenu(null)
    void run('organize_media', { deletes: ids })
  }

  // -------------------------------------------------------------- selection

  /**
   * `selectMediaPanelItem(_:mode:)` — replacing / toggling / range / extendingRange over
   * the ordered id list, with the anchor untouched by the two range modes.
   */
  const selectTile = (id: string, mode: MediaSelectMode): void => {
    const order = orderedIds
    const i = order.indexOf(id)
    const a = anchor === null ? -1 : order.indexOf(anchor)
    let picked: Set<string>
    let nextAnchor = anchor
    if (mode === 'replacing') {
      picked = new Set([id])
      nextAnchor = id
    } else if (mode === 'toggling') {
      picked = new Set(sel)
      if (picked.has(id)) picked.delete(id)
      else picked.add(id)
      nextAnchor = id
    } else if (a >= 0 && i >= 0) {
      const range = order.slice(Math.min(a, i), Math.max(a, i) + 1)
      picked = mode === 'range' ? new Set(range) : new Set([...sel, ...range])
    } else {
      picked = new Set([id])
      nextAnchor = id
    }
    setSel(order.filter((key) => picked.has(key)))
    setAnchor(nextAnchor)
  }

  /** `contextTargetIds` — the whole selection when the tile you right-clicked is in it. */
  const contextTargetIds = (entry: MediaManifestEntry): string[] =>
    sel.includes(entry.id) ? sel : [entry.id]

  const beginContext = (e: ReactMouseEvent, entry: MediaManifestEntry): void => {
    e.preventDefault()
    e.stopPropagation()
    setRenamingId(null)
    setRenamingFolderPath(null)
    setBgMenu(null)
    setPopup(null)
    const ids = contextTargetIds(entry)
    setMenu({
      x: Math.min(e.clientX, window.innerWidth - 420),
      y: Math.min(e.clientY, window.innerHeight - 340),
      ids,
      entry
    })
  }

  /** `FolderTileView`'s context menu — Open / Rename / Delete, and nothing else. */
  const beginFolderContext = (e: ReactMouseEvent, folder: MediaFolder): void => {
    e.preventDefault()
    e.stopPropagation()
    setRenamingId(null)
    setRenamingFolderPath(null)
    setMenu(null)
    setBgMenu(null)
    setPopup(null)
    setFolderMenu({
      x: Math.min(e.clientX, window.innerWidth - 260),
      y: Math.min(e.clientY, window.innerHeight - 140),
      folder
    })
  }

  /** No confirm, undoable — `organize_media` cascades the subtree itself. */
  const removeFolder = (folder: MediaFolder): void => {
    setFolderMenu(null)
    const path = folderPathOf(manifest?.folders ?? [], folder.id)
    if (path) void run('organize_media', { deletes: [path] })
  }

  /**
   * `timelinePoster(_:)` — the first video/image clip's own asset. The original falls back
   * on `asset.thumbnail`; this build renders the file itself (`TileThumb`), so a video
   * poster is its first frame. No clip to borrow from → no poster, and the tile shows the
   * film.stack placeholder instead.
   */
  const timelinePoster = (t: Timeline): MediaManifestEntry | null => {
    const entries = manifest?.entries ?? []
    for (const track of t.tracks) {
      if (track.type !== 'video') continue
      for (const clip of track.clips) {
        if (clip.mediaType !== 'video' && clip.mediaType !== 'image') continue
        const hit = entries.find((e) => e.id === clip.mediaRef)
        if (hit) return hit
      }
    }
    return null
  }

  /**
   * `TimelineTileView` Open (menu + double-click) — the tab bar's switch: pause, activate,
   * playhead and selection back to zero. The snapshot refresh already syncs
   * `activeTimelineId`, so the store call lands the resets the plain switch wouldn't.
   */
  const openTimeline = async (id: string): Promise<void> => {
    setTlMenu(null)
    const before = useStore.getState().activeTimelineId
    const res = await run('set_active_timeline', { timelineId: id })
    if (!res || before === id) return
    const s = useStore.getState()
    if (s.playing) s.setPlaying(false)
    s.setActiveTimeline(id)
  }

  /** Rename rides the asset tile's inline field — `organize_media` takes a timeline by id. */
  const beginTimelineRename = (t: Timeline): void => {
    setTlMenu(null)
    setMenu(null)
    setRenamingFolderPath(null)
    setRenameDraft(t.name)
    setRenamingId(t.id)
  }

  /** `duplicateTimeline(_:)` — `create_timeline {from}`; the port's copy switches to itself. */
  const duplicateTimeline = async (id: string): Promise<void> => {
    setTlMenu(null)
    const res = await run('create_timeline', { from: id })
    if (!res) return
    const s = useStore.getState()
    s.select([])
    s.setPlayhead(0)
  }

  /** `deleteMediaPanelItems(targeting:)` for a timeline — the tool refuses the last one. */
  const deleteTimelineTile = (id: string): void => {
    setTlMenu(null)
    void run('organize_media', { deletes: [id] })
  }

  /** `TimelineTileView` context menu — the tile's own timeline, never the selection. */
  const beginTimelineContext = (e: ReactMouseEvent, t: Timeline): void => {
    e.preventDefault()
    e.stopPropagation()
    setRenamingId(null)
    setRenamingFolderPath(null)
    setMenu(null)
    setFolderMenu(null)
    setBgMenu(null)
    setPopup(null)
    setTlMenu({
      x: Math.min(e.clientX, window.innerWidth - 260),
      y: Math.min(e.clientY, window.innerHeight - 170),
      timeline: t
    })
  }

  /** The three payloads a folder — a tile or a breadcrumb chip — will accept. */
  const folderDragTypes = (e: React.DragEvent): boolean =>
    e.dataTransfer.types.includes('application/x-palmier-media') ||
    e.dataTransfer.types.includes('application/x-palmier-folder') ||
    e.dataTransfer.types.includes('application/x-palmier-timeline')

  /** `MediaFolderDropTarget` — highlight the folder under the pointer mid-drag. */
  const onFolderOver = (e: React.DragEvent, path: string): void => {
    if (!folderDragTypes(e)) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
    setDropPath((p) => (p === path ? p : path))
  }

  const onFolderLeave = (e: React.DragEvent, path: string): void => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setDropPath((p) => (p === path ? null : p))
  }

  const onFolderDrop = (e: React.DragEvent, path: string): void => {
    const assetId = e.dataTransfer.getData('application/x-palmier-media')
    const folderId = e.dataTransfer.getData('application/x-palmier-folder')
    const timelineId = e.dataTransfer.getData('application/x-palmier-timeline')
    setDropPath(null)
    if (!assetId && !folderId && !timelineId) return
    e.preventDefault()
    e.stopPropagation()
    // `organize_media` takes a move's `items` as asset/timeline ids or folder ids, and the
    // destination as a folder *path* — `''` (the Library chip) is no destination at all, so
    // it goes out as null. The cycle guard lives in the tool, not here.
    moveToFolder(timelineId ? [timelineId] : assetId ? assetId.split(',') : [folderId], path || null)
  }

  // -------------------------------------------------------------- marquee

  /**
   * `marqueeGesture` — a drag over *empty space* only (a cell start aborts), `minimumDistance`
   * 3 before it takes over, clearing the selection first unless Shift extends it.
   */
  const onGridMouseDown = (e: React.MouseEvent): void => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest('[data-asset], [data-folder], [data-timeline]') || target.closest('button, input')) return
    const rects: Array<{ id: string; r: DOMRect }> = []
    for (const node of gridRef.current?.querySelectorAll('[data-asset], [data-folder], [data-timeline]') ?? []) {
      const ds = (node as HTMLElement).dataset
      const id = ds.asset ?? ds.folder ?? ds.timeline
      if (id) rects.push({ id, r: node.getBoundingClientRect() })
    }
    marqueeRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      began: false,
      extending: e.shiftKey,
      base: e.shiftKey ? selRef.current : [],
      rects
    }
    setMarqueeActive(true)
  }

  useEffect(() => {
    if (!marqueeActive) return
    const finish = (): void => {
      const st = marqueeRef.current
      marqueeRef.current = null
      setMarquee(null)
      setMarqueeActive(false)
      if (!st) return
      // `pruneMediaPanelSelectionAnchor()` — an anchor that is no longer selected goes.
      setAnchor((a) => (a && !selRef.current.includes(a) ? null : a))
    }
    const move = (e: MouseEvent): void => {
      const st = marqueeRef.current
      if (!st) return
      const dx = Math.abs(e.clientX - st.startX)
      const dy = Math.abs(e.clientY - st.startY)
      if (!st.began) {
        if (dx < 3 && dy < 3) return // DragGesture(minimumDistance: 3)
        st.began = true
        if (!st.extending) {
          setSel([]) // editor.clearMediaPanelSelection()
          setAnchor(null)
        }
      }
      const rect = {
        left: Math.min(st.startX, e.clientX),
        top: Math.min(st.startY, e.clientY),
        width: dx,
        height: dy
      }
      setMarquee(rect)
      const hit = new Set(st.base)
      for (const { id, r } of st.rects) {
        if (r.right >= rect.left && r.left <= rect.left + rect.width &&
            r.bottom >= rect.top && r.top <= rect.top + rect.height) hit.add(id)
      }
      setSel(orderedRef.current.filter((id) => hit.has(id)))
    }
    const up = (): void => finish()
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      finish()
    }
  }, [marqueeActive])

  const folders = useMemo(() => manifest?.folders ?? [], [manifest])
  const here = currentFolderId ?? null
  const q = query.trim().toLowerCase()

  /**
   * `assetsInCurrentFolder` — `sortAndFilter(editor.assetsIn(folderId:))`: the count row,
   * the folder grid and the filter's scope all read it.
   */
  const assetsInCurrentFolder = useMemo(
    () =>
      sortAndFilter(
        (manifest?.entries ?? []).filter((e) => (e.folderId ?? null) === here),
        q,
        filterTypes,
        filterAI,
        sortMode
      ),
    [manifest, here, q, filterTypes, filterAI, sortMode]
  )

  /** `timelinesInCurrentFolder` — the folder's timelines, name-filtered by the query. */
  const timelinesInCurrentFolder = useMemo(
    () =>
      (snapshot?.doc.timelines ?? []).filter(
        (t) => (t.folderId ?? null) === here && (!q || t.name.toLowerCase().includes(q))
      ),
    [snapshot, here, q]
  )

  /**
   * `entries` — what the Files grid draws. In folder mode that is the folder we stand in;
   * `flat` and `grouped` reach the whole library (`sortAndFilter(editor.mediaAssets)`), and
   * a search is never scoped (`MediaTab+Search.swift`). Filters and the sort apply either way.
   */
  const entries = useMemo(() => {
    const all = manifest?.entries ?? []
    const base = viewMode === 'folder' && !q ? all.filter((e) => (e.folderId ?? null) === here) : all
    return sortAndFilter(base, q, filterTypes, filterAI, sortMode)
  }, [manifest, here, q, viewMode, filterTypes, filterAI, sortMode])

  /**
   * `timelinesInCurrentFolder` vs `searchFilteredTimelines(editor.timelines)` — folder mode
   * scopes timelines to the folder we stand in (`filteredTimelines(in:)`); flat, grouped and
   * the search results reach every timeline in the library, name-filtered.
   */
  const timelines = useMemo(() => {
    const all = snapshot?.doc.timelines ?? []
    const base = viewMode === 'folder' && !q ? all.filter((t) => (t.folderId ?? null) === here) : all
    return q ? base.filter((t) => t.name.toLowerCase().includes(q)) : base
  }, [snapshot, here, q, viewMode])

  /** `mediaPanelOrderedItemIds` — subfolders first, case-insensitive name, then assets. */
  const childFolders = useMemo(() => {
    return folders
      .filter((f) => (f.parentFolderId ?? null) === here)
      .slice()
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
  }, [folders, here])

  /**
   * `groupedGridView`'s sections: the Library root only when it has cells, then every folder
   * by full path (parents before children, siblings clustered), each with its timelines and
   * filtered assets. Empty folders still get a section — the original draws "Empty" in it.
   */
  const groupedSections = useMemo(() => {
    const bucket = new Map<string | null, MediaManifestEntry[]>()
    for (const e of manifest?.entries ?? []) {
      const key = e.folderId ?? null
      const list = bucket.get(key)
      if (list) list.push(e)
      else bucket.set(key, [e])
    }
    const allTimelines = snapshot?.doc.timelines ?? []
    const rootAssets = sortAndFilter(bucket.get(null) ?? [], q, filterTypes, filterAI, sortMode)
    const rootTimelines = allTimelines.filter((t) => (t.folderId ?? null) === null)
    const out: Array<{
      key: string
      title: string
      folderId: string | null
      timelines: Timeline[]
      assets: MediaManifestEntry[]
    }> = []
    if (rootAssets.length || rootTimelines.length) {
      out.push({
        key: '',
        title: t('Library'),
        folderId: null,
        timelines: rootTimelines,
        assets: rootAssets
      })
    }
    const ordered = folders
      .map((f) => ({ f, path: folderPathOf(folders, f.id) }))
      .sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()))
    for (const { f, path } of ordered) {
      out.push({
        key: f.id,
        title: path.split('/').join(' / '),
        folderId: f.id,
        timelines: allTimelines.filter((t) => t.folderId === f.id),
        assets: sortAndFilter(bucket.get(f.id) ?? [], q, filterTypes, filterAI, sortMode)
      })
    }
    return out
  }, [manifest, snapshot, folders, q, filterTypes, filterAI, sortMode])

  /**
   * The ordered id list `selectMediaPanelItem` walks and the marquee collects — folder
   * tiles are items too (Swift's `mediaPanelOrderedItemIds` covers them), so a folder sits
   * between the Library's other tiles in a Shift range. Folder mode runs folders → timelines
   * → assets; flat drops the folders; grouped flattens every uncollapsed section in order;
   * a search swaps in `searchOrderedItemIds` — Spoken → Timelines → Files with duplicates
   * folded out, and a collapsed section contributing nothing.
   */
  const orderedIds = useMemo(() => {
    if (q) {
      const out: string[] = []
      const seen = new Set<string>()
      const push = (id: string): void => {
        if (!seen.has(id)) {
          seen.add(id)
          out.push(id)
        }
      }
      if (!collapsedSearch.has('Spoken')) for (const h of spokenHits) push(h.mediaRef)
      for (const t of timelines) push(t.id)
      for (const e of entries) push(e.id)
      return out
    }
    if (viewMode === 'flat') return [...timelines.map((t) => t.id), ...entries.map((e) => e.id)]
    if (viewMode === 'grouped') {
      const out: string[] = []
      for (const section of groupedSections) {
        if (collapsedGroups.has(section.key)) continue
        out.push(...section.timelines.map((t) => t.id), ...section.assets.map((e) => e.id))
      }
      return out
    }
    return [...childFolders.map((f) => f.id), ...timelines.map((t) => t.id), ...entries.map((e) => e.id)]
  }, [childFolders, timelines, entries, q, spokenHits, collapsedSearch, viewMode, groupedSections, collapsedGroups])

  orderedRef.current = orderedIds
  const idSet = useMemo(() => new Set(orderedIds), [orderedIds])

  /** `MediaTab.breadcrumbItems` — Library, then the chain root→leaf ending on ours. */
  const crumbs = useMemo(
    () => [
      { id: null as string | null, name: t('Library') },
      ...folderChain(folders, currentFolderId).map((f) => ({
        id: f.id as string | null,
        name: f.name
      }))
    ],
    [folders, currentFolderId]
  )

  /**
   * The badge on a folder tile and the context row's `N items`: what a folder holds —
   * subfolders, timelines and assets, the three kinds of cell `MediaTab.cellView(for:)`
   * draws (`itemCountText` counts them all).
   */
  const folderChildCount = useMemo(() => {
    const counts = new Map<string, number>()
    const bump = (parent: string | null | undefined): void => {
      const key = parent ?? '__root__'
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    for (const f of folders) bump(f.parentFolderId)
    for (const e of manifest?.entries ?? []) bump(e.folderId)
    for (const t of snapshot?.doc.timelines ?? []) bump(t.folderId)
    return counts
  }, [folders, manifest, snapshot])
  const selSet = useMemo(() => new Set(sel), [sel])
  /** `isOnTimeline` — the little capsule under a tile that is already cut into the timeline. */
  const onTimeline = useMemo(() => {
    const ids = new Set<string>()
    for (const track of timeline?.tracks ?? []) for (const clip of track.clips) ids.add(clip.mediaRef)
    return ids
  }, [timeline])

  // Selection follows the list it points at: items that vanish are pruned
  // (`pruneMediaPanelSelectionAnchor`), and the anchor goes with them. The query itself
  // never clears the selection — a hit that keeps matching stays selected while you type,
  // exactly like the original's search view (which only ever prunes to what is visible).
  useEffect(() => {
    setSel((s) => {
      const keep = s.filter((id) => idSet.has(id))
      return keep.length === s.length ? s : keep
    })
    setAnchor((a) => (a && !idSet.has(a) ? null : a))
  }, [idSet])

  const importFiles = async (): Promise<void> => {
    await importMediaDialog()
  }

  /**
   * `MediaTab.handlePanelFinderDrop` — files dropped anywhere on the browser are imported
   * into the folder being browsed; a grouped section overrides the destination with its own
   * folder (`groupedSection`'s `.onDrop`). A drag that carries no paths (the panel's own
   * tiles, or a payload without `File.path`) is left to the other handlers.
   */
  const importDropped = (files: FileList | null, into?: string | null): void => {
    const list = Array.from(files ?? [])
    if (!list.length) return
    const paths = list.map(droppedPath).filter((p) => p.length > 0)
    if (!paths.length) {
      useStore.getState().notify(t('Could not read the dropped file path.'), true)
      return
    }
    // `into` is a folder path for a drop on one grouped section; the panel-wide drop
    // lands in the folder being browsed (`MediaTab.handlePanelFinderDrop`).
    void importMediaPaths(paths, into !== undefined ? into : currentFolderId ? folderPathOf(folders, currentFolderId) : null)
  }

  const addToTimeline = (entry: MediaManifestEntry): void => {
    void placeWithSettingsCheck([entry.id], () =>
      run('add_clips', {
        entries: [{ mediaRef: entry.id, startFrame: Math.round(playhead) }]
      })
    )
  }

  /** `organizeWithAgent()` — the original's prompt verbatim, on a fresh draft. */
  const organizeWithAgent = (): void => {
    setPopup(null)
    const s = useStore.getState()
    s.setDraft(
      'Organize my media library. Review the assets, group related ones into clearly named ' +
        'folders, and give generically-named assets short descriptive names - inspect an asset ' +
        'when its name is unclear. Don’t delete anything or change the timeline.'
    )
    s.setAgentOpen(true)
  }

  /**
   * `MatteSheet.create()` → `EditorViewModel.createMatte(hex:aspect:)`: fill a canvas at the
   * aspect’s pixel size, hand main the PNG to write, then import it through the ordinary
   * `import_media` tool so the library change lands in the shared undo history.
   */
  const createMatte = async (hex: string, aspect: MatteAspectId): Promise<void> => {
    try {
      const dims = matteSize(aspect, timeline?.width ?? 1920, timeline?.height ?? 1080)
      const canvas = document.createElement('canvas')
      canvas.width = dims.width
      canvas.height = dims.height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('could not get a 2d canvas')
      ctx.fillStyle = hex
      ctx.fillRect(0, 0, dims.width, dims.height)
      const res = await window.palmier.createMatte(canvas.toDataURL('image/png').split(',')[1] ?? '')
      if (!res.ok) throw new Error(res.error)
      const name =
        aspect === 'project' ? `Matte — ${dims.width}x${dims.height}` : `Matte — ${aspect}`
      const out = await run('import_media', { source: { path: res.path }, name })
      if (!out) throw new Error('the import was refused')
      setMatteOpen(false)
      useStore.getState().notify(`Matte created: ${name}`)
    } catch (e) {
      // The sheet stays up on failure so the colour/aspect can be retried.
      const msg = e instanceof Error ? e.message : String(e)
      useStore.getState().notify(`Create Matte failed: ${msg}`, true)
      console.log(`[matte] ${msg}`)
    }
  }

  /** `mediaBrowserContextMenu` — the panel's own menu: New Folder + Import Media… */
  const onBgContext = (e: ReactMouseEvent): void => {
    if ((e.target as HTMLElement).closest('[data-asset], [data-folder]')) return
    e.preventDefault()
    setMenu(null)
    setFolderMenu(null)
    setPopup(null)
    setBgMenu({ x: Math.min(e.clientX, window.innerWidth - 340), y: Math.min(e.clientY, window.innerHeight - 130) })
  }

  const activeTimelineName =
    snapshot?.doc.timelines.find((t) => t.id === timeline?.id)?.name ?? t('Untitled')

  /**
   * `MediaTab.gridDimensions(for:)` — the grid pads `md` each side, so the usable strip is
   * the measured width minus `md * 2`; columns grow while a tile stays at least
   * `thumbnailSize` — and during a search, `resultsGrid`'s adaptive `thumbnailSize * 1.4`.
   */
  const searching = query.trim().length > 0
  const usable = Math.max(0, gridW - TILE_SPACING * 2)
  const minW = searching ? Math.round(thumb * 1.4) : thumb
  const cols = Math.max(1, Math.floor((usable + TILE_SPACING) / (minW + TILE_SPACING)))
  const tileW = Math.max(minW, (usable - (cols - 1) * TILE_SPACING) / Math.max(1, cols))
  /** Roughly a character at the 9 px label (`FontSize.xxs`) — enough for middle truncation. */
  const nameChars = Math.max(8, Math.floor((tileW - 14) / 5.4))

  /**
   * `EditorWindowController`'s media-panel key set: arrows walk
   * `mediaPanelOrderedItemIds` by `mediaPanelColumnCount`, Return opens a lone selected
   * folder, ⌘A takes every visible item. The browser owns the selection, so the
   * window-level handler reaches it through `mediaPanelKeys.ts`.
   */
  const handleMediaKey = (command: MediaPanelCommand): boolean => {
    if (command === 'clear') {
      // `EditorWindowController.handlePanelFocus` — focusing the timeline pane drops the
      // media panel's own selection.
      if (!sel.length) return false
      setSel([])
      setAnchor(null)
      return true
    }
    if (command === 'selectAll') {
      if (!orderedIds.length) return false
      setSel(orderedIds)
      setAnchor(orderedIds[0] ?? null)
      return true
    }
    if (command === 'open') {
      if (sel.length !== 1) return false
      const id = sel[0]
      if (!folders.some((f) => f.id === id)) return false
      openFolder(id)
      return true
    }
    if (!orderedIds.length) return false
    const step =
      command === 'left' ? -1 : command === 'right' ? 1 : command === 'up' ? -cols : cols
    const selected = new Set(sel)
    let index = -1
    for (let i = orderedIds.length - 1; i >= 0; i--) {
      if (selected.has(orderedIds[i])) {
        index = i
        break
      }
    }
    let next: string
    if (index >= 0) {
      const target = Math.max(0, Math.min(orderedIds.length - 1, index + step))
      if (target === index) return false
      next = orderedIds[target]
    } else {
      // `MediaSelectionDirection.startsFromEnd` — ←/↑ start at the last item.
      next =
        command === 'left' || command === 'up'
          ? orderedIds[orderedIds.length - 1]
          : orderedIds[0]
    }
    selectTile(next, 'replacing')
    // `selectMediaPanelItem` also previews an asset and scrolls the target into view.
    if (manifest?.entries.some((e) => e.id === next)) {
      useStore.getState().openPreviewTab(next, 0, true)
    }
    const node = gridRef.current?.querySelector(
      `[data-asset="${CSS.escape(next)}"], [data-folder="${CSS.escape(next)}"], [data-timeline="${CSS.escape(next)}"]`
    )
    node?.scrollIntoView({ block: 'nearest' })
    return true
  }
  mediaKeysRef.current = handleMediaKey

  useEffect(() => {
    setMediaPanelCommandHandler((command) => mediaKeysRef.current(command))
    return () => setMediaPanelCommandHandler(null)
  }, [])

  /**
   * `MediaTab.showsEmptyState` — the *library's* emptiness: no assets and no folders
   * (timelines don't count). It outranks a search, so the plate belongs to an empty
   * library only; a query that misses says so inside the results view instead. An empty
   * folder draws nothing, as the original does.
   */
  const showEmpty = (manifest?.entries.length ?? 0) === 0 && (manifest?.folders.length ?? 0) === 0
  /**
   * `MediaTab.itemCountText` — `currentFolderItemCount`: subfolders + timelines + assets
   * of the folder we are standing in, each name-filtered by the query. It stays
   * folder-scoped while the results themselves span the library, exactly as the original.
   */
  const visibleCount = useMemo(() => {
    const sub = folders.filter(
      (f) => (f.parentFolderId ?? null) === here && (!q || f.name.toLowerCase().includes(q))
    ).length
    return sub + timelinesInCurrentFolder.length + assetsInCurrentFolder.length
  }, [folders, here, q, timelinesInCurrentFolder, assetsInCurrentFolder])

  /**
   * `TimelineTileView` — the cell kind between folders and assets: poster or the
   * film.stack placeholder, the duration badge, the top-leading type badge (only with a
   * poster), the active dot, inline rename, double-click to open. The search's Timelines
   * section renders this very tile.
   */
  const timelineTile = (t: Timeline): JSX.Element => {
    const poster = timelinePoster(t)
    const isActive = activeTimelineId === t.id
    const renaming = renamingId === t.id
    const frames = timelineFrames(t)
    return (
      <div
        key={t.id}
        className="media-item"
        data-timeline={t.id}
        data-selected={selSet.has(t.id) || undefined}
        style={{ width: tileW }}
        draggable={!renaming}
        onDragStart={(e) => {
          e.dataTransfer.setData('application/x-palmier-timeline', t.id)
          e.dataTransfer.effectAllowed = 'move'
        }}
        onClick={(e) => {
          setMenu(null)
          setFolderMenu(null)
          setTlMenu(null)
          setBgMenu(null)
          selectTile(t.id, modeOf(e))
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('input')) return
          e.stopPropagation()
          void openTimeline(t.id)
        }}
        onContextMenu={(e) => beginTimelineContext(e, t)}
        title={t.name}
      >
        {/* `TimelineTileView`'s artwork: the poster, or the placeholder on the fill. */}
        <div className={poster ? 'mi-thumb' : 'mi-thumb mi-folder-thumb'}>
          {poster ? (
            <>
              <TileThumb entry={poster} />
              <span className={`mi-type${isActive ? ' active' : ''}`}>
                <FilmStackGlyph />
              </span>
            </>
          ) : (
            <FilmStackGlyph className="mi-tl-icon" />
          )}
          {frames > 0 && <span className="mi-dur">{tileDuration(frames / Math.max(t.fps, 1))}</span>}
        </div>
        <div className="mi-name-wrap">
          {renaming ? (
            <input
              className="mi-rename"
              value={renameDraft}
              autoFocus
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitRename()
                if (e.key === 'Escape') setRenamingId(null)
              }}
              onMouseDown={(e) => e.stopPropagation()}
            />
          ) : (
            <span
              className="mi-name"
              title={t.name}
              onDoubleClick={(e) => {
                e.stopPropagation()
                beginTimelineRename(t)
              }}
            >
              {isActive && <i className="mi-dot" />}
              {middleTruncate(t.name, nameChars)}
            </span>
          )}
        </div>
      </div>
    )
  }

  /** The library's asset tile — the search's `fileCard` with the port's full cell chrome. */
  const assetTile = (entry: MediaManifestEntry): JSX.Element => (
    <div
      key={entry.id}
      className="media-item"
      data-asset={entry.id}
      data-selected={selSet.has(entry.id) || undefined}
      style={{ width: tileW }}
      draggable={renamingId !== entry.id}
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-palmier-media', entry.id)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onClick={(e) => {
        setMenu(null)
        setBgMenu(null)
        const mode = modeOf(e)
        selectTile(entry.id, mode)
        // `selectMediaPanelItem` → `previewMediaPanelAsset`: every click opens the
        // asset's source tab; only the replacing path also clears the timeline
        // selection (`selectMediaAsset`). Range/toggle keep the panel selection.
        const before = useStore.getState().activePreviewTabId
        useStore.getState().openPreviewTab(entry.id, 0, mode === 'replacing')
        skipPreviewTabSync.current =
          mode !== 'replacing' && useStore.getState().activePreviewTabId !== before
      }}
      onContextMenu={(e) => beginContext(e, entry)}
      title={`${entry.name}${entry.generationStatus ? ` (${entry.generationStatus})` : ''}`}
    >
      {/* `thumbnailContent` in its 16:9 window: the artwork, the badges, the border. */}
      <div className="mi-thumb">
        <TileThumb entry={entry} />
        {entry.generationInput && <span className="mi-ai">{t('AI')}</span>}
        <span className="mi-actions">
          <button
            className="mi-act"
            title={t('Add at playhead')}
            onClick={(e) => {
              e.stopPropagation()
              addToTimeline(entry)
            }}
          >
            +
          </button>
          <button
            className="mi-act"
            title={t('Add to chat')}
            onClick={(e) => {
              e.stopPropagation()
              attachAssetNames([entry.name])
            }}
          >
            ❞
          </button>
        </span>
        {(entry.type === 'video' || entry.type === 'audio') && entry.duration > 0 && (
          <span className="mi-dur">{tileDuration(entry.duration)}</span>
        )}
      </div>
      {onTimeline.has(entry.id) && (
        <div className="mi-tl" style={{ background: TYPE_TINT[entry.type] ?? TYPE_TINT.video }} />
      )}
      <div className="mi-name-wrap">
        {renamingId === entry.id ? (
          <input
            className="mi-rename"
            value={renameDraft}
            autoFocus
            onChange={(e) => setRenameDraft(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void commitRename()
              if (e.key === 'Escape') setRenamingId(null)
            }}
            onMouseDown={(e) => e.stopPropagation()}
          />
        ) : (
          <span
            className="mi-name"
            title={entry.name}
            onDoubleClick={(e) => {
              e.stopPropagation()
              beginRename(entry)
            }}
          >
            {middleTruncate(entry.name, nameChars)}
          </span>
        )}
      </div>
    </div>
  )

  /**
   * `momentHeader(_:)` — a section title row: chevron (collapsible sections only), the
   * section icon, the title, the monospaced count, then the row's own slack.
   */
  const searchHeader = (title: string, icon: JSX.Element, count: number, collapsible = false): JSX.Element => {
    const isCollapsed = collapsedSearch.has(title)
    const toggle = (): void => {
      setCollapsedSearch((prev) => {
        const next = new Set(prev)
        if (next.has(title)) next.delete(title)
        else next.add(title)
        return next
      })
    }
    return (
      <button
        key={title}
        type="button"
        className={`ms-header${collapsible ? ' collapsible' : ''}`}
        aria-expanded={collapsible ? !isCollapsed : undefined}
        onClick={collapsible ? toggle : undefined}
      >
        {collapsible && (
          <span className="ms-chev" aria-hidden="true">
            {isCollapsed ? '▸' : '▾'}
          </span>
        )}
        {icon}
        <span className="ms-title">{t(title)}</span>
        <span className="ms-count">{count}</span>
      </button>
    )
  }

  /**
   * `spokenRow(_:)` — the hit's frame, the transcript excerpt (3 lines), `name · timecode`.
   * The tap selects like any tile (this build has no asset preview tab to seek); the drag
   * carries both the plain asset payload and the *segment* so a folder move still works
   * while the timeline places exactly the matched range.
   */
  const spokenRow = (hit: SpokenHit, i: number): JSX.Element => {
    const entry = manifest?.entries.find((e) => e.id === hit.mediaRef) ?? null
    const hitW = Math.round(thumb * 1.4)
    const range: [number, number] = [hit.startSeconds, Math.max(hit.endSeconds, hit.startSeconds + 0.1)]
    return (
      <div
        key={`${hit.mediaRef}@${i}`}
        className="ms-row"
        data-asset={hit.mediaRef}
        data-selected={selSet.has(hit.mediaRef) || undefined}
        draggable={renamingId !== hit.mediaRef}
        onDragStart={(e) => {
          e.dataTransfer.setData('application/x-palmier-media', hit.mediaRef)
          e.dataTransfer.setData(
            'application/x-palmier-media-segment',
            JSON.stringify({ id: hit.mediaRef, source: range })
          )
          e.dataTransfer.effectAllowed = 'copy'
        }}
        onClick={(e) => {
          setMenu(null)
          setFolderMenu(null)
          setTlMenu(null)
          setBgMenu(null)
          const mode = modeOf(e)
          selectTile(hit.mediaRef, mode)
          const before = useStore.getState().activePreviewTabId
          useStore
            .getState()
            .openPreviewTab(
              hit.mediaRef,
              Math.round(hit.startSeconds * (timeline?.fps || 30)),
              mode === 'replacing'
            )
          skipPreviewTabSync.current =
            mode !== 'replacing' && useStore.getState().activePreviewTabId !== before
        }}
        title={entry ? entry.name : hit.name}
      >
        <HitThumb entry={entry} time={hit.startSeconds} width={hitW} height={Math.round((hitW * 9) / 16)} />
        <span className="ms-text">
          <span className="ms-line">{hit.text}</span>
          <span className="ms-meta">
            {(entry ? entry.name : hit.name) || t('Untitled')} · {searchTimecode(hit.startSeconds)}
          </span>
        </span>
      </div>
    )
  }

  return (
    <div
      className={`panel-drop${dragOver ? ' over' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDragOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files?.length) return
        e.preventDefault()
        setDragOver(false)
        importDropped(e.dataTransfer.files)
      }}
    >
      <header className="panel-head">
        <strong>{t('Media')}</strong>
        <div className="head-actions">
          <button className="btn primary" onClick={() => void importFiles()} disabled={busy > 0}>
            {t('Import')}
          </button>
          {/* `overflowMenu` — the ⋯ that closes the panel's action row. */}
          <div className="pop-wrap">
            <button
              className="btn icon"
              aria-label={t('More media actions')}
              aria-expanded={popup === 'more'}
              onClick={() => togglePopup('more')}
            >
              ⋯
            </button>
            {popup === 'more' && (
              <div id="media-more-menu" className="ctx-menu pop-menu" role="menu">
                <button className="ctx-item" onClick={newFolder}>
                  {t('New Folder')}
                </button>
                <button
                  className="ctx-item"
                  onClick={() => {
                    setPopup(null)
                    setMatteOpen(true)
                  }}
                >
                  {t('Create Matte')}
                </button>
                <button
                  className="ctx-item"
                  onClick={organizeWithAgent}
                  disabled={!canOrganize}
                  title={
                    canOrganize
                      ? t('Ask the agent to tidy the library.')
                      : t('The agent needs an API key or a base URL in Settings.')
                  }
                >
                  {t('Organize with Agent')}
                </button>
              </div>
            )}
          </div>
        </div>
      </header>
      <div className="panel-tools">
        <input
          className="panel-search"
          placeholder={t('Search…')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {/* `displayControls` — View modes then `ThumbnailPreset` sizes, one menu. */}
        <div className="pop-wrap">
          <button
            className="btn icon"
            aria-label={t('View')}
            aria-expanded={popup === 'display'}
            onClick={() => togglePopup('display')}
          >
            ▦
          </button>
          {popup === 'display' && (
            <div id="media-zoom-menu" className="ctx-menu pop-menu" role="menu">
              <div className="ctx-label">{t('View')}</div>
              {VIEW_MODES.map((mode) => (
                <button
                  key={mode.id}
                  className="ctx-item"
                  onClick={() => chooseViewMode(mode.id)}
                >
                  {viewMode === mode.id ? `✓ ${t(mode.title)}` : t(mode.title)}
                </button>
              ))}
              <div className="ctx-sep" />
              <div className="ctx-label">{t('Thumbnail Size')}</div>
              {TILE_PRESETS.map((p) => (
                <button
                  key={p.id}
                  className="ctx-item"
                  onClick={() => {
                    setThumb(p.size)
                    setPopup(null)
                  }}
                >
                  {thumb === p.size ? `✓ ${t(p.title)}` : t(p.title)}
                </button>
              ))}
            </div>
          )}
        </div>
        {/* `SortMode.allCases` — Date Added is the manifest order, the original's default. */}
        <div className="pop-wrap">
          <button
            className="btn icon"
            aria-label={t('Sort')}
            aria-expanded={popup === 'sort'}
            onClick={() => togglePopup('sort')}
          >
            ⇅
          </button>
          {popup === 'sort' && (
            <div id="media-sort-menu" className="ctx-menu pop-menu" role="menu">
              {SORT_MODES.map((mode) => (
                <button
                  key={mode.id}
                  className="ctx-item"
                  onClick={() => {
                    setSortMode(mode.id)
                    setPopup(null)
                  }}
                >
                  {sortMode === mode.id ? `✓ ${t(mode.title)}` : t(mode.title)}
                </button>
              ))}
            </div>
          )}
        </div>
        {/* The filter menu turns accent when a type or the AI flag is active. */}
        <div className="pop-wrap">
          <button
            className={`btn icon media-filter${filterTypes.size || filterAI ? ' on' : ''}`}
            aria-label={t('Filter')}
            aria-expanded={popup === 'filter'}
            onClick={() => togglePopup('filter')}
          >
            ☰
          </button>
          {popup === 'filter' && (
            <div id="media-filter-menu" className="ctx-menu pop-menu" role="menu">
              {FILTER_TYPES.map((type) => (
                <button
                  key={type.id}
                  className="ctx-item"
                  onClick={() => {
                    setFilterTypes((prev) => {
                      const next = new Set(prev)
                      if (next.has(type.id)) next.delete(type.id)
                      else next.add(type.id)
                      return next
                    })
                    setPopup(null)
                  }}
                >
                  {filterTypes.has(type.id) ? `✓ ${t(type.title)}` : t(type.title)}
                </button>
              ))}
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  setFilterAI((v) => !v)
                  setPopup(null)
                }}
              >
                {filterAI ? `✓ ${t('AI Generated')}` : t('AI Generated')}
              </button>
              <div className="ctx-sep" />
              <button
                className="ctx-item"
                onClick={() => {
                  setFilterTypes(new Set())
                  setFilterAI(false)
                  setPopup(null)
                }}
              >
                {t('Clear Filters')}
              </button>
            </div>
          )}
        </div>
      </div>
      {/* `MediaTab.contextBar` — the breadcrumb (Library › … › leaf) in folder mode, the
          view-mode title in Flat/Grouped, and the folder-scoped item count either way. */}
      <div className="media-context">
        {viewMode === 'folder' ? (
          <div className="mc-crumbs">
            {crumbs.map((c, i) => {
              const chipPath = c.id ? folderPathOf(folders, c.id) : ''
              const over = dropPath !== null && dropPath === chipPath
              return (
                <span key={c.id ?? '__root__'} className="mc-slot">
                  {i > 0 && (
                    <span className="mc-sep" aria-hidden="true">
                      ›
                    </span>
                  )}
                  <button
                    className={`mc-chip${i === crumbs.length - 1 ? ' leaf' : ''}${over ? ' over' : ''}`}
                    title={chipPath || t('Library')}
                    onClick={() => openFolder(c.id)}
                    onDragOver={(e) => onFolderOver(e, chipPath)}
                    onDragLeave={(e) => onFolderLeave(e, chipPath)}
                    onDrop={(e) => onFolderDrop(e, chipPath)}
                  >
                    {c.name}
                  </button>
                </span>
              )
            })}
          </div>
        ) : (
          <span className="mc-mode">{t(viewMode === 'flat' ? 'Flat' : 'Grouped')}</span>
        )}
        <span className="mc-count">
          {visibleCount} item{visibleCount === 1 ? '' : 's'}
        </span>
      </div>
      <div
        className={`media-grid${searching ? ' searching' : ''}${
          !searching && viewMode === 'grouped' ? ' grouped' : ''
        }`}
        ref={gridRef}
        onMouseDown={onGridMouseDown}
        onContextMenu={onBgContext}
      >
        {showEmpty && (
          <div className="panel-empty">
            {t('No media yet.')}
            <br />
            <span>{t('Drop files here or import from disk')}</span>
          </div>
        )}
        {!searching &&
          viewMode === 'folder' &&
          childFolders.map((f) => {
            const path = folderPathOf(folders, f.id)
            const count = folderChildCount.get(f.id) ?? 0
            const renaming = renamingFolderPath === path
            return (
              <div
                key={f.id}
                className="media-item mi-folder"
                data-folder={f.id}
                data-selected={selSet.has(f.id) || undefined}
                data-drop={dropPath !== null && dropPath === path ? '1' : undefined}
                style={{ width: tileW }}
                draggable={!renaming}
                onDragStart={(e) => {
                  e.dataTransfer.setData('application/x-palmier-folder', f.id)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onDragOver={(e) => onFolderOver(e, path)}
                onDragLeave={(e) => onFolderLeave(e, path)}
                onDrop={(e) => onFolderDrop(e, path)}
                onClick={(e) => {
                  setMenu(null)
                  setFolderMenu(null)
                  setBgMenu(null)
                  selectTile(f.id, modeOf(e))
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation()
                  openFolder(f.id)
                }}
                onContextMenu={(e) => beginFolderContext(e, f)}
                title={path}
              >
                {/* `FolderTileView`'s 16:9 window: the glyph on the fill, the count badge. */}
                <div className="mi-thumb mi-folder-thumb">
                  <svg className="mi-folder-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 6.6A1.6 1.6 0 0 1 4.6 5h4.36c.4 0 .78.16 1.06.44l1.06 1.06c.28.28.66.44 1.06.44H19.4A1.6 1.6 0 0 1 21 8.54v8.86A1.6 1.6 0 0 1 19.4 19H4.6A1.6 1.6 0 0 1 3 17.4z" />
                  </svg>
                  {count > 0 && <span className="mi-badge">{count > 999 ? '999+' : count}</span>}
                </div>
                <div className="mi-name-wrap">
                  {renaming ? (
                    <input
                      className="mi-rename"
                      value={renameDraft}
                      autoFocus
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void commitRename()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitRename()
                        if (e.key === 'Escape') setRenamingFolderPath(null)
                      }}
                      onMouseDown={(e) => e.stopPropagation()}
                    />
                  ) : (
                    <span
                      className="mi-name"
                      title={f.name}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                        beginFolderRename(f)
                      }}
                    >
                      {middleTruncate(f.name, nameChars)}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        {/* `groupedGridView` — folder sections, root = Library, each foldable; a folder
            title opens that folder (and Flat/Grouped come back via the Library chip). */}
        {!searching && viewMode === 'grouped' && (
          <div className="mg-list">
            {groupedSections.map((section) => {
              const collapsed = collapsedGroups.has(section.key)
              // `groupedSection`'s `.onDrop(of: [.fileURL, .text], into: folderId)` — the
              // whole section is a drop target: app payloads move, Explorer files import.
              const sectionPath = section.folderId ? folderPathOf(folders, section.folderId) : ''
              const over = dropPath !== null && dropPath === sectionPath
              return (
                <div
                  className="mg-section"
                  key={section.key || '__root__'}
                  data-group={section.key}
                  data-drop={over || undefined}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes('Files')) {
                      e.preventDefault()
                      e.stopPropagation()
                      e.dataTransfer.dropEffect = 'copy'
                      setDropPath((p) => (p === sectionPath ? p : sectionPath))
                      return
                    }
                    onFolderOver(e, sectionPath)
                  }}
                  onDragLeave={(e) => onFolderLeave(e, sectionPath)}
                  onDrop={(e) => {
                    if (e.dataTransfer.files?.length) {
                      e.preventDefault()
                      e.stopPropagation()
                      setDropPath(null)
                      importDropped(e.dataTransfer.files, sectionPath || null)
                      return
                    }
                    onFolderDrop(e, sectionPath)
                  }}
                >
                  <div className="mg-head">
                    <button
                      className="mg-chev"
                      aria-expanded={!collapsed}
                      title={t(collapsed ? 'Expand' : 'Collapse')}
                      onClick={() =>
                        setCollapsedGroups((prev) => {
                          const next = new Set(prev)
                          if (next.has(section.key)) next.delete(section.key)
                          else next.add(section.key)
                          return next
                        })
                      }
                    >
                      {collapsed ? '▸' : '▾'}
                    </button>
                    {section.folderId ? (
                      <button
                        className="mg-title"
                        title={`${t('Open')} ${section.title}`}
                        onClick={() => openFolder(section.folderId)}
                      >
                        <svg className="mg-folder" viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M3 6.6A1.6 1.6 0 0 1 4.6 5h4.36c.4 0 .78.16 1.06.44l1.06 1.06c.28.28.66.44 1.06.44H19.4A1.6 1.6 0 0 1 21 8.54v8.86A1.6 1.6 0 0 1 19.4 19H4.6A1.6 1.6 0 0 1 3 17.4z" />
                        </svg>
                        {section.title}
                      </button>
                    ) : (
                      <span className="mg-title">{section.title}</span>
                    )}
                    <span className="mg-count">
                      {section.timelines.length + section.assets.length}
                    </span>
                  </div>
                  {!collapsed && (
                    <>
                      <div className="mg-divider" />
                      {section.assets.length === 0 && section.timelines.length === 0 ? (
                        <div className="mg-empty">{t('Empty')}</div>
                      ) : (
                        <div className="mg-grid">
                          {section.timelines.map(timelineTile)}
                          {section.assets.map(assetTile)}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {/* `searchResults` — the sectioned view: Spoken (collapsible), Timelines, Files.
            Moments stays absent until this build has a visual index to fill it; the
            section order and the deduped walk are `searchOrderedItemIds`. */}
        {searching && spokenHits.length > 0 && searchHeader('Spoken', <WaveGlyph />, spokenHits.length, true)}
        {searching && spokenHits.length > 0 && !collapsedSearch.has('Spoken') && spokenHits.map(spokenRow)}
        {searching && timelines.length > 0 && (
          searchHeader('Timelines', <FilmStackGlyph className="ms-ic" />, timelines.length)
        )}
        {(searching || viewMode !== 'grouped') && timelines.map(timelineTile)}
        {searching && entries.length > 0 && searchHeader('Files', <DocGlyph />, entries.length)}
        {(searching || viewMode !== 'grouped') && entries.map(assetTile)}
        {searching && !spokenHits.length && !timelines.length && !entries.length && (
          <div className="ms-none">No matches for “{query.trim()}”</div>
        )}
        {marquee && <div className="media-marquee" style={marquee} />}
      </div>
      <footer className="panel-foot">
        <span>{searching ? orderedIds.length : entries.length + timelines.length} items</span>
        <span>→ {activeTimelineName}</span>
      </footer>

      {menu && (
        <div
          id="media-ctx-menu"
          className="ctx-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {/* `moveToFolderMenu(for:)` — destinations are folder *paths*, the `organize_media` key. */}
          <div className="ctx-item has-sub" role="menuitem" aria-haspopup="true">
            {t('Move to Folder')}
            <span className="ctx-arrow" aria-hidden="true">▸</span>
            <div className="ctx-menu ctx-sub">
              <button className="ctx-item" onClick={() => newFolderFor(menu.ids)}>
                {t('New Folder')}
              </button>
              {menu.entry.folderId && (
                <button className="ctx-item" onClick={() => moveToFolder(menu.ids, null)}>
                  {t('Library')}
                </button>
              )}
              {(manifest?.folders?.length ?? 0) > 0 && (
                <>
                  <div className="ctx-sep" />
                  {(manifest?.folders ?? []).map((f) => {
                    const p = folderPathOf(manifest?.folders ?? [], f.id)
                    const here = folderPathOf(manifest?.folders ?? [], menu.entry.folderId)
                    return (
                      <button
                        key={f.id}
                        className="ctx-item"
                        title={p}
                        disabled={p === here}
                        onClick={() => moveToFolder(menu.ids, p)}
                      >
                        {p}
                      </button>
                    )
                  })}
                </>
              )}
            </div>
          </div>
          <div className="ctx-sep" />

          {/* `if ids.count == 1, ids.first == asset.id` — only a lone selected tile. */}
          {menu.ids.length === 1 && menu.ids[0] === menu.entry.id && (
            <>
              <button className="ctx-item" onClick={() => beginRename(menu.entry)}>
                {t('Rename')}
              </button>
              {/* `AIEditMenu` renders a disabled button when the account can't generate — which in
                  this build is always: generation backends are honest stubs. */}
              <span
                className="ctx-item disabled"
                title={t('AI Edit needs a Palmier account and generation models — not part of this build.')}
              >
                {t('AI Edit')}
              </span>
              <div className="ctx-sep" />
            </>
          )}

          {menu.ids.some((id) => {
            const row = manifest?.entries.find((x) => x.id === id)
            return row ? canExtractAudio(row) : false
          }) && (
            <button className="ctx-item" onClick={() => void extractAudio(menu.ids)}>
              {t('Extract Audio')}
            </button>
          )}
          <button
            className="ctx-item"
            onClick={() => {
              setMenu(null)
              void revealPaths(menu.ids)
            }}
          >
            {t('Reveal in Explorer')}
          </button>
          <button
            className="ctx-item"
            onClick={() => {
              setMenu(null)
              void copyPaths(menu.ids)
            }}
          >
            {t('Copy Path')}
          </button>
          <div className="ctx-sep" />
          <button className="ctx-item danger" onClick={() => removeAsset(menu.ids)}>
            {t('Delete')}
          </button>
        </div>
      )}

      {/* `FolderTileView`'s menu — Open / Rename / Delete, and nothing else. */}
      {folderMenu && (
        <div
          id="media-folder-menu"
          className="ctx-menu"
          style={{ left: folderMenu.x, top: folderMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button className="ctx-item" onClick={() => openFolder(folderMenu.folder.id)}>
            {t('Open')}
          </button>
          <button className="ctx-item" onClick={() => beginFolderRename(folderMenu.folder)}>
            {t('Rename')}
          </button>
          <div className="ctx-sep" />
          <button className="ctx-item danger" onClick={() => removeFolder(folderMenu.folder)}>
            {t('Delete')}
          </button>
        </div>
      )}

      {/* `TimelineTileView`'s menu — Open / Rename / Duplicate / ─ / Delete, the last one
          disabled while this is the only timeline (`canDelete`). */}
      {tlMenu && (
        <div
          id="media-timeline-menu"
          className="ctx-menu"
          style={{ left: tlMenu.x, top: tlMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button className="ctx-item" onClick={() => void openTimeline(tlMenu.timeline.id)}>
            {t('Open')}
          </button>
          <button className="ctx-item" onClick={() => beginTimelineRename(tlMenu.timeline)}>
            {t('Rename')}
          </button>
          <button className="ctx-item" onClick={() => void duplicateTimeline(tlMenu.timeline.id)}>
            {t('Duplicate')}
          </button>
          <div className="ctx-sep" />
          <button
            className="ctx-item danger"
            disabled={(snapshot?.doc.timelines.length ?? 1) <= 1}
            onClick={() => deleteTimelineTile(tlMenu.timeline.id)}
          >
            {t('Delete')}
          </button>
        </div>
      )}

      {/* `MediaTab.mediaBrowserContextMenu` — exactly two items, for empty space only. */}
      {bgMenu && (
        <div
          id="media-bg-menu"
          className="ctx-menu"
          style={{ left: bgMenu.x, top: bgMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button className="ctx-item" onClick={newFolder}>
            {t('New Folder')}
          </button>
          <button
            className="ctx-item"
            onClick={() => {
              setBgMenu(null)
              void importFiles()
            }}
          >
            {t('Import Media…')}
          </button>
        </div>
      )}

      {matteOpen && (
        <MatteSheet
          width={timeline?.width ?? 1920}
          height={timeline?.height ?? 1080}
          onClose={() => setMatteOpen(false)}
          onCreate={createMatte}
        />
      )}
    </div>
  )
}

// --------------------------------------------------------------------------
// panel shell
// --------------------------------------------------------------------------

type MediaSection = 'media' | 'index' | 'captions' | 'audio'

/** `MediaPanelSection` — the four title tabs above the panel body. */
const SECTIONS: ReadonlyArray<{ id: MediaSection; title: string; path: string }> = [
  { id: 'media', title: 'Media', path: 'M1.8 4.6c0-.8.6-1.4 1.4-1.4h2.7l1.4 1.6h5.9c.8 0 1.4.6 1.4 1.4v5.6c0 .8-.6 1.4-1.4 1.4H3.2c-.8 0-1.4-.6-1.4-1.4z' },
  { id: 'index', title: 'Index', path: 'M2.5 3.4h11v9.2h-11zM4.6 5.8h6.8M4.6 8h6.8M4.6 10.2h4.4' },
  { id: 'captions', title: 'Captions', path: 'M2.2 3.6h11.6v7.4H8.6l-2.9 2.3v-2.3H2.2zM4.6 6.3h6.8M4.6 8.5h4.6' },
  { id: 'audio', title: 'Audio', path: 'M2.6 6.6v2.8M5.2 4.6v6.8M7.8 3.2v9.6M10.4 5.2v5.6M13 7v2' }
]

/** Always outlined — filling the path turned the Index glyph into a solid square. */
function SectionIcon({ path, active }: { path: string; active: boolean }): JSX.Element {
  return (
    <svg className="mp-ico" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d={path}
        fill="none"
        stroke="currentColor"
        strokeWidth={active ? 1.6 : 1.3}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  )
}

export function MediaPanel(): JSX.Element {
  const [section, setSection] = useState<MediaSection>('media')

  return (
    <aside className="media-panel">
      <nav className="mp-tabs">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            className={`mp-tab ${section === s.id ? 'on' : ''}`}
            onClick={() => setSection(s.id)}
            title={t(s.title)}
          >
            <SectionIcon path={s.path} active={section === s.id} />
            <span>{t(s.title)}</span>
          </button>
        ))}
      </nav>

      {section === 'media' && <MediaBrowser />}
      {section === 'index' && (
        <IndexBrowser onOpenCaptions={() => setSection('captions')} />
      )}
      {section === 'captions' && <CaptionsTab onGenerated={() => setSection('index')} />}
      {section === 'audio' && <AudioTab />}
    </aside>
  )
}
