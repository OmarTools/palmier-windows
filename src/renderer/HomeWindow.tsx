/**
 * `HomeView.swift` + `MyProjectsSection.swift` + `ProjectCard.swift` — the content of the
 * window Palmier opens to. Main owns the window itself (`ensureHomeWindow`), and `main.tsx`
 * mounts this instead of the editor when the URL carries `?win=home`, so the document store
 * and the MCP listeners never start in a second document (the same rule Help follows).
 * Everything this window does leaves over `home:*` IPC and lands in main's `EditorStore`;
 * opening a project binds the session and hands the editor window the document, which then
 * comes forward while this one steps back.
 *
 * Deviations from the Swift, all of them honest absences rather than rows that quietly do
 * nothing — the same rule the Help window applies to keys this build does not bind:
 * - `SampleProjectsStrip` is not ported: `SampleProjectService` downloads its samples from
 *   the Palmier service (`/v1/samples`), which no offline port can serve, so the content
 *   column is the header plus `MyProjectsSection`.
 * - **Sign in with Google** ships disabled with the reason in its tooltip (there is no auth
 *   backend in this build), and `IdentityStrip` never appears for the same reason.
 * - **Update card** ships disabled (there is no `Updater`/Sparkle to ask).
 * - `OnboardingOverlay` and the changelog `UpdateOverlay` are not ported: both are driven by
 *   a remote onboarding/changelog store.
 * - Cards carry the package's `thumbnail.jpg` exactly like `ProjectCard.loadThumbnail`
 *   (a `palmier://` image over the film placeholder, the missing-file overlay unchanged).
 *   This port writes the file one step earlier than the original — as soon as the frame
 *   is generated instead of on a later save — and backfills packages that predate it the
 *   first time the grid lists them; `onHomeThumbs` re-lists the grid when bytes land.
 * - **Settings** lives inside the editor here (the original's separate Settings window is
 *   not ported), so the row brings the editor forward first — see main's `home:settings`.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HomeProjectEntry, ProjectActionResult } from '@shared/api'
import { t } from './i18n'
import logoUrl from './assets/logo.png'

// ---------------------------------------------------------------------------
// icons (15px stroke, the Help window's `SidebarIcon` scale)
// ---------------------------------------------------------------------------

const svg = (paths: JSX.Element): JSX.Element => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
    {paths}
  </svg>
)

const IconPerson = (): JSX.Element => svg(<><circle cx="8" cy="5.6" r="2.6" /><path d="M3 13.2c.9-2.1 2.7-3.2 5-3.2s4.1 1.1 5 3.2" strokeLinecap="round" /></>)
const IconPlus = (): JSX.Element => svg(<path d="M8 3.5v9M3.5 8h9" strokeLinecap="round" />)
const IconFolder = (): JSX.Element => svg(<path d="M2.5 4.6c0-.6.5-1.1 1.1-1.1h2.6l1.3 1.5h4.9c.6 0 1.1.5 1.1 1.1v5.3c0 .6-.5 1.1-1.1 1.1H3.6c-.6 0-1.1-.5-1.1-1.1z" />)
const IconGear = (): JSX.Element => svg(<><circle cx="8" cy="8" r="3.3" /><path d="M8 2.2v1.9M8 11.9v1.9M13.8 8h-1.9M4.1 8H2.2M12.1 3.9l-1.3 1.3M5.2 10.8l-1.3 1.3M12.1 12.1l-1.3-1.3M5.2 5.2L3.9 3.9" strokeLinecap="round" /></>)
const IconSearch = (): JSX.Element => svg(<><circle cx="7.2" cy="7.2" r="3.7" /><path d="M10 10l3 3" strokeLinecap="round" /></>)
const IconFilm = (): JSX.Element => svg(<><rect x="2.3" y="3.6" width="11.4" height="8.8" rx="1.5" /><path d="M2.3 6.3h11.4M2.3 9.7h11.4" /><path d="M4.6 3.6v2.7M8 3.6v2.7M11.4 3.6v2.7M4.6 9.7v2.7M8 9.7v2.7M11.4 9.7v2.7" /></>)
const IconTrash = (): JSX.Element => svg(<path d="M3.6 4.9h8.8M6.4 4.9V3.7c0-.4.3-.7.7-.7h1.8c.4 0 .7.3.7.7v1.2M4.9 4.9l.6 7.2c0 .5.4.8.9.8h3.2c.5 0 .9-.3.9-.8l.6-7.2" strokeLinecap="round" />)
const IconQuestionFolder = (): JSX.Element => svg(<><path d="M2.5 4.6c0-.6.5-1.1 1.1-1.1h2.6l1.3 1.5h4.9c.6 0 1.1.5 1.1 1.1v5.3c0 .6-.5 1.1-1.1 1.1H3.6c-.6 0-1.1-.5-1.1-1.1z" /><path d="M7.3 7.1c0-.6.5-1 1.1-1 .6 0 1.1.4 1.1 1 0 .5-.4.8-.8 1-.3.2-.4.4-.4.7M8.4 10.3h.01" strokeLinecap="round" /></>)
const IconCheck = (): JSX.Element => svg(<path d="M3.6 8.4l2.8 2.7 6-6.2" strokeLinecap="round" strokeLinejoin="round" />)
const IconX = (): JSX.Element => svg(<path d="M4.6 4.6l6.8 6.8M11.4 4.6l-6.8 6.8" strokeLinecap="round" />)
const IconWarning = (): JSX.Element => svg(<><path d="M8 3.2l5.4 9.3H2.6z" strokeLinejoin="round" /><path d="M8 6.6v2.6M8 11h.01" strokeLinecap="round" /></>)

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * `ProjectCard.relativeString` — `RelativeDateTimeFormatter(unitsStyle: .full)` is
 * "3 days ago" / "yesterday"; `Intl.RelativeTimeFormat(numeric: 'auto')` is its equal.
 * The card dates a project by its *created* date, exactly as the original does.
 */
function relativeString(iso: string): string {
  const then = Date.parse(iso)
  if (!Number.isFinite(then)) return ''
  const diff = then - Date.now()
  const abs = Math.abs(diff)
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 365 * 24 * 3600_000],
    ['month', 30 * 24 * 3600_000],
    ['week', 7 * 24 * 3600_000],
    ['day', 24 * 3600_000],
    ['hour', 3600_000],
    ['minute', 60_000]
  ]
  const fmt = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  for (const [unit, ms] of units) if (abs >= ms) return fmt.format(Math.round(diff / ms), unit)
  return fmt.format(0, 'minute') // under a minute: "now"
}

/** One alert (the original's `.alert`): a title, a message, and the buttons it names. */
interface HomeAlert {
  title: string
  message: string
  confirm?: { label: string; onConfirm: () => void }
}

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

export function HomeWindow(): JSX.Element {
  const [entries, setEntries] = useState<HomeProjectEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [alertBox, setAlertBox] = useState<HomeAlert | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; entry: HomeProjectEntry } | null>(null)
  const [busy, setBusy] = useState(false)
  // Resolved `palmier://` URLs per package path for `thumbnail.jpg` — undefined = not
  // asked yet, null = no image (the card keeps its film placeholder).
  const [thumbUrls, setThumbUrls] = useState<Record<string, string | null>>({})
  const searchRef = useRef<HTMLInputElement | null>(null)

  const refresh = useCallback(async () => {
    try {
      setEntries(await window.palmier.homeList())
    } catch (e) {
      setAlertBox({ title: t('Projects'), message: e instanceof Error ? e.message : String(e) })
    } finally {
      setLoaded(true)
    }
  }, [])

  // Main raises an already-open Home window instead of rebuilding it (`showHome`), and by
  // then the grid may describe a project that has since been opened, renamed or deleted.
  useEffect(() => {
    void refresh()
    return window.palmier.onHomeShow(refresh)
  }, [refresh])

  // A thumbnail backfill or save-hook generation landing on disk re-lists the grid; the
  // new entries carry `hasThumbnail`, so the URLs get resolved once per package.
  useEffect(() => window.palmier.onHomeThumbs(refresh), [refresh])

  useEffect(() => {
    let cancelled = false
    const missing = entries.filter((e) => e.hasThumbnail && thumbUrls[e.path] === undefined)
    if (missing.length === 0) return
    void Promise.all(
      missing.map(
        async (e) =>
          [e.path, await window.palmier.mediaUrl(`${e.path}/thumbnail.jpg`)] as const
      )
    )
      .then((pairs) => {
        if (cancelled) return
        setThumbUrls((cur) => {
          const next = { ...cur }
          for (const [p, url] of pairs) next[p] = url
          return next
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [entries, thumbUrls])

  // The context menu is its own overlay: a click anywhere else (or Escape) dismisses it,
  // while a press *inside* it is left to the item's own click.
  useEffect(() => {
    if (!menu) return
    const close = (e: PointerEvent): void => {
      const el = e.target instanceof Element ? e.target : null
      if (el?.closest('.home-menu')) return
      setMenu(null)
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setMenu(null)
      }
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', key)
    }
  }, [menu])

  // A deletion the user confirmed is the only call that can fail per project; the original
  // joins the failures into one sentence, this keeps the names in it either way.
  const runDelete = useCallback(
    async (list: HomeProjectEntry[]): Promise<void> => {
      setAlertBox(null)
      let result: { deleted: string[]; failed: { name: string; error: string }[] }
      try {
        result = await window.palmier.homeDelete(list.map((e) => e.path))
      } catch (e) {
        setAlertBox({ title: t('Projects Couldn\u2019t Be Deleted'), message: e instanceof Error ? e.message : String(e) })
        return
      }
      setEntries(await window.palmier.homeList())
      setSelected([])
      if (result.failed.length === 0) {
        setSelecting(false)
        return
      }
      setAlertBox({
        title: t('Projects Couldn\u2019t Be Deleted'),
        message: `Couldn\u2019t move ${result.failed.map((f) => f.name).join(', ')} to the Recycle Bin.`
      })
    },
    []
  )

  /** `MyProjectsSection.requestDeletion` — an open project is refused *before* the prompt. */
  const requestDelete = useCallback(
    (list: HomeProjectEntry[]): void => {
      const open = list.filter((e) => e.isOpen)
      if (open.length > 0) {
        setAlertBox({
          title: t('Projects'),
          message: `Close ${open.map((e) => e.name).join(', ')} before deleting.`
        })
        return
      }
      if (list.length === 0) return
      setAlertBox({
        title: list.length === 1 ? t('Delete Project?') : t('Delete Selected Projects?'),
        message:
          list.length === 1
            ? t('The project will be moved to the Recycle Bin.')
            : t('The selected projects will be moved to the Recycle Bin.'),
        confirm: { label: t('Delete'), onConfirm: () => void runDelete(list) }
      })
    },
    [runDelete]
  )

  const openProject = useCallback(
    async (entry: HomeProjectEntry): Promise<void> => {
      if (!entry.accessible) {
        setAlertBox({ title: t('Open Project'), message: t('This project\u2019s file is missing.') })
        return
      }
      if (busy) return
      setBusy(true)
      try {
        const res: ProjectActionResult = await window.palmier.homeOpen(entry.path)
        // On success main hides this window, so a failure is the only thing left to show.
        if (!res.ok) setAlertBox({ title: t('Open Project'), message: res.error ?? t('The project could not be opened.') })
      } catch (e) {
        setAlertBox({ title: t('Open Project'), message: e instanceof Error ? e.message : String(e) })
      } finally {
        setBusy(false)
      }
    },
    [busy]
  )

  const createProject = useCallback(async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const res = await window.palmier.homeNew()
      if (res && !res.ok) setAlertBox({ title: t('New Project'), message: res.error ?? t('The project could not be created.') })
    } finally {
      setBusy(false)
    }
  }, [busy])

  const openFromPanel = useCallback(async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const res = await window.palmier.homeOpenDialog()
      if (res && !res.ok) setAlertBox({ title: t('Open Project'), message: res.error ?? t('The project could not be opened.') })
    } finally {
      setBusy(false)
    }
  }, [busy])

  const collapseSearch = useCallback((): void => {
    setQuery('')
    setSearchOpen(false)
  }, [])

  const toggleSelection = useCallback((id: string): void => {
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
  }, [])

  const endSelection = useCallback((): void => {
    setSelecting(false)
    setSelected([])
  }, [])

  const trimmed = query.trim().toLowerCase()
  const filtered = trimmed
    ? entries.filter((e) => e.name.toLowerCase().includes(trimmed)) // `localizedStandardContains`
    : entries
  const selectedEntries = entries.filter((e) => selected.includes(e.id))

  return (
    <div className="home">
      <nav className="home-sidebar" aria-label={t('Home')}>
        <div className="home-side-group">
          {/* The auth backend is not reachable from this build (see the file header): the row
              stays, and saying so on click is the honest version of the original's action. */}
          <button
            className="home-row home-row-off"
            type="button"
            aria-disabled="true"
            data-label="Sign in with Google"
            title={t('Sign-in isn’t available in this build: there is no Palmier account backend to reach.')}
            onClick={() =>
              setAlertBox({
                title: t('Sign in with Google'),
                message: t('Sign-in isn’t available in this build: there is no Palmier account backend to reach.')
              })
            }
          >
            <IconPerson />
            {t('Sign in with Google')}
          </button>
          <button className="home-row" type="button" data-label="New Project" onClick={() => void createProject()}>
            <IconPlus />
            {t('New Project')}
          </button>
          <button className="home-row" type="button" data-label="Open Project" onClick={() => void openFromPanel()}>
            <IconFolder />
            {t('Open Project')}
          </button>
        </div>

        <div className="home-spacer" />

        {/* No `Updater` in this port, so the card is a statement of that, not a promise. */}
        <button
          className="home-update home-row-off"
          type="button"
          aria-disabled="true"
          data-label="Update"
          title={t('Updates aren’t available in this build: the original checks through the Sparkle updater.')}
          onClick={() =>
            setAlertBox({
              title: 'Palmier Pro for Windows',
              message: t('This build doesn’t check for updates: there is no updater backend to reach.')
            })
          }
        >
          <span className="home-update-title">Palmier Pro for Windows</span>
          <span className="home-update-sub">{t('This build doesn’t check for updates.')}</span>
        </button>
        <button
          className="home-row"
          type="button"
          data-label="Settings"
          title={t('Opens the editor’s Settings (this port keeps them there).')}
          onClick={() => void window.palmier.homeSettings()}
        >
          <IconGear />
          {t('Settings')}
        </button>
      </nav>

      <main className="home-content">
        <header className="home-header">
          <img className="home-logo" src={logoUrl} alt="" draggable={false} />
          <h1 className="home-title">{t('Welcome to Palmier Pro')}</h1>
        </header>

        <section className="home-projects" aria-label={t('My Projects')}>
          <div className="home-toolbar">
            <span className="home-section-title">{t('My Projects')}</span>
            <div className="home-toolbar-right">
              {searchOpen ? (
                <div className="home-search">
                  <IconSearch />
                  <input
                    ref={searchRef}
                    className="home-search-input"
                    value={query}
                    placeholder={t('Search projects')}
                    aria-label={t('Search projects')}
                    autoFocus
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        collapseSearch()
                        ;(e.target as HTMLInputElement).blur()
                      }
                    }}
                    onBlur={() => {
                      if (!query) setSearchOpen(false)
                    }}
                  />
                  {query && (
                    <button
                      className="home-search-clear"
                      type="button"
                      title={t('Clear search')}
                      aria-label={t('Clear search')}
                      onMouseDown={(e) => e.preventDefault() /* keep the field's focus */}
                      onClick={collapseSearch}
                    >
                      <IconX />
                    </button>
                  )}
                </div>
              ) : (
                <button
                  className="home-search-btn"
                  type="button"
                  title={t('Search projects')}
                  aria-label={t('Search projects')}
                  onClick={() => setSearchOpen(true)}
                >
                  <IconSearch />
                </button>
              )}

              {selecting ? (
                <>
                  <button
                    className="home-capsule home-capsule-danger"
                    type="button"
                    data-action="delete"
                    disabled={selectedEntries.length === 0}
                    onClick={() => requestDelete(selectedEntries)}
                  >
                    Delete {selectedEntries.length}
                  </button>
                  <button className="home-capsule" type="button" data-action="done" onClick={endSelection}>
                    {t('Done')}
                  </button>
                </>
              ) : (
                entries.length > 0 && (
                  <button
                    className="home-capsule"
                    type="button"
                    data-action="select"
                    onClick={() => setSelecting(true)}
                  >
                    {t('Select')}
                  </button>
                )
              )}
            </div>
          </div>

          <div className="home-grid">
            {entries.length === 0 && loaded ? (
              // The registry is empty: the grid's first card *is* New Project.
              <button className="home-card home-newcard" type="button" onClick={() => void createProject()}>
                <span className="home-thumb">
                  <IconPlus />
                </span>
                <span className="home-card-grad" />
                <span className="home-card-meta">
                  <span className="home-card-name">{t('Untitled')}</span>
                </span>
              </button>
            ) : filtered.length === 0 ? (
              <div className="home-empty">{entries.length === 0 ? '' : t('No projects found')}</div>
            ) : (
              filtered.map((entry) => {
                const isSelected = selected.includes(entry.id)
                const onTap = (): void => {
                  if (selecting) toggleSelection(entry.id)
                  else void openProject(entry)
                }
                return (
                  <div
                    key={entry.id}
                    className={`home-card${entry.accessible ? '' : ' missing'}${isSelected ? ' selected' : ''}`}
                    role="button"
                    tabIndex={0}
                    data-card=""
                    data-name={entry.name}
                    data-path={entry.path}
                    data-accessible={entry.accessible ? '1' : '0'}
                    data-open={entry.isOpen ? '1' : '0'}
                    onClick={onTap}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onTap()
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      // Kept inside the window — a menu anchored at the cursor would
                      // otherwise open past the edge and clip its last item.
                      const x = Math.max(4, Math.min(e.clientX, window.innerWidth - 210))
                      const y = Math.max(4, Math.min(e.clientY, window.innerHeight - 150))
                      setMenu({ x, y, entry })
                    }}
                  >
                    <span className="home-thumb">
                      {/* `ProjectCard.loadThumbnail`: the package image sits behind the
                          gradient, with the film icon as the placeholder it falls back to
                          (no file, or one that fails to decode). */}
                      {thumbUrls[entry.path] ? (
                        <img
                          className="home-thumb-img"
                          src={thumbUrls[entry.path] as string}
                          alt=""
                          draggable={false}
                          onError={() =>
                            setThumbUrls((cur) => ({ ...cur, [entry.path]: null }))
                          }
                        />
                      ) : (
                        <IconFilm />
                      )}
                      {!entry.accessible && (
                        <span className="home-missing">
                          <IconQuestionFolder />
                          {t('File missing')}
                        </span>
                      )}
                    </span>
                    <span className="home-card-grad" />
                    <span className="home-card-meta">
                      <span className="home-card-name">{entry.name}</span>
                      <span className="home-card-date">{relativeString(entry.createdDate)}</span>
                    </span>
                    {selecting ? (
                      <span className={`home-check${isSelected ? ' on' : ''}`} aria-hidden="true">
                        {isSelected && <IconCheck />}
                      </span>
                    ) : (
                      <button
                        className="home-card-trash"
                        type="button"
                        title={t('Delete Project')}
                        aria-label={`Delete ${entry.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          requestDelete([entry])
                        }}
                      >
                        <IconTrash />
                      </button>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </section>
      </main>

      {menu && (
        <div
          className="ctx-menu home-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {menu.entry.accessible && (
            <>
              <button
                className="ctx-item"
                type="button"
                role="menuitem"
                onClick={() => {
                  const entry = menu.entry
                  setMenu(null)
                  void openProject(entry)
                }}
              >
                {t('Open')}
              </button>
              <button
                className="ctx-item"
                type="button"
                role="menuitem"
                onClick={() => {
                  const entry = menu.entry
                  setMenu(null)
                  void window.palmier.homeReveal(entry.path)
                }}
              >
                {t('Reveal in Explorer')}
              </button>
              <div className="ctx-sep" />
            </>
          )}
          <button
            className="ctx-item"
            type="button"
            role="menuitem"
            onClick={() => {
              const entry = menu.entry
              setMenu(null)
              void window.palmier.homeRemove(entry.path).then(setEntries)
            }}
          >
            {t('Remove from Recents')}
          </button>
          <button
            className="ctx-item danger"
            type="button"
            role="menuitem"
            onClick={() => {
              const entry = menu.entry
              setMenu(null)
              requestDelete([entry])
            }}
          >
            {t('Delete Project')}
          </button>
        </div>
      )}

      {alertBox && (
        <div className="home-scrim" role="presentation" onClick={() => !alertBox.confirm && setAlertBox(null)}>
          <div className="home-modal" role="alertdialog" aria-modal="true" aria-label={alertBox.title}>
            <div className="home-modal-head">
              <span className="home-modal-icon">
                <IconWarning />
              </span>
              <span className="home-modal-title">{alertBox.title}</span>
            </div>
            <p className="home-modal-msg">{alertBox.message}</p>
            <div className="home-modal-actions">
              <button
                className="home-capsule"
                type="button"
                data-action="cancel"
                onClick={() => setAlertBox(null)}
              >
                {alertBox.confirm ? t('Cancel') : t('OK')}
              </button>
              {alertBox.confirm && (
                <button
                  className="home-capsule home-capsule-danger"
                  type="button"
                  data-action="confirm"
                  onClick={alertBox.confirm.onConfirm}
                >
                  {alertBox.confirm.label}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
