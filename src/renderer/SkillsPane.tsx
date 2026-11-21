/**
 * Settings ▸ Skills — the port of `Settings/Skill/SkillsPane.swift`,
 * `SkillRows.swift`, `SkillDetailSheet.swift`, `SkillDeleteConfirmation.swift`,
 * and `SkillExternalAgentMenu.swift`, driven by the real `SkillStore` /
 * `SkillCatalog` backends over the `skills:*` IPC.
 *
 * Layout mirrors the original: the intro line + community-repo link, the two
 * collection segments with live counts, search, the "+" draft button and the ⋯
 * menu (Open Skills Folder / Refresh Community Skills); below, the installed or
 * the community list with its four empty states; the detail sheet overlays the
 * dialog in view/edit modes with inline rename, Add to External Agent and the
 * delete confirmation. One deliberate platform change: the preview renders the
 * instructions as plain pre-wrapped text — this build ships no Markdown renderer.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from './store'
import { t, tf, uiLang } from './i18n'
import type {
  SkillsStateView, SkillRowView, SkillCommunityRowView, SkillStatus, SkillExternalAgentId
} from '@shared/skills'

type Collection = 'installed' | 'community'
type SheetMode = { kind: 'draft' } | { kind: 'existing'; id: string }

// -- small helpers -----------------------------------------------------------

/** Frontmatter `name:` of a draft document (the sheet's live title). */
function draftNameOf(raw: string): string {
  const lines = raw.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return ''
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') break
    const colon = lines[i].indexOf(':')
    if (colon >= 0 && lines[i].slice(0, colon).trim() === 'name') {
      const value = lines[i].slice(colon + 1).trim()
      return value.startsWith('"') && value.endsWith('"') && value.length >= 2 ? value.slice(1, -1) : value
    }
  }
  return ''
}

/** The body of a draft document (everything after the closing `---`). */
function draftBodyOf(raw: string): string {
  const lines = raw.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return raw.trim()
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      return lines.slice(i + 1).join('\n').trim()
    }
  }
  return ''
}

/** `SkillFrontmatter.replacingFields` — the name-line half the sheet needs. */
function replaceDraftName(raw: string, name: string): string {
  const lines = raw.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return raw
  let close = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      close = i
      break
    }
  }
  if (close < 0) return raw
  const index = lines.findIndex((line, idx) => {
    if (idx < 1 || idx >= close) return false
    const colon = line.indexOf(':')
    return colon >= 0 && line.slice(0, colon).trim() === 'name'
  })
  if (index >= 0) {
    lines[index] = `name: ${name}`
    return lines.join('\n')
  }
  lines.splice(close, 0, `name: ${name}`)
  return lines.join('\n')
}

function statusLabel(status: SkillStatus): string {
  switch (status) {
    case 'upToDate': return t('Community')
    case 'update': return t('Update available')
    case 'modified': return t('Modified')
    case 'available': return t('Available')
    default: return t('Local')
  }
}

function statusColor(status: SkillStatus): string {
  switch (status) {
    case 'update': return 'var(--accent)'
    case 'modified': return 'var(--tc)'
    default: return 'var(--fg-faint)'
  }
}

// -- inline icons (the original's SF Symbols) --------------------------------

const BookIcon = (): JSX.Element => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M1 2.75A.75.75 0 0 1 1.75 2h4.25a2.25 2.25 0 0 1 2.25 2.25v8.5A1.75 1.75 0 0 1 6.5 14.5H1.75a.75.75 0 0 1 0-1.5h4.75a.25.25 0 0 0 .25-.25V4.5a.75.75 0 0 0-.75-.75H1.75Zm10.25.75H9.5a.75.75 0 0 0 0 1.5h3.25a.75.75 0 0 1 .75.75v6.5a1.75 1.75 0 0 1-1.75 1.5H8.75a.75.75 0 0 1 0-1.5h2.75a.25.25 0 0 0 .25-.25V4.5a.75.75 0 0 0-.75-.75Z" />
  </svg>
)

const SearchIcon = (): JSX.Element => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M10.68 11.74a6 6 0 1 1 1.06-1.06l3.04 3.03-1.06 1.07-3.04-3.04ZM11.5 7a4.5 4.5 0 1 0-9 0 4.5 4.5 0 0 0 9 0Z" />
  </svg>
)

const PlusIcon = (): JSX.Element => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M8 2a.75.75 0 0 1 .75.75v4.5h4.5a.75.75 0 0 1 0 1.5h-4.5v4.5a.75.75 0 0 1-1.5 0v-4.5h-4.5a.75.75 0 0 1 0-1.5h4.5v-4.5A.75.75 0 0 1 8 2Z" />
  </svg>
)

const DotsIcon = (): JSX.Element => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M8 2.75a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5ZM8 6.75a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5ZM9.25 10.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z" />
  </svg>
)

const TrashIcon = (): JSX.Element => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M11 1.75V3h2.25a.75.75 0 0 1 0 1.5H2.75a.75.75 0 0 1 0-1.5H5V1.75C5 .784 5.784 0 6.75 0h2.5C10.216 0 11 .784 11 1.75ZM4.496 6.675l.66 6.6a.25.25 0 0 0 .249.225h5.19a.25.25 0 0 0 .249-.225l.66-6.6a.75.75 0 0 1 1.492.149l-.66 6.6A1.748 1.748 0 0 1 10.595 15h-5.19a1.75 1.75 0 0 1-1.741-1.575l-.66-6.6a.75.75 0 1 1 1.492-.15ZM6.5 1.75V3h3V1.75a.25.25 0 0 0-.25-.25h-2.5a.25.25 0 0 0-.25.25Z" />
  </svg>
)

const WarnIcon = (): JSX.Element => (
  <svg width="26" height="26" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0 1 14.082 15H1.918a1.75 1.75 0 0 1-1.543-2.575ZM8 5a.75.75 0 0 0-.75.75v2.5a.75.75 0 0 0 1.5 0v-2.5A.75.75 0 0 0 8 5Zm1 6a1 1 0 1 0-2 0 1 1 0 0 0 2 0Z" />
  </svg>
)

const Spinner = ({ label }: { label?: string }): JSX.Element => (
  <span className="skill-spin" role="status" aria-label={label ?? ''} />
)

// -- delete confirmation (`SkillDeleteConfirmation.swift`) -------------------

interface DeleteTarget {
  id: string
  name: string
  displayPath: string
}

function SkillDeleteDialog(props: {
  target: DeleteTarget
  onCancel: () => void
  onConfirm: () => void
}): JSX.Element {
  const { target, onCancel, onConfirm } = props
  return (
    <div className="modal-backdrop skill-del-layer" onClick={(e) => { if (e.target === e.currentTarget) onCancel() }}>
      <div className="skill-del" role="alertdialog" aria-label={tf('Delete “%@”?', target.name)}>
        <div className="skill-del-title">{tf('Delete “%@”?', target.name)}</div>
        <div className="skill-del-msg">{tf('This permanently removes %@.', target.displayPath)}</div>
        <div className="skill-del-actions">
          <button className="btn" onClick={onCancel}>{t('Keep Skill')}</button>
          <button className="btn danger" onClick={onConfirm}>{tf('Delete “%@”', target.name)}</button>
        </div>
      </div>
    </div>
  )
}

// -- detail sheet (`SkillDetailSheet.swift`) ---------------------------------

function SkillDetailSheet(props: {
  mode: SheetMode
  state: SkillsStateView
  onClose: () => void
  onDeleted: (id: string) => void
  onChanged: () => void
}): JSX.Element {
  const { mode, state, onClose, onDeleted, onChanged } = props
  const notify = useStore((s) => s.notify)

  const [skillId, setSkillId] = useState<string | null>(mode.kind === 'draft' ? null : mode.id)
  // `private var isDraft: Bool { skillID == nil }` — dynamic: the draft becomes an
  // existing sheet the moment createSkill returns its id, and stays in edit mode.
  const isDraft = skillId === null
  const [raw, setRaw] = useState(isDraft ? state.template : '')
  const [original, setOriginal] = useState(isDraft ? state.template : '')
  const [editing, setEditing] = useState(isDraft)
  // The draft's document is ready at mount (it IS the template); an existing
  // skill starts unloaded until the one-time skillsRead below lands.
  const [loaded, setLoaded] = useState(mode.kind === 'draft')
  const [editingTitle, setEditingTitle] = useState(isDraft)
  const [draftTitle, setDraftTitle] = useState(isDraft ? draftNameOf(state.template) : '')
  const [saving, setSaving] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [copyToast, setCopyToast] = useState<{ agent: string; path: string } | null>(null)
  const [showSaveError, setShowSaveError] = useState(false)
  const [failedExit, setFailedExit] = useState<'close' | 'preview' | null>(null)
  const [pendingDelete, setPendingDelete] = useState<DeleteTarget | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [agentMenuOpen, setAgentMenuOpen] = useState(false)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const bootIdRef = useRef(mode.kind === 'existing' ? mode.id : null)

  const skill = skillId ? state.installed.find((s) => s.id === skillId) ?? null : null
  const status: SkillStatus | null = skill?.status ?? null
  const dirty = editing && raw !== original
  const displayName = editing || isDraft
    ? (draftNameOf(raw) || t('New skill'))
    : (skill?.name ?? (draftNameOf(raw) || t('New skill')))

  // Load an existing document once on mount (the draft already has its template).
  useEffect(() => {
    const id = bootIdRef.current
    if (!id) return
    let alive = true
    void window.palmier.skillsRead(id).then((text) => {
      if (!alive) return
      setRaw(text)
      setOriginal(text)
      setLoaded(true)
      setDraftTitle('')
    })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (isDraft) titleInputRef.current?.focus()
  }, [isDraft])

  // Auto-dismiss the copy toast (the original's skillToastDuration beat).
  useEffect(() => {
    if (!copyToast) return
    const timer = setTimeout(() => setCopyToast(null), 3600)
    return () => clearTimeout(timer)
  }, [copyToast])

  const commitTitle = (): void => {
    if (!editingTitle) return
    const name = draftTitle.trim()
    setEditingTitle(false)
    if (!name) return
    if (isDraft || editing) {
      setRaw((prev) => replaceDraftName(prev, name))
      return
    }
    if (!skillId || !skill || name === skill.name) return
    void window.palmier.skillsRename(skillId, name).then(() => onChanged())
  }

  /** `saveDraft()` — commitTitle first (the title field wins over the doc's name
   * line, exactly like the original), create, then STAY in edit mode as an
   * existing sheet (`originalDraft = draft`; the user clicks Preview to read). */
  const saveDraft = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    let doc = raw
    if (editingTitle) {
      const name = draftTitle.trim()
      setEditingTitle(false)
      if (name) {
        doc = replaceDraftName(doc, name)
        setRaw(doc)
      }
    }
    const result = await window.palmier.skillsCreate(doc)
    if (result.ok && result.id) {
      setSkillId(result.id)
      setOriginal(doc)
      onChanged()
    } else {
      setShowSaveError(true)
    }
    setSaving(false)
  }

  const beginEditing = async (): Promise<void> => {
    if (!skillId) return
    commitTitle()
    const text = await window.palmier.skillsRead(skillId)
    setRaw(text)
    setOriginal(text)
    setEditing(true)
  }

  /** `commitDraftIfDirty(onFailure:)` — save the raw document or raise the alert. */
  const commitDraftIfDirty = async (onFailure: 'close' | 'preview' | null): Promise<boolean> => {
    if (raw === original) return true
    if (!skillId) {
      setFailedExit(onFailure)
      setShowSaveError(true)
      return false
    }
    const result = await window.palmier.skillsSave(skillId, raw)
    if (!result.ok) {
      setFailedExit(onFailure)
      setShowSaveError(true)
      return false
    }
    setFailedExit(null)
    setOriginal(raw)
    onChanged()
    return true
  }

  const finish = async (action: 'close' | 'preview'): Promise<void> => {
    if (!skillId) {
      onClose()
      return
    }
    commitTitle()
    if (!(await commitDraftIfDirty(action))) return
    if (action === 'close') onClose()
    else setEditing(false)
  }

  const toggleEditing = async (): Promise<void> => {
    if (editing) {
      await finish('preview')
      return
    }
    await beginEditing()
  }

  const close = (): void => {
    if (saving) return
    if (isDraft) {
      onClose()
      return
    }
    void finish('close')
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (editingTitle) setEditingTitle(false)
      else close()
    }
  }

  const runUpdate = (): void => {
    if (!skillId || updating) return
    const id = skillId
    setUpdating(true)
    void window.palmier.skillsInstall(id).then(() => {
      setUpdating(false)
      onChanged()
      // The preview reads `raw`; refresh it so an updated body shows immediately.
      void window.palmier.skillsRead(id).then((text) => {
        setRaw(text)
        setOriginal(text)
      })
    })
  }

  const copyTo = (agent: SkillExternalAgentId, label: string): void => {
    if (!skillId) return
    void window.palmier.skillsCopyToAgent(skillId, agent).then((result) => {
      setAgentMenuOpen(false)
      if (result.ok && result.path) setCopyToast({ agent: label, path: result.path })
      else notify(t('Add to External Agent') + ': ' + (result.error ?? ''), true)
    })
  }

  /** Existing-sheet Save Changes (the title commit runs first, like the original). */
  const saveExistingDraft = async (): Promise<void> => {
    commitTitle()
    await commitDraftIfDirty(null)
  }

  const confirmDelete = (): void => {
    if (!pendingDelete || !skillId) return
    void window.palmier.skillsDelete(skillId).then((result) => {
      setPendingDelete(null)
      if (result.ok) {
        onChanged()
        onDeleted(skillId)
      } else {
        notify(result.error ?? '', true)
      }
    })
  }

  // The original shows the state chip for any existing skill (`if skill != nil`),
  // editing or not; only Update/Save/Preview react to the editing flag.
  const statusChip = skill
    ? (
      <span className="skill-chip" style={{ color: statusColor(skill.status) }}>
        {statusLabel(skill.status)}
      </span>
    )
    : null

  return (
    <div className="skill-sheet-layer" onClick={(e) => { if (e.target === e.currentTarget) close() }}>
      <div className="skill-sheet" role="dialog" aria-label={displayName} onKeyDown={onKeyDown}>
        {copyToast && (
          <div className="skill-copy-toast">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="var(--accent)" aria-hidden>
              <path d="M8 16A8 8 0 1 1 8 0a8 8 0 0 1 0 16Zm3.78-9.72a.751.751 0 0 0-.018-1.042.751.751 0 0 0-1.042-.018L6.75 9.19 5.28 7.72a.751.751 0 0 0-1.042.018.751.751 0 0 0-.018 1.042l2 2a.75.75 0 0 0 1.06 0Z" />
            </svg>
            <div className="skill-copy-text">
              <b>{tf('Added to %@', copyToast.agent)}</b>
              <span title={copyToast.path}>{copyToast.path}</span>
            </div>
            <button
              className="skill-copy-open"
              onClick={() => { void window.palmier.openExternal(copyToast.path); setCopyToast(null) }}
            >
              {t('Open')}
            </button>
          </div>
        )}

        <div className="skill-sheet-head">
          <div className="skill-title-row">
            {editingTitle ? (
              <input
                ref={titleInputRef}
                className="skill-title-input"
                value={draftTitle}
                aria-label={t('Skill name')}
                onChange={(e) => setDraftTitle(e.target.value)}
                onBlur={commitTitle}
                onKeyDown={(e) => { if (e.key === 'Enter') commitTitle() }}
              />
            ) : (
              <button
                className="skill-title"
                title={t('Rename Skill')}
                onClick={() => { setDraftTitle(displayName); setEditingTitle(true) }}
              >
                {displayName}
              </button>
            )}
            <div style={{ flex: 1 }} />
            <button className="icon skill-close" title={t('Close')} aria-label={t('Close')} onClick={close}>✕</button>
          </div>

          <div className="skill-sub-row">
            {statusChip}
            <div style={{ flex: 1 }} />

            {skill && status === 'update' && !editing && (
              updating
                ? <Spinner label={tf('Updating %@', skill.name)} />
                : <button className="btn skill-capsule" onClick={runUpdate}>{t('Update')}</button>
            )}

            {skill && (
              <div className="skill-menu-wrap">
                <button
                  className="btn skill-capsule"
                  disabled={editing}
                  onClick={() => setAgentMenuOpen((v) => !v)}
                >
                  {t('Add to External Agent')}
                  <span className="skill-caret">▾</span>
                </button>
                {agentMenuOpen && !editing && (
                  <div className="ctx-menu skill-menu">
                    {([['claude', 'Claude'], ['codex', 'Codex'], ['cursor', 'Cursor']] as const).map(([id, label]) => (
                      <button key={id} className="ctx-item" onClick={() => copyTo(id, label)}>
                        <span>{tf('Add to %@', label)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {skill && !isDraft && dirty && (
              <button className="btn primary skill-capsule" onClick={() => void saveExistingDraft()}>
                {t('Save Changes')}
              </button>
            )}

            {!isDraft && skill && (
              <button className="btn skill-capsule" onClick={() => void toggleEditing()}>
                {editing ? t('Preview') : t('Edit')}
              </button>
            )}

            {skill && (
              <div className="skill-menu-wrap">
                <button
                  className="icon skill-dots"
                  title={t('More skill actions')}
                  aria-label={t('More skill actions')}
                  onClick={() => setMenuOpen((v) => !v)}
                >
                  <DotsIcon />
                </button>
                {menuOpen && (
                  <div className="ctx-menu skill-menu">
                    <button className="ctx-item" onClick={() => { setMenuOpen(false); setDraftTitle(skill.name); setEditingTitle(true) }}>
                      {t('Rename Skill')}
                    </button>
                    <button className="ctx-item" onClick={() => { setMenuOpen(false); void window.palmier.skillsReveal(skill.id) }}>
                      {t('Reveal in Explorer')}
                    </button>
                    <div className="ctx-sep" />
                    <button
                      className="ctx-item danger"
                      onClick={() => {
                        setMenuOpen(false)
                        setPendingDelete({ id: skill.id, name: skill.name, displayPath: skill.displayPath })
                      }}
                    >
                      {t('Delete Skill')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {isDraft && saving && <Spinner label={t('Save')} />}
            {isDraft && !saving && (
              <button className="btn primary skill-capsule" onClick={() => void saveDraft()}>{t('Save')}</button>
            )}
          </div>
        </div>

        <div className="skill-sheet-body">
          {!loaded ? (
            <div className="skill-sheet-loading"><Spinner /> {t('Loading…')}</div>
          ) : !skill && !isDraft ? (
            <div className="skill-sheet-loading">{t('Skill unavailable.')}</div>
          ) : editing ? (
            <textarea
              className="skill-editor"
              value={raw}
              spellCheck={false}
              aria-label={t('Skill instructions')}
              onChange={(e) => setRaw(e.target.value)}
            />
          ) : (
            <div className="skill-view">
              <div className="skill-view-block">
                <div className="skill-view-label">{t('Description')}</div>
                <div className="skill-view-desc">{skill?.description ?? ''}</div>
              </div>
              <div className="skill-view-sep" />
              <div className="skill-view-block">
                <div className="skill-view-label">{t('Instructions')}</div>
                {/* Plain pre-wrapped text: this build ships no Markdown renderer. */}
                <div className="skill-view-body">{draftBodyOf(raw)}</div>
              </div>
            </div>
          )}
        </div>

        {showSaveError && (
          <div className="modal-backdrop skill-alert-layer">
            <div className="skill-del" role="alertdialog" aria-label={t('Unable to save skill')}>
              <div className="skill-del-title">{t('Unable to save skill')}</div>
              <div className="skill-del-msg">{t('Add nonempty name and description fields to the skill frontmatter.')}</div>
              <div className="skill-del-actions">
                <button
                  className="btn"
                  onClick={() => { setShowSaveError(false); setFailedExit(null) }}
                >
                  {t('Keep Editing')}
                </button>
                {failedExit !== null && (
                  <button
                    className="btn danger"
                    onClick={() => {
                      setShowSaveError(false)
                      const action = failedExit
                      setFailedExit(null)
                      setRaw(original)
                      if (action === 'close') onClose()
                      else if (action === 'preview') setEditing(false)
                    }}
                  >
                    {t('Discard Changes')}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {pendingDelete && (
          <SkillDeleteDialog
            target={pendingDelete}
            onCancel={() => setPendingDelete(null)}
            onConfirm={confirmDelete}
          />
        )}
      </div>
    </div>
  )
}

// -- the pane (`SkillsPane.swift`) -------------------------------------------

export function SkillsPaneView(): JSX.Element {
  const notify = useStore((s) => s.notify)
  const [state, setState] = useState<SkillsStateView | null>(null)
  const [collection, setCollection] = useState<Collection>('installed')
  const [query, setQuery] = useState('')
  const [sheet, setSheet] = useState<SheetMode | null>(null)
  const [working, setWorking] = useState<Set<string>>(new Set())
  const [pendingDelete, setPendingDelete] = useState<DeleteTarget | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)

  const collator = useMemo(() => new Intl.Collator(uiLang), [])

  const reload = (): void => {
    void window.palmier.skillsState().then(setState)
  }

  // `.onAppear { store.syncSkills() }` — local scan first, then the catalog sync.
  useEffect(() => {
    reload()
    void window.palmier.skillsSync().then(setState)
  }, [])

  if (!state) {
    return (
      <section className="set-section">
        <div className="set-stitle">{t('Skills')}</div>
        <div className="set-card"><div className="set-note">…</div></div>
      </section>
    )
  }

  const queryTrim = query.trim()
  const matches = (name: string, description: string): boolean =>
    !queryTrim ||
    name.toLocaleLowerCase().includes(queryTrim.toLocaleLowerCase()) ||
    description.toLocaleLowerCase().includes(queryTrim.toLocaleLowerCase())

  const installedRows = state.installed
    .filter((s) => matches(s.name, s.description))
    .sort((a, b) => collator.compare(a.name, b.name))
  const communityRows = state.community
    .filter((e) => matches(e.name, e.description))
    .sort((a, b) => collator.compare(a.name, b.name))

  const markWorking = (id: string, on: boolean): void => {
    setWorking((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const createSkill = (): void => {
    setCollection('installed')
    setQuery('')
    setSheet({ kind: 'draft' })
  }

  const present = (id: string): void => setSheet({ kind: 'existing', id })

  const install = (entry: SkillCommunityRowView): void => {
    markWorking(entry.id, true)
    void window.palmier.skillsInstall(entry.id).then((result) => {
      markWorking(entry.id, false)
      if (result.ok) {
        setCollection('installed')
        setQuery('')
        reload()
        present(entry.id)
      } else {
        notify(result.error ?? '', true)
      }
    })
  }

  const update = (skill: SkillRowView): void => {
    markWorking(skill.id, true)
    void window.palmier.skillsInstall(skill.id).then((result) => {
      markWorking(skill.id, false)
      if (!result.ok) notify(result.error ?? '', true)
      reload()
    })
  }

  const syncNow = (): void => {
    void window.palmier.skillsSync().then(setState)
  }

  const confirmDelete = (): void => {
    if (!pendingDelete) return
    markWorking(pendingDelete.id, true)
    void window.palmier.skillsDelete(pendingDelete.id).then((result) => {
      markWorking(pendingDelete.id, false)
      setPendingDelete(null)
      if (!result.ok) notify(result.error ?? '', true)
      reload()
    })
  }

  const emptyState = (icon: JSX.Element, title: string, message: string, action: string, run: () => void): JSX.Element => (
    <div className="skill-empty">
      <div className="skill-empty-icon">{icon}</div>
      <div className="skill-empty-title">{title}</div>
      <div className="skill-empty-msg">{message}</div>
      <button className="btn skill-capsule" onClick={run}>{action}</button>
    </div>
  )

  const noMatches = (): JSX.Element =>
    emptyState(
      <SearchIcon />,
      t('No Matching Skills'),
      t('Try another search.'),
      t('Clear Search'),
      () => setQuery('')
    )

  const row = (
    row: SkillRowView | (SkillCommunityRowView & { installed: boolean }),
    isCommunity: boolean
  ): JSX.Element => {
    const id = row.id
    const installedRow = !isCommunity
      ? (row as SkillRowView)
      : state.installed.find((s) => s.id === id) ?? null
    const installed = isCommunity ? (row as SkillCommunityRowView).installed : true
    const status = row.status
    const actionTitle = !installed
      ? t('Install')
      : status === 'update' ? t('Update') : t('Open')
    const primary = isCommunity && !installed
    const isWorking = working.has(id)

    return (
      <div className="skill-row" key={`${isCommunity ? 'c' : 'i'}-${id}`}>
        <button
          className="skill-row-summary"
          onClick={() => { if (installedRow) present(id) }}
        >
          <span className="skill-row-icon"><BookIcon /></span>
          <span className="skill-row-text">
            <b>{row.name}</b>
            <span>{row.description}</span>
          </span>
        </button>
        <span className="skill-row-status" style={{ color: statusColor(status) }}>{statusLabel(status)}</span>
        <span className="skill-row-actions">
          {isWorking ? (
            <Spinner label={tf('Working on %@', row.name)} />
          ) : (
            <>
              <button
                className={`btn skill-capsule${primary ? ' primary' : ''}`}
                onClick={() => {
                  if (!installed) install(row as SkillCommunityRowView)
                  else if (status === 'update') update(installedRow ?? (row as SkillRowView))
                  else present(id)
                }}
              >
                {actionTitle}
              </button>
              {installed && installedRow && (
                <button
                  className="icon skill-trash"
                  title={t('Delete Skill')}
                  aria-label={t('Delete Skill')}
                  onClick={() => setPendingDelete({
                    id,
                    name: installedRow.name,
                    displayPath: installedRow.displayPath
                  })}
                >
                  <TrashIcon />
                </button>
              )}
            </>
          )}
        </span>
      </div>
    )
  }

  return (
    <section className="set-section">
      <div className="set-stitle">{t('Skills')}</div>

      <div className="skill-intro">
        <span>{t('Install skills to give the in-app agent specialized workflows.')}</span>
        <button
          className="set-link"
          onClick={() => void window.palmier.openExternal('https://github.com/palmier-io/palmier-skills')}
        >
          {t('Browse Community Skills ↗')}
        </button>
      </div>

      <div className="skill-controls">
        <div className="set-seg">
          <button className={collection === 'installed' ? 'sel' : ''} onClick={() => setCollection('installed')}>
            {t('Installed')} ({state.installed.length})
          </button>
          <button className={collection === 'community' ? 'sel' : ''} onClick={() => setCollection('community')}>
            {t('Community')} ({state.community.length})
          </button>
        </div>

        <div style={{ flex: 1 }} />

        <div className="skill-search">
          <SearchIcon />
          <input
            value={query}
            placeholder={t('Search skills')}
            aria-label={t('Search skills')}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              className="skill-search-clear"
              title={t('Clear search')}
              aria-label={t('Clear search')}
              onClick={() => setQuery('')}
            >
              ✕
            </button>
          )}
        </div>

        <button className="icon skill-plus" title={t('New skill')} aria-label={t('New skill')} onClick={createSkill}>
          <PlusIcon />
        </button>

        <div className="skill-menu-wrap">
          <button
            className="icon skill-dots"
            title={t('Skill actions')}
            aria-label={t('Skill actions')}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <DotsIcon />
          </button>
          {menuOpen && (
            <div className="ctx-menu skill-menu">
              <button
                className="ctx-item"
                onClick={() => { setMenuOpen(false); void window.palmier.skillsOpenFolder() }}
              >
                {t('Open Skills Folder')}
              </button>
              <div className="ctx-sep" />
              <button className="ctx-item" onClick={() => { setMenuOpen(false); syncNow() }}>
                {t('Refresh Community Skills')}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="skill-list">
        {collection === 'installed' ? (
          installedRows.length === 0 ? (
            queryTrim
              ? noMatches()
              : emptyState(
                <BookIcon />,
                t('No Installed Skills'),
                t('Create a skill or browse the Community collection.'),
                t('New Skill'),
                createSkill
              )
          ) : (
            installedRows.map((s) => row(s, false))
          )
        ) : state.isLoading && state.community.length === 0 ? (
          <div className="skill-loading"><Spinner /> {t('Loading community skills…')}</div>
        ) : communityRows.length === 0 ? (
          queryTrim
            ? noMatches()
            : state.lastError
              ? emptyState(
                <WarnIcon />,
                t('Community Skills Unavailable'),
                state.lastError,
                t('Try Again'),
                syncNow
              )
              : emptyState(
                <BookIcon />,
                t('No Community Skills'),
                t('Refresh to check for available skills.'),
                t('Refresh'),
                syncNow
              )
        ) : (
          communityRows.map((e) => row(e, true))
        )}
      </div>

      {pendingDelete && (
        <SkillDeleteDialog
          target={pendingDelete}
          onCancel={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        />
      )}

      {sheet && (
        <SkillDetailSheet
          mode={sheet}
          state={state}
          onClose={() => setSheet(null)}
          onDeleted={() => setSheet(null)}
          onChanged={reload}
        />
      )}
    </section>
  )
}
