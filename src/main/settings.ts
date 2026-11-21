/**
 * App settings — the port of the original's UserDefaults + KeychainStore pairs
 * (`AgentPane.swift` keys: agentProvider / agentModel / agentReasoningEffort,
 * `AgentClientTypes.swift` keychain accounts anthropic-api-key / openai-api-key).
 *
 * Stored at `<storageDir>/settings.json`. API keys are encrypted at rest with
 * Electron `safeStorage` (DPAPI on Windows) — the plaintext never touches disk,
 * mirroring the original's Keychain usage. Unlike the original, the base URL is
 * per provider, so an Ollama/OpenRouter endpoint survives switching providers.
 */
import { safeStorage } from 'electron'
import fs from 'fs'
import path from 'path'
import { storageDir } from './store'
import type { AgentProvider, ReasoningEffort } from '@shared/agent-settings'
import { TIMELINE_CLIP_COLOR_KINDS } from '@shared/api'
import type { LayoutPreset, SettingsView, TimelineClipColorKind } from '@shared/api'
import { SYSTEM_LANGUAGE, isLanguageSelection, resolveLanguage } from '@shared/languages'
import type { LanguageId, LanguageSelection } from '@shared/languages'

export type { AgentProvider, LayoutPreset, ReasoningEffort, SettingsView }

export const DEFAULT_BASE: Record<AgentProvider, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1'
}

/** Fallback models when the user hasn't picked one (the original's .defaultModel). */
export const DEFAULT_MODEL: Record<AgentProvider, string> = {
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4o'
}

export interface AgentSettings {
  provider: AgentProvider
  /** Free-form model id — providers move fast, so this is editable text. */
  model: string
  reasoningEffort: ReasoningEffort
  /** Per-provider endpoint override; '' = use DEFAULT_BASE. */
  baseUrl: Record<AgentProvider, string>
  /** Plaintext only in memory; persisted encrypted (see `encodeKey`). */
  anthropicApiKey: string
  openaiApiKey: string
}

export interface AppSettings {
  agent: AgentSettings
  /** `EditorViewModel.rippleTimelineMarkers` — UserDefaults's `rippleTimelineMarkers`. */
  editor: EditorSettings
}

export interface EditorSettings {
  rippleTimelineMarkers: boolean
  /** `WorkspaceLayoutStore.selection` — UserDefaults's `layoutPreset`. */
  layoutPreset: LayoutPreset
  /** UserDefaults's `mediaPanelVisible` / `inspectorPanelVisible` / `agentPanelVisible`. */
  mediaPanelVisible: boolean
  inspectorPanelVisible: boolean
  agentPanelVisible: boolean
  /**
   * AppKit's split-frame autosave, keyed as documented on `SPLIT_KEYS` in
   * `@shared/api`. Empty until the workspace saves one: an absent key is what makes
   * `positionIfUnsaved` apply a default.
   */
  layoutSizes: Record<string, number>
  /**
   * `TimelineClipColorPalette` — only user overrides live here; an absent kind means
   * the default fill. Kept as `#rrggbb` (the pane shows `hex(for:)` the same way).
   */
  timelineClipColors: Partial<Record<TimelineClipColorKind, string>>
  /** `MCPService.isEnabledPreference` — `io.palmier.pro.mcp.enabled`, default true. */
  mcpEnabled: boolean
  /** `io.palmier.pro.notifications.enabled`, default true. */
  notificationsEnabled: boolean
  /**
   * `AppLanguage.defaultsKey` (`appLanguage`) — `'system'` or a shipped `.lproj`
   * identifier. Resolution to a concrete language lives in `@shared/languages`
   * and runs per ask (the original does it once per launch; the port's restart is
   * a window reload, which re-runs the preload's fetch — same visible semantics).
   */
  language: LanguageSelection
}

function defaults(): AppSettings {
  return {
    agent: {
      provider: 'anthropic',
      model: DEFAULT_MODEL.anthropic,
      reasoningEffort: 'medium',
      baseUrl: { anthropic: '', openai: '' },
      anthropicApiKey: '',
      openaiApiKey: ''
    },
    editor: {
      rippleTimelineMarkers: true,
      layoutPreset: 'default',
      mediaPanelVisible: true,
      inspectorPanelVisible: true,
      // The original defaults to the agent panel *closed* (`?? false`).
      agentPanelVisible: false,
      layoutSizes: {},
      timelineClipColors: {},
      mcpEnabled: true,
      notificationsEnabled: true,
      language: SYSTEM_LANGUAGE
    }
  }
}

const ENC_PREFIX = 'enc:v1:'

function encodeKey(plain: string): string {
  if (!plain) return ''
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64')
    }
  } catch { /* fall through */ }
  // Last resort (no keychain available): base64, clearly marked as unprotected.
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64')
}

function decodeKey(stored: string): string {
  if (!stored) return ''
  try {
    if (stored.startsWith(ENC_PREFIX)) {
      return safeStorage.decryptString(Buffer.from(stored.slice(ENC_PREFIX.length), 'base64'))
    }
    if (stored.startsWith('b64:')) {
      return Buffer.from(stored.slice(4), 'base64').toString('utf8')
    }
  } catch { /* corrupted key — treat as absent */ }
  return ''
}

type StoredAgent = Omit<AppSettings['agent'], 'anthropicApiKey' | 'openaiApiKey' | 'baseUrl'> & {
  baseUrl: Partial<Record<AgentProvider, string>>
  anthropicApiKey: string
  openaiApiKey: string
}

interface StoredFile {
  version?: number
  agent: StoredAgent
  editor?: {
    rippleTimelineMarkers?: boolean
    layoutPreset?: string
    mediaPanelVisible?: boolean
    inspectorPanelVisible?: boolean
    agentPanelVisible?: boolean
    layoutSizes?: Record<string, number>
    timelineClipColors?: Record<string, unknown>
    mcpEnabled?: boolean
    notificationsEnabled?: boolean
    language?: string
  }
}

function isLayoutPreset(v: unknown): v is LayoutPreset {
  return v === 'default' || v === 'media' || v === 'vertical'
}

/** Split frames are px; anything else in the record is a corrupted save and is dropped. */
function parseSizes(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = Math.round(value)
  }
  return out
}

/** Color overrides must be a known clip kind and an `#rrggbb` hex — anything else is dropped. */
export function parseClipColors(raw: unknown): Partial<Record<TimelineClipColorKind, string>> {
  const out: Partial<Record<TimelineClipColorKind, string>> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if ((TIMELINE_CLIP_COLOR_KINDS as readonly string[]).includes(key) && typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)) {
      out[key as TimelineClipColorKind] = value.toLowerCase()
    }
  }
  return out
}

function settingsPath(): string {
  return path.join(storageDir(), 'settings.json')
}

let cache: AppSettings | null = null

export function getSettings(): AppSettings {
  if (cache) return cache
  const base = defaults()
  try {
    const raw = fs.readFileSync(settingsPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<StoredFile>
    if (parsed && typeof parsed === 'object' && parsed.agent) {
      const a = parsed.agent
      const ed = parsed.editor
      const effortOk = (['minimal', 'low', 'medium', 'high'] as const).includes(
        a.reasoningEffort as ReasoningEffort
      )
      const merged: AppSettings = {
        agent: {
          provider: a.provider === 'openai' ? 'openai' : 'anthropic',
          model: typeof a.model === 'string' && a.model ? a.model : base.agent.model,
          reasoningEffort: effortOk ? (a.reasoningEffort as ReasoningEffort) : 'medium',
          baseUrl: {
            anthropic: typeof a.baseUrl?.anthropic === 'string' ? a.baseUrl.anthropic : '',
            openai: typeof a.baseUrl?.openai === 'string' ? a.baseUrl.openai : ''
          },
          anthropicApiKey: decodeKey(a.anthropicApiKey ?? ''),
          openaiApiKey: decodeKey(a.openaiApiKey ?? '')
        },
        editor: {
          // Absent key = the original's default (ripple does move markers).
          rippleTimelineMarkers: ed?.rippleTimelineMarkers === undefined
            ? base.editor.rippleTimelineMarkers
            : !!ed.rippleTimelineMarkers,
          layoutPreset: ed && isLayoutPreset(ed.layoutPreset)
            ? ed.layoutPreset
            : base.editor.layoutPreset,
          mediaPanelVisible: ed?.mediaPanelVisible === undefined
            ? base.editor.mediaPanelVisible
            : !!ed.mediaPanelVisible,
          inspectorPanelVisible: ed?.inspectorPanelVisible === undefined
            ? base.editor.inspectorPanelVisible
            : !!ed.inspectorPanelVisible,
          agentPanelVisible: ed?.agentPanelVisible === undefined
            ? base.editor.agentPanelVisible
            : !!ed.agentPanelVisible,
          layoutSizes: parseSizes(ed?.layoutSizes),
          timelineClipColors: parseClipColors(ed?.timelineClipColors),
          // Absent key = the original's `isEnabledPreference` rule (no entry ⇒ true).
          mcpEnabled: ed?.mcpEnabled === undefined ? base.editor.mcpEnabled : !!ed.mcpEnabled,
          notificationsEnabled: ed?.notificationsEnabled === undefined
            ? base.editor.notificationsEnabled
            : !!ed.notificationsEnabled,
          // `AppLocalization.init` validates the stored id against the shipped
          // list and falls back to `.system` for anything unknown.
          language: isLanguageSelection(ed?.language) ? ed.language : base.editor.language
        }
      }
      cache = merged
    }
  } catch { /* no settings yet — defaults */ }
  if (!cache) cache = base
  return cache
}

function persist(): void {
  const s = getSettings()
  const file: StoredFile = {
    version: 1,
    agent: {
      provider: s.agent.provider,
      model: s.agent.model,
      reasoningEffort: s.agent.reasoningEffort,
      baseUrl: s.agent.baseUrl,
      anthropicApiKey: encodeKey(s.agent.anthropicApiKey),
      openaiApiKey: encodeKey(s.agent.openaiApiKey)
    },
    editor: {
      rippleTimelineMarkers: s.editor.rippleTimelineMarkers,
      layoutPreset: s.editor.layoutPreset,
      mediaPanelVisible: s.editor.mediaPanelVisible,
      inspectorPanelVisible: s.editor.inspectorPanelVisible,
      agentPanelVisible: s.editor.agentPanelVisible,
      layoutSizes: s.editor.layoutSizes,
      timelineClipColors: s.editor.timelineClipColors,
      mcpEnabled: s.editor.mcpEnabled,
      notificationsEnabled: s.editor.notificationsEnabled,
      language: s.editor.language
    }
  }
  fs.writeFileSync(settingsPath(), JSON.stringify(file, null, 2), 'utf8')
}

function isProvider(v: unknown): v is AgentProvider {
  return v === 'anthropic' || v === 'openai'
}

/**
 * Patch the stored settings. `null`/`undefined` on an api-key field means
 * "leave unchanged"; an empty string clears it. Base-URL patches apply to the
 * provider they name (or the active one).
 */
export function updateSettings(patch: {
  provider?: AgentProvider
  model?: string
  reasoningEffort?: ReasoningEffort
  baseUrl?: string
  baseUrlProvider?: AgentProvider
  anthropicApiKey?: string | null
  openaiApiKey?: string | null
  rippleTimelineMarkers?: boolean
  layoutPreset?: LayoutPreset
  mediaPanelVisible?: boolean
  inspectorPanelVisible?: boolean
  agentPanelVisible?: boolean
  layoutSizes?: Record<string, number>
  timelineClipColors?: Partial<Record<TimelineClipColorKind, string>>
  mcpEnabled?: boolean
  notificationsEnabled?: boolean
  /** `appLanguage` — validated against the shipped list; unknown values are ignored. */
  language?: LanguageSelection
}): AppSettings {
  const s = getSettings()
  if (patch.provider !== undefined && isProvider(patch.provider)) s.agent.provider = patch.provider
  if (patch.model) s.agent.model = patch.model
  if (patch.reasoningEffort) s.agent.reasoningEffort = patch.reasoningEffort
  if (patch.baseUrl !== undefined && patch.baseUrl !== null) {
    const target = isProvider(patch.baseUrlProvider) ? patch.baseUrlProvider : s.agent.provider
    s.agent.baseUrl[target] = patch.baseUrl
  }
  if (patch.anthropicApiKey !== undefined && patch.anthropicApiKey !== null) {
    s.agent.anthropicApiKey = patch.anthropicApiKey
  }
  if (patch.openaiApiKey !== undefined && patch.openaiApiKey !== null) {
    s.agent.openaiApiKey = patch.openaiApiKey
  }
  if (patch.rippleTimelineMarkers !== undefined) {
    // The ripple engine reads `getSettings()` live, so flipping this is the whole gate.
    s.editor.rippleTimelineMarkers = !!patch.rippleTimelineMarkers
  }
  if (patch.layoutPreset !== undefined && isLayoutPreset(patch.layoutPreset)) {
    s.editor.layoutPreset = patch.layoutPreset
  }
  if (patch.mediaPanelVisible !== undefined) s.editor.mediaPanelVisible = !!patch.mediaPanelVisible
  if (patch.inspectorPanelVisible !== undefined) s.editor.inspectorPanelVisible = !!patch.inspectorPanelVisible
  if (patch.agentPanelVisible !== undefined) s.editor.agentPanelVisible = !!patch.agentPanelVisible
  if (patch.layoutSizes !== undefined) s.editor.layoutSizes = parseSizes(patch.layoutSizes)
  if (patch.timelineClipColors !== undefined) {
    // Whole-map replace: `{}` is Reset All, absent is "leave alone".
    s.editor.timelineClipColors = parseClipColors(patch.timelineClipColors)
  }
  if (patch.mcpEnabled !== undefined) s.editor.mcpEnabled = !!patch.mcpEnabled
  if (patch.notificationsEnabled !== undefined) s.editor.notificationsEnabled = !!patch.notificationsEnabled
  if (patch.language !== undefined && isLanguageSelection(patch.language)) {
    s.editor.language = patch.language
  }
  persist()
  return s
}

function keyHint(key: string): string {
  if (!key) return ''
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`
}

/**
 * What the UI sees: keys are masked hints, never plaintext.
 *
 * `activeLanguage` is the language the asking window booted with (main remembers
 * it when the preload asks — the original's `AppLocalization.activeIdentifier`);
 * `selectedLanguage` resolves the stored selection against `systemLocale` right
 * now. Their mismatch is the original's `requiresRestart`, i.e. the Settings ▸
 * General restart row.
 */
export function settingsView(activeLanguage: LanguageId, systemLocale: string): SettingsView {
  const s = getSettings()
  return {
    provider: s.agent.provider,
    model: s.agent.model,
    reasoningEffort: s.agent.reasoningEffort,
    anthropic: { baseUrl: s.agent.baseUrl.anthropic, keyHint: keyHint(s.agent.anthropicApiKey) },
    openai: { baseUrl: s.agent.baseUrl.openai, keyHint: keyHint(s.agent.openaiApiKey) },
    rippleTimelineMarkers: s.editor.rippleTimelineMarkers,
    layoutPreset: s.editor.layoutPreset,
    mediaPanelVisible: s.editor.mediaPanelVisible,
    inspectorPanelVisible: s.editor.inspectorPanelVisible,
    agentPanelVisible: s.editor.agentPanelVisible,
    layoutSizes: { ...s.editor.layoutSizes },
    timelineClipColors: { ...s.editor.timelineClipColors },
    mcpEnabled: s.editor.mcpEnabled,
    notificationsEnabled: s.editor.notificationsEnabled,
    language: s.editor.language,
    selectedLanguage: resolveLanguage(s.editor.language, systemLocale),
    activeLanguage
  }
}

/** Effective config for the active provider (used by the agent client). */
export function activeAgentConfig(): {
  provider: AgentProvider
  model: string
  baseUrl: string
  apiKey: string
  reasoningEffort: ReasoningEffort
} {
  const s = getSettings()
  const provider = s.agent.provider
  return {
    provider,
    model: s.agent.model || DEFAULT_MODEL[provider],
    baseUrl: (s.agent.baseUrl[provider] || DEFAULT_BASE[provider]).replace(/\/+$/, ''),
    apiKey: provider === 'anthropic' ? s.agent.anthropicApiKey : s.agent.openaiApiKey,
    reasoningEffort: s.agent.reasoningEffort
  }
}
