/**
 * SettingsDialog — the original's `SettingsView` window
 * (`Sources/PalmierPro/Settings/SettingsView.swift`): a 220 px sidebar of panes
 * (Account, General, Appearance, Models, Agent, Skills, Storage) over one detail
 * column (content max width 640). The window is a modal here rather than a
 * separate NSWindow; every pane's content is a port of its Swift source:
 *
 *   Account    → `AccountPane` signed-out body + an honest note (no account backend)
 *   General    → `GeneralPane` = Language + `NotificationsPane` + `PrivacyPane`
 *   Appearance → `AppearancePane` = Theme cards + Workspace layout cards + `TimelineColorsPane`
 *   Models     → `ModelsPane` (honest: no model catalog/runtime ships here)
 *   Agent      → `AgentPane` — provider/model/base URL/key/effort form (this build's
 *                superset of the original's key rows) + the Integrations/MCP section
 *   Skills     → `SkillsPane` (the real SkillStore / SkillCatalog over `skills:*` IPC)
 *   Storage    → `StoragePane` — real cache size/clear; Search section honest
 *
 * The original opens on `.account`; this one opens on **General** instead — the same
 * `.first ?? .general` fallback `SettingsView` uses when Account is hidden, which is
 * where the original itself would land with its backend unreachable. Account stays in
 * the sidebar with the sign-in button inert the way the Home window's Google row is,
 * and the last-opened pane persists across close/reopen (the component keeps its
 * state; the original builds a fresh window each `show()`).
 */
import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { TIMELINE_CLIP_COLOR_KINDS } from '@shared/api'
import type {
  LayoutPreset,
  McpStatus,
  SettingsPatch,
  SettingsView,
  StorageInfo,
  TimelineClipColorKind
} from '@shared/api'
import type { RGBA } from '@shared/model'
import { EFFORTS, KNOWN_MODELS } from '@shared/agent-settings'
import type { AgentProvider, ReasoningEffort } from '@shared/agent-settings'
import { useStore } from './store'
import type { SettingsTabId } from './store'
import { ColorField } from './TextStyles'
import { SkillsPaneView } from './SkillsPane'
import { t, languageName, uiLang } from './i18n'
import { LANGUAGES, SYSTEM_LANGUAGE, isLanguageSelection } from '@shared/languages'

type SettingsTab = SettingsTabId

/** Sidebar rows — `SettingsTab`'s label/systemImage pairs, in CaseIterable order. */
const TABS: { id: SettingsTab; label: string; icon: string }[] = [
  { id: 'account', label: 'Account', icon: '◉' },
  { id: 'general', label: 'General', icon: '⚙' },
  { id: 'appearance', label: 'Appearance', icon: '☀' },
  { id: 'models', label: 'Models', icon: '▦' },
  { id: 'agent', label: 'Agent', icon: '✦' },
  { id: 'skills', label: 'Skills', icon: '❏' },
  { id: 'storage', label: 'Storage', icon: '▣' }
]

/** `LayoutPreset`'s labels + shortcut labels (⌘N in the original → Ctrl+N here). */
const LAYOUTS: { id: LayoutPreset; label: string; sc: string }[] = [
  { id: 'default', label: 'Default', sc: 'Ctrl+1' },
  { id: 'media', label: 'Media', sc: 'Ctrl+2' },
  { id: 'vertical', label: 'Vertical', sc: 'Ctrl+3' }
]

const THEMES: { id: 'system' | 'light' | 'dark'; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' }
]

/**
 * The default fill for each kind — must stay in step with the stylesheet's
 * `var(--tl-clip-<kind>, …)` fallbacks in styles.css (this build's palette; the
 * original's NSColor defaults differ slightly and are noted in the README).
 */
const CLIP_DEFAULT: Record<TimelineClipColorKind, string> = {
  video: '#2b3245',
  audio: '#243b33',
  image: '#3a2f47',
  text: '#44352a',
  sequence: '#2b3f4a'
}

const CLIP_LABEL: Record<TimelineClipColorKind, string> = {
  video: 'Video',
  audio: 'Audio',
  image: 'Image',
  text: 'Text',
  sequence: 'Sequence'
}

/** `ByteCountFormatter`-style size, in short units. */
function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function hexToRgba(hex: string): RGBA {
  const n = parseInt(hex.slice(1), 16)
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 }
}

function rgbaToHex(c: RGBA): string {
  const h = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0')
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`
}

/** `AppearancePreviewScene` — one half of a theme card (canvas + settings window). */
function ThemeHalf(props: { light: boolean; style?: CSSProperties }): JSX.Element {
  const p = props.light
  return (
    <div
      className="ap-scene"
      style={{
        background: p ? '#eceef1' : '#34373d',
        border: p ? 'none' : 'none',
        ...(props.style ?? {})
      }}
    >
      <div
        className="ap-panel"
        style={{
          background: p ? '#ffffff' : '#17181c',
          border: `1px solid ${p ? '#d5d8de' : '#26272d'}`
        }}
      >
        {[0, 1, 2].map((i) => (
          <div className="ap-line" key={i}>
            <i style={{ background: p ? '#9aa0ab' : '#7c818c' }} />
            <i style={{ background: p ? '#c8ccd3' : '#565a63' }} />
          </div>
        ))}
      </div>
    </div>
  )
}

function ThemePreview(props: { kind: 'system' | 'light' | 'dark' }): JSX.Element {
  if (props.kind === 'light') return <ThemeHalf light />
  if (props.kind === 'dark') return <ThemeHalf light={false} />
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', overflow: 'hidden' }}>
      <ThemeHalf light style={{ position: 'relative', inset: 'auto', flex: '1 1 50%' }} />
      <ThemeHalf light={false} style={{ position: 'relative', inset: 'auto', flex: '1 1 50%' }} />
    </div>
  )
}

/** `WorkspaceLayoutPreview` — the preset's panel tree, miniature. */
function LayoutPreview(props: { kind: LayoutPreset }): JSX.Element {
  const dots = (flex: string): JSX.Element => (
    <div className="lp-panel lp-media" style={{ flex }}>
      <i /><i /><i /><i /><i /><i />
    </div>
  )
  const preview = <div className="lp-panel lp-preview" style={{ flex: 1 }}><i /></div>
  const inspector = (flex: string): JSX.Element => (
    <div className="lp-panel lp-insp" style={{ flex }}><i /><i /><i /><i /></div>
  )
  // The strips read the same `--tl-clip-*` properties the timeline does, so the
  // cards track a Timeline colors change the way the original's preview does.
  const timeline = (flex: string): JSX.Element => (
    <div className="lp-panel lp-time" style={{ flex }}>
      <i style={{ background: 'var(--tl-clip-video, #2b3245)' }} />
      <i style={{ background: 'var(--tl-clip-audio, #243b33)' }} />
      <i style={{ background: 'var(--tl-clip-text, #44352a)' }} />
    </div>
  )

  if (props.kind === 'media') {
    return (
      <div className="lp">
        <div className="lp-row">
          {dots('0 0 30%')}
          <div className="lp-col">
            <div className="lp-row">{preview}{inspector('0 0 32%')}</div>
            {timeline('0 0 39%')}
          </div>
        </div>
      </div>
    )
  }
  if (props.kind === 'vertical') {
    return (
      <div className="lp">
        <div className="lp-row">
          <div className="lp-col" style={{ flex: '0 0 58%' }}>
            {dots('0 0 55%')}
            {inspector('0 0 45%')}
          </div>
          {preview}
        </div>
        {timeline('0 0 39%')}
      </div>
    )
  }
  return (
    <div className="lp">
      <div className="lp-row">
        {dots('0 0 24%')}
        {preview}
        {inspector('0 0 22%')}
      </div>
      {timeline('0 0 29%')}
    </div>
  )
}

/** `TimelineColorsPane`'s row — label, live hex, swatch (no opacity: RGB only). */
function ClipColorRow(props: {
  kind: TimelineClipColorKind
  value: string
  onChange: (hex: string) => void
}): JSX.Element {
  return (
    <div className="set-color-row">
      <span className="nm">{t(CLIP_LABEL[props.kind])}</span>
      <span className="hex">{props.value}</span>
      <ColorField
        value={hexToRgba(props.value)}
        supportsOpacity={false}
        onCommit={(c) => props.onChange(rgbaToHex(c))}
      />
    </div>
  )
}

export function SettingsDialog(): JSX.Element | null {
  const open = useStore((s) => s.settingsOpen)
  const setOpen = useStore((s) => s.setSettingsOpen)
  const notify = useStore((s) => s.notify)
  const layoutPreset = useStore((s) => s.layoutPreset)
  const setLayoutPreset = useStore((s) => s.setLayoutPreset)
  const clipColors = useStore((s) => s.timelineClipColors)
  const setClipColor = useStore((s) => s.setTimelineClipColor)
  const resetClipColors = useStore((s) => s.resetTimelineClipColors)

  const [tab, setTab] = useState<SettingsTab>('general')
  const [view, setView] = useState<SettingsView | null>(null)

  // Agent pane form (`AgentPane` + this build's superset fields).
  const [provider, setProvider] = useState<AgentProvider>('anthropic')
  const [model, setModel] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [keyDraft, setKeyDraft] = useState('')
  const [effort, setEffort] = useState<ReasoningEffort>('medium')
  const [saving, setSaving] = useState(false)

  // Storage pane.
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  const [clearing, setClearing] = useState(false)

  // Agent pane ▸ Integrations — the MCP listener's own switch.
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    let alive = true
    void window.palmier.settingsGet().then((v) => {
      if (!alive) return
      setView(v)
      setProvider(v.provider)
      setModel(v.model)
      setBaseUrl(v[v.provider].baseUrl)
      setEffort(v.reasoningEffort)
      setKeyDraft('')
    })
    void window.palmier.storageInfo().then((v) => {
      if (alive) setStorage(v)
    })
    void window.palmier.mcpStatus().then((v) => {
      if (alive) setMcp(v)
    })
    return () => {
      alive = false
    }
  }, [open])

  // `SettingsWindowController.show(tab:)` — a caller can target a pane (the
  // agent panel's add-a-key link opens the Agent pane); the dialog consumes the
  // preference and clears it, so a later plain open keeps its own pane.
  const tabPref = useStore((s) => s.settingsTab)
  const setSettingsTab = useStore((s) => s.setSettingsTab)
  useEffect(() => {
    if (open && tabPref) {
      setTab(tabPref)
      setSettingsTab(null)
    }
  }, [open, tabPref, setSettingsTab])

  if (!open) return null

  const entry = view ? view[provider] : null
  const keyHint = entry?.keyHint ?? ''
  const providerName = provider === 'anthropic' ? 'Anthropic' : 'OpenAI-compatible'
  const defaultBase = provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'
  const baseHint = provider === 'anthropic'
    ? 'default https://api.anthropic.com'
    : 'default https://api.openai.com/v1 — use http://127.0.0.1:11434/v1 for Ollama'

  // `AppLocalization.availableLanguages` — each language's own native name
  // (`displayName(for:)`), sorted the way the original sorts its `.lproj`
  // resources; the system entry leads the select as `L10n.key("System Language")`.
  const langCollator = new Intl.Collator(uiLang)
  const langOptions = [...LANGUAGES]
    .map((id) => ({ id, name: languageName(id) }))
    .sort((a, b) => langCollator.compare(a.name, b.name))

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      const patch: SettingsPatch = {
        provider,
        model: model.trim(),
        reasoningEffort: effort,
        baseUrl: baseUrl.trim(),
        baseUrlProvider: provider
      }
      // Non-empty draft replaces the key; empty draft leaves the stored one alone.
      if (keyDraft !== '') {
        if (provider === 'anthropic') patch.anthropicApiKey = keyDraft
        else patch.openaiApiKey = keyDraft
      }
      const next = await window.palmier.settingsSet(patch)
      setView(next)
      setKeyDraft('')
      notify('Settings saved')
      setOpen(false)
    } catch (e) {
      notify(`Settings: ${(e as Error)?.message ?? String(e)}`, true)
    } finally {
      setSaving(false)
    }
  }

  const clearKey = async (): Promise<void> => {
    const patch: SettingsPatch = provider === 'anthropic' ? { anthropicApiKey: '' } : { openaiApiKey: '' }
    const next = await window.palmier.settingsSet(patch)
    setView(next)
    setKeyDraft('')
    notify('API key cleared')
  }

  /** `AppState.setMCPEnabled` — persist, then start/stop the listener to match. */
  const toggleMcp = async (next: boolean): Promise<void> => {
    setMcpBusy(true)
    try {
      const s = await window.palmier.mcpSetEnabled(next)
      setMcp(s)
      setMcpBusy(false)
      notify(next ? 'MCP server started' : 'MCP server stopped')
    } catch (e) {
      setMcpBusy(false)
      notify(`MCP: ${(e as Error)?.message ?? String(e)}`, true)
    }
  }

  const clearCache = async (): Promise<void> => {
    setClearing(true)
    try {
      const next = await window.palmier.storageClearCache()
      setStorage(next)
      notify('Cache cleared')
    } catch (e) {
      notify(`Clear cache: ${(e as Error)?.message ?? String(e)}`, true)
    } finally {
      setClearing(false)
    }
  }

  /** `AppNotifications.isEnabled` — persisted, and read at post time (no restart). */
  const setNotifications = async (v: boolean): Promise<void> => {
    try {
      const next = await window.palmier.settingsSet({ notificationsEnabled: v })
      setView(next)
    } catch (e) {
      notify(`Notifications: ${(e as Error)?.message ?? String(e)}`, true)
    }
  }

  /** `AppLocalization.selection` (UserDefaults's `appLanguage`) — persisted at once;
   * the restart row under the Language control shows until the window reloads. */
  const pickLanguage = async (v: string): Promise<void> => {
    if (!isLanguageSelection(v)) return
    try {
      const next = await window.palmier.settingsSet({ language: v })
      setView(next)
    } catch (e) {
      notify(`Language: ${(e as Error)?.message ?? String(e)}`, true)
    }
  }

  /** `AppDelegate.restart()` — the original relaunches the whole app; the port
   * reloads *every* live window (main — project, MCP listener, export queue — stays
   * up). Same visible result: the newly selected language is what renders everywhere
   * at once — Home and Help included — and the menu bar rebuilds with it (main's
   * `i18n:lang` handler). */
  const restartForLanguage = (): void => window.palmier.reloadWindows()

  // ------------------------------------------------------------------ panes --

  const accountPane = (
    <div className="set-group">
      <div className="set-note">{t('Sign in to subscribe and use AI generation.')}</div>
      <div>
        <button
          className="btn"
          aria-disabled="true"
          onClick={() => notify('Account services are not available in this build.', true)}
        >
          {t('Sign in with Google')}
        </button>
      </div>
      <div className="set-honest">
        Google sign-in, subscriptions, and credits all run through Palmier's account service,
        which this port does not have — the Home window's sign-in row is inert for the same
        reason. There is nothing to sign into or buy here.
      </div>
    </div>
  )

  const generalPane = (
    <>
      <section className="set-section">
        <div className="set-stitle">{t('General')}</div>
        <div className="set-card">
          <div className="set-row">
            <div className="set-lbl">
              <b>{t('Language')}</b>
              <span>{t('Language for the editor UI')}</span>
            </div>
            <select
              aria-label={t('Language')}
              value={view?.language ?? SYSTEM_LANGUAGE}
              disabled={!view}
              onChange={(e) => void pickLanguage(e.target.value)}
            >
              <option value={SYSTEM_LANGUAGE}>{t('System Language')}</option>
              {langOptions.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </div>
          {view && view.selectedLanguage !== view.activeLanguage && (
            <div className="set-row">
              <div className="set-lbl">
                <span>{t('Changes take effect after restarting Palmier Pro.')}</span>
              </div>
              <button className="btn" onClick={restartForLanguage}>
                {t('Restart Palmier Pro')}
              </button>
            </div>
          )}
          <div className="set-note">
            All 28 of the original's languages ship as generated catalogs and this dialog is
            the surface wired to them so far — the other windows and the application menu
            still show English (README ▸ parity).
          </div>
        </div>
      </section>

      <section className="set-section">
        <div className="set-stitle">{t('Notifications')}</div>
        <div className="set-card">
          <div className="set-row">
            <div className="set-lbl">
              <b>{t('Show notifications')}</b>
              <span>{t('Get a notification when a generation finishes.')}</span>
            </div>
            <button
              className={`set-switch${view?.notificationsEnabled ? ' on' : ''}`}
              role="switch"
              aria-checked={view?.notificationsEnabled === true}
              aria-label={t('Show notifications')}
              disabled={!view}
              onClick={() => void setNotifications(!view?.notificationsEnabled)}
            />
          </div>
          <div className="set-note">
            This build posts the system notification for a finished agent/MCP export
            (<code>io.palmier.pro.notifications.enabled</code>, read at post time — no
            restart). Generation never posts one because generation is an honest stub, and
            the in-app export toast is separate and always shows.
          </div>
        </div>
      </section>

      <section className="set-section">
        <div className="set-stitle">{t('Privacy & Diagnostics')}</div>
        <div className="set-card">
          <div className="set-row">
            <div className="set-lbl">
              <b>{t('Share usage data')}</b>
              <span>{t('Send usage data from your interactions with Palmier Pro to help improve the app.')}</span>
            </div>
            <button className="set-switch" role="switch" aria-checked="false" aria-disabled="true" disabled />
          </div>
          <div className="set-divider" />
          <div className="set-row">
            <div className="set-lbl">
              <b>{t('Send crash reports')}</b>
              <span>{t('Send crash and error reports to help diagnose problems. Media and project content are never included.')}</span>
            </div>
            <button className="set-switch" role="switch" aria-checked="false" aria-disabled="true" disabled />
          </div>
          <div className="set-note">
            This build sends neither — no usage-data or crash-report backend ships in the port.
          </div>
        </div>
      </section>
    </>
  )

  const appearancePane = (
    <>
      <div className="set-group">
        <div className="set-stitle">{t('Theme')}</div>
        <div className="set-cards">
          {THEMES.map((th) => (
            <button
              key={th.id}
              className={`set-card-btn${th.id === 'dark' ? ' sel' : ''}`}
              aria-disabled="true"
              disabled
            >
              <div className="set-preview"><ThemePreview kind={th.id} /></div>
              <div className="set-card-lbl">{t(th.label)}</div>
            </button>
          ))}
        </div>
        <div className="set-note">
          This build ships the fixed dark theme — following System / choosing Light is the
          original's.
        </div>
      </div>

      <div className="set-group">
        <div className="set-stitle">{t('Workspace layout')}</div>
        <div className="set-cards">
          {LAYOUTS.map((l) => (
            <button
              key={l.id}
              className={`set-card-btn${layoutPreset === l.id ? ' sel' : ''}`}
              aria-pressed={layoutPreset === l.id}
              onClick={() => setLayoutPreset(l.id)}
            >
              <div className="set-preview"><LayoutPreview kind={l.id} /></div>
              <div className="set-card-lbl">
                <span>{t(l.label)}</span>
                <span className="sc">{l.sc}</span>
              </div>
            </button>
          ))}
        </div>
        <div className="set-note">
          The same presets as <b>View ▸ Layout</b> — clicking a card moves the workspace.
        </div>
      </div>

      <section className="set-section">
        <div className="set-stitle">{t('Timeline colors')}</div>
        <div className="set-card">
          {TIMELINE_CLIP_COLOR_KINDS.map((kind) => (
            <ClipColorRow
              key={kind}
              kind={kind}
              value={clipColors[kind] ?? CLIP_DEFAULT[kind]}
              onChange={(hex) => setClipColor(kind, hex)}
            />
          ))}
          <div className="set-note">
            Captions draw with the Text color. This build has no Lottie clips, so the
            original's Animation row has nothing to recolor and is not shown.
          </div>
        </div>
        <div className="set-foot">
          <button
            className="btn"
            disabled={Object.keys(clipColors).length === 0}
            onClick={resetClipColors}
          >
            {t('Reset All')}
          </button>
        </div>
      </section>
    </>
  )

  const modelsPane = (
    <section className="set-section">
      <div className="set-stitle">{t('Generative models')}</div>
      <div className="set-card">
        <div className="set-search">
          <span className="mag">⌕</span>
          <input placeholder={t('Search models')} disabled />
        </div>
        <div className="set-honest">
          No model runtime ships with this build — <code>list_models</code> reports{' '}
          <code>{'{ models: [], loaded: false }'}</code> and the <code>generate_video</code> /{' '}
          <code>generate_image</code> / <code>generate_audio</code> / <code>upscale_media</code>{' '}
          tools refuse honestly. The original's catalog (image, video, and audio models with
          per-model toggles and paid-only locks) is loaded from palmier.io.
        </div>
      </div>
    </section>
  )

  const agentPane = (
    <>
      <section className="set-section">
        <div className="set-stitle">{t('AI Chat')}</div>
        <div className="set-card">
          <div className="set-note">
            Use your own API key for AI chat. Stored encrypted in the OS keychain (Windows
            DPAPI).
          </div>

          <label className="field">
            <span>Agent provider</span>
            <select value={provider} onChange={(e) => {
              const p = e.target.value as AgentProvider
              setProvider(p)
              setBaseUrl(view ? view[p].baseUrl : '')
              setKeyDraft('')
            }}>
              <option value="anthropic">Anthropic (Claude)</option>
              <option value="openai">OpenAI-compatible (OpenAI / Ollama / OpenRouter / …)</option>
            </select>
            <small>Each provider keeps its own base URL and key.</small>
          </label>

          <label className="field">
            <span>{t('Model')} <em>(shared between providers)</em></span>
            <input
              list="agent-models"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={KNOWN_MODELS[provider][0]}
            />
            <datalist id="agent-models">
              {KNOWN_MODELS[provider].map((m) => <option key={m} value={m} />)}
            </datalist>
          </label>

          <label className="field">
            <span>Base URL <em>({baseHint})</em></span>
            <div className="field-row">
              <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={defaultBase} />
              <button className="btn" onClick={() => setBaseUrl('')}>{t('Default')}</button>
            </div>
          </label>

          <label className="field">
            <span>API key {keyHint ? <em>— stored {keyHint}</em> : <em>— not set</em>}</span>
            <div className="field-row">
              <input
                type="password"
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                placeholder={keyHint ? '•••••••• (leave empty to keep)' : 'sk-…'}
                autoComplete="off"
              />
              {keyHint && <button className="btn" onClick={() => void clearKey()}>Clear</button>}
            </div>
            <small>Encrypted at rest with the OS keychain (Windows DPAPI). Local endpoints (Ollama) need no key.</small>
          </label>

          <label className="field">
            <span>{t('Reasoning effort')} <em>({providerName}; “medium” = not sent)</em></span>
            <select value={effort} onChange={(e) => setEffort(e.target.value as ReasoningEffort)}>
              {EFFORTS.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </label>
        </div>
      </section>

      <section className="set-section">
        <div className="set-stitle">{t('Integrations')}</div>
        <div className="set-card">
          <div className="set-row">
            <div className="set-lbl"><b>{t('MCP Server')}</b></div>
            <button className="set-link" onClick={() => void window.palmier.openHelp('mcp')}>
              {t('Setup instructions')} ↗
            </button>
          </div>
          <div className="set-note">
            Lets external clients like Cursor, Claude Desktop, Claude Code, and Codex edit your
            timeline.
          </div>
          <div className="set-divider" />
          <div className="set-row">
            <div className="set-mcp">
              <span className={`set-dot${mcp?.running ? ' on' : ''}`} />
              {mcp?.running ? (
                <span className="addr">Running on 127.0.0.1:{mcp.port}</span>
              ) : (
                <span className="stopped">{mcp ? t('Stopped') : '…'}</span>
              )}
            </div>
            <div style={{ flex: 1 }} />
            <button
              className={`set-switch${mcp?.running ? ' on' : ''}`}
              role="switch"
              aria-checked={mcp?.running === true}
              aria-label="Enable MCP server"
              disabled={mcpBusy || mcp === null}
              onClick={() => void toggleMcp(!mcp?.running)}
            />
          </div>
          <div className="set-note">
            Turning this off stops the listener for this instance, exactly as the original's
            <code> io.palmier.pro.mcp.enabled</code> preference — an external agent can no
            longer reach the app until it is switched back on here.
          </div>
        </div>
      </section>
    </>
  )

  const skillsPane = <SkillsPaneView />

  const storagePane = (
    <>
      <section className="set-section">
        <div className="set-stitle">{t('Cache')}</div>
        <div className="set-card">
          <div className="set-row">
            <div className="set-lbl">
              <b>{t('Temporary files')}</b>
              <span>Transcript results and export staging files. Safe to clear — they rebuild on demand.</span>
            </div>
            <button
              className="btn"
              disabled={clearing || !storage || storage.bytes === 0}
              onClick={() => void clearCache()}
            >
              {clearing ? 'Clearing…' : t('Clear cache')}
            </button>
          </div>
          <div className="set-mono-row">
            <span className="p" title={storage?.path ?? ''}>{storage?.path ?? '…'}</span>
            <span className="n">{formatBytes(storage?.bytes ?? 0)}</span>
          </div>
        </div>
      </section>

      <section className="set-section">
        <div className="set-stitle">{t('Search')}</div>
        <div className="set-card">
          <div className="set-honest">
            On-device media indexing is not in this build — the search-embedding backend is not
            ported, so there is no index size, no search model to remove, and no indexing
            toggle to show. <code>search_media</code> answers from names, paths, and
            transcripts only.
          </div>
        </div>
      </section>
    </>
  )

  const panes: Record<SettingsTab, JSX.Element> = {
    account: accountPane,
    general: generalPane,
    appearance: appearancePane,
    models: modelsPane,
    agent: agentPane,
    skills: skillsPane,
    storage: storagePane
  }
  const current = TABS.find((item) => item.id === tab)

  return (
    <div className="modal-backdrop" onClick={(e) => {
      if (e.target === e.currentTarget) setOpen(false)
    }}>
      <div className="modal settings-dialog" role="dialog" aria-label={t('Settings')}>
        <div className="modal-header">
          <h2>{t('Settings')}</h2>
          <button className="icon" onClick={() => setOpen(false)}>✕</button>
        </div>

        <div className="settings-shell">
          <nav className="settings-side" aria-label="Settings panes">
            {TABS.map((item) => (
              <button
                key={item.id}
                className={`settings-tab${tab === item.id ? ' sel' : ''}`}
                aria-current={tab === item.id ? 'page' : undefined}
                onClick={() => setTab(item.id)}
              >
                <span className="ic">{item.icon}</span>
                <span>{t(item.label)}</span>
              </button>
            ))}
          </nav>

          <main className="settings-detail">
            <div className="settings-pane">
              <h3>{current ? t(current.label) : ''}</h3>
              {panes[tab]}
            </div>
          </main>
        </div>

        {tab === 'agent' && (
          <div className="modal-footer">
            <button className="btn" onClick={() => setOpen(false)}>{t('Cancel')}</button>
            <button className="btn primary" onClick={() => void save()} disabled={saving}>
              {saving ? 'Saving…' : t('Save')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
