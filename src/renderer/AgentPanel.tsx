/**
 * AgentPanel — the dockable in-app chat, the port of the original's
 * `Agent/Panel/AgentPanelView.swift` + `ChatHistoryList` + `AgentInputBox`.
 *
 * The panel never talks to the LLM itself: it sends text over IPC, then renders
 * the streamed message/tool events the main-process AgentService emits. Tool
 * chips show what the agent is doing live (running → ok/err) and expand to the
 * exact result text the model saw.
 *
 * The panel extras from `AgentPanelView` are ported too:
 *  - **Starter prompt cards** — the empty state's "Ask anything, or start with:"
 *    list (`AgentPanelView.starterPrompts` → `AgentStarterPromptButton`); a card
 *    only *fills* the composer (`populatePrompt`), it never sends.
 *  - **In-panel Model / Reasoning-effort pickers** — the `AgentInputBox`
 *    bottom-bar leading tools (`modelPicker` / `reasoningEffortPicker`), writing
 *    the same settings the Settings ▸ Agent pane edits, plus the BYOK key lamp
 *    (`byokIndicator`) when a key is stored for the active provider.
 *  - **Scroll-to-latest** — the `isScrolledFromBottom` (> 80 px from bottom)
 *    overlay button, bottom-right of the message list.
 *  - **Credits CTA** — `missingKeyState`: shown where the original shows it
 *    (empty state when `!canStream`, and above the input whenever messages exist
 *    but no key does). This build is the original's *misconfigured* account
 *    state (no backend), so the capsule keeps the original's action → honest
 *    failure line, the same flow `AccountChrome`'s Sign in row uses.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentBlock, AgentEvent, AgentMessage, AgentStateView } from '@shared/agent'
import { EFFORTS, KNOWN_MODELS } from '@shared/agent-settings'
import type { AgentProvider, ReasoningEffort } from '@shared/agent-settings'
import { useStore } from './store'
import { t } from './i18n'
import { NO_BACKEND } from './AccountChrome'
import logoAnthropic from './assets/claude.png'
import logoOpenAI from './assets/logo-openai.png'

type ToolStatus = 'running' | 'ok' | 'error'

interface ToolInfo {
  name: string
  status: ToolStatus
  result?: string
}

function buildToolInfo(messages: AgentMessage[]): Record<string, ToolInfo> {
  const info: Record<string, ToolInfo> = {}
  const results = new Map<string, Extract<AgentBlock, { kind: 'toolResult' }>>()
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind === 'toolResult') results.set(b.toolUseId, b)
    }
  }
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind !== 'toolUse') continue
      const res = results.get(b.id)
      info[b.id] = res
        ? { name: b.name, status: res.isError ? 'error' : 'ok', result: res.text }
        : { name: b.name, status: 'running' }
    }
  }
  return info
}

function messageText(m: AgentMessage): string {
  return m.blocks
    .filter((b): b is Extract<AgentBlock, { kind: 'text' }> => b.kind === 'text')
    .map((b) => b.text)
    .join('')
}

// ---------------------------------------------------------------------------
// icons — hand-drawn SF Symbol stand-ins (SF Symbols do not exist on Windows);
// the two provider marks are the original's own bundled PNGs (see header).
// ---------------------------------------------------------------------------

const IconScissors = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <circle cx="4.4" cy="12.1" r="2.2" />
    <circle cx="11.6" cy="12.1" r="2.2" />
    <path d="M6 10.6 12.5 2.5M10 10.6 3.5 2.5" strokeLinecap="round" />
  </svg>
)

const IconStack = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="1.7" y="2.6" width="9.2" height="7" rx="1.6" />
    <rect x="5.1" y="6.4" width="9.2" height="7" rx="1.6" />
  </svg>
)

const IconFilm = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <rect x="1.6" y="3.2" width="12.8" height="9.6" rx="1.6" />
    <rect x="4.9" y="6.1" width="6.2" height="3.8" rx="1" />
    <path d="M3.3 3.6v1.4M3.3 6.8v1.4M3.3 10v1.4M12.7 3.6v1.4M12.7 6.8v1.4M12.7 10v1.4" strokeWidth="1.1" />
  </svg>
)

const IconMusicNote = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <circle cx="4.7" cy="12" r="1.7" fill="currentColor" stroke="none" />
    <circle cx="10.7" cy="10.3" r="1.7" fill="currentColor" stroke="none" />
    <path d="M6.4 12V4.9l6-1.7v7.1" strokeLinejoin="round" />
  </svg>
)

const IconMetronome = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <path d="M5 13.6 7.1 4.6h1.8L11 13.6z" strokeLinejoin="round" />
    <path d="M8 2.4v9.4" />
    <path d="M6.6 7.6h2.8" strokeWidth="1.2" />
  </svg>
)

const IconCaptions = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <rect x="1.7" y="3.2" width="12.6" height="9" rx="2.6" />
    <path d="M4.7 12.2v2.1l2.5-2.1" strokeLinejoin="round" />
    <path d="M6.3 6.7a1.75 1.75 0 1 0 0 2.3" strokeWidth="1.15" />
    <path d="M10.5 6.7a1.75 1.75 0 1 0 0 2.3" strokeWidth="1.15" />
  </svg>
)

const IconPortrait = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="4.6" y="1.8" width="6.8" height="12.4" rx="1.8" />
  </svg>
)

/** `gift.fill` — the credits capsule's icon. */
const IconGift = ({ size = 14 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <circle cx="6.4" cy="3.9" r="1.9" />
    <circle cx="9.6" cy="3.9" r="1.9" />
    <rect x="1.7" y="5.6" width="12.6" height="2.5" rx="1.1" />
    <path d="M2.7 8.6h10.6v4.8a1.6 1.6 0 0 1-1.6 1.6H4.3a1.6 1.6 0 0 1-1.6-1.6z" />
  </svg>
)

/** `brain.head.profile` — the reasoning-effort picker's icon. */
const IconBrain = ({ size = 14 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
    <path d="M8 3.4C6.2 2.2 3.6 2.6 3 4.6 1.4 5 1.2 7.2 2.4 8.4 1.8 10.2 3.2 12.4 5.2 12.4 6 13.6 7.4 13.8 8 13.4Z" />
    <path d="M8 3.4C9.8 2.2 12.4 2.6 13 4.6 14.6 5 14.8 7.2 13.6 8.4 14.2 10.2 12.8 12.4 10.8 12.4 10 13.6 8.6 13.8 8 13.4Z" />
    <path d="M5.2 6.2c.8-.4 1.7 0 1.9.8M10.8 6.2c-.8-.4-1.7 0-1.9.8" strokeWidth="1.05" />
  </svg>
)

/** `key` — the BYOK lamp. */
const IconKey = ({ size = 14 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <circle cx="5.6" cy="10.4" r="2.9" />
    <path d="M7.7 8.3 13.2 2.8M11 5l1.6 1.6M9.4 6.6l1.6 1.6" strokeLinecap="round" />
  </svg>
)

/** `arrow.down` — the scroll-to-latest button. */
const IconArrowDown = ({ size = 16 }: { size?: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <path d="M8 3.4v9.2M4.5 9.1 8 12.6l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

// ---------------------------------------------------------------------------
// starter prompts — `AgentPanelView.starterPrompts`, verbatim (ids, titles via
// L10n, prompt bodies plain strings in the original too)
// ---------------------------------------------------------------------------

interface StarterPrompt {
  id: string
  title: string
  icon: JSX.Element
  prompt: string
}

const STARTER_PROMPTS: StarterPrompt[] = [
  {
    id: 'keep_best_takes',
    title: 'Keep the best takes',
    icon: <IconScissors />,
    prompt:
      'Tighten this edit. Keep the strongest takes, cut filler words and long silences, and leave a clean continuous cut.'
  },
  {
    id: 'sync_multicam',
    title: 'Sync my multicam',
    icon: <IconStack />,
    prompt:
      'Set up my multicam. Group the matching camera angles with their audio, verify sync, and leave it ready to switch.'
  },
  {
    id: 'generate_broll',
    title: 'Generate B-roll',
    icon: <IconFilm />,
    prompt:
      'Generate B-roll that fits this edit. Find moments that need cutaways, create matching shots, and place them where they support the story.'
  },
  {
    id: 'score_timeline',
    title: 'Score my timeline',
    icon: <IconMusicNote />,
    prompt:
      'Generate music for this timeline. Match the mood and length, then place it on an audio track synced to the edit.'
  },
  {
    id: 'cut_to_beat',
    title: 'Cut to the beat',
    icon: <IconMetronome />,
    prompt:
      'Assemble my clips to the beat of a song. Detect the beats and cut or place clips so the edit hits the rhythm.'
  },
  {
    id: 'add_captions',
    title: 'Add captions',
    icon: <IconCaptions />,
    prompt:
      'Add captions to this timeline. Transcribe the dialogue, phrase it for readability, and place text clips locked to the speech.'
  },
  {
    id: 'make_vertical_shorts',
    title: 'Make vertical shorts',
    icon: <IconPortrait />,
    prompt:
      'Find the strongest moments in this video and turn each into a short-form vertical clip. Create multiple 9:16 timelines, reframe for vertical, and keep every clip tight and self-contained.'
  }
]

/** `AgentStarterPromptButton` — icon + title; clicking only fills the composer. */
function StarterPrompts({ onPick }: { onPick: (prompt: string) => void }): JSX.Element {
  return (
    <div className="agent-starters">
      <p className="agent-starters-title">{t('Ask anything, or start with:')}</p>
      <div className="agent-starter-list">
        {STARTER_PROMPTS.map((s) => (
          <button
            key={s.id}
            type="button"
            className="agent-starter"
            title={t('Fill prompt')}
            onClick={() => onPick(s.prompt)}
          >
            <span className="agent-starter-icon" aria-hidden="true">{s.icon}</span>
            <span className="agent-starter-title">{t(s.title)}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * `missingKeyState` — the credits capsule → honest note → "First-time sign-ups
 * only" → the per-provider add-a-key link, in the original's order. The primary
 * action keeps the original's `signInWithGoogle` door; this build's account
 * service is the original's *misconfigured* one (`BackendConfig` ships no Clerk
 * key), so the round trip cannot happen — like `AccountChrome`'s Sign in row, it
 * surfaces the honest reason instead of pretending to reach Google.
 */
function MissingKeyState({ provider }: { provider: AgentProvider }): JSX.Element {
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const [note, setNote] = useState<string | null>(null)
  return (
    <div className="agent-nokey">
      <button type="button" className="btn primary agent-cta" onClick={() => setNote(NO_BACKEND)}>
        <IconGift />
        <span>{t('Log in for 250 free credits')}</span>
      </button>
      {note && <div className="agent-cta-error" role="alert">{note}</div>}
      <div className="agent-nokey-note">{t('First-time sign-ups only')}</div>
      <button
        type="button"
        className="agent-nokey-link"
        onClick={() => setSettingsOpen(true, 'agent')}
      >
        {provider === 'anthropic'
          ? t('or add your own Anthropic key')
          : t('or add your own OpenAI key')}
      </button>
    </div>
  )
}

/** Which provider owns a catalog model — the original's model → provider map. */
function providerOfModel(model: string): AgentProvider | null {
  if (KNOWN_MODELS.anthropic.includes(model)) return 'anthropic'
  if (KNOWN_MODELS.openai.includes(model)) return 'openai'
  return null
}

/** L10n label keys for the effort ladder (the original's `labelKey`). */
const EFFORT_LABEL: Record<ReasoningEffort, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High'
}

export function AgentPanel(): JSX.Element | null {
  const open = useStore((s) => s.agentOpen)
  const setAgentOpen = useStore((s) => s.setAgentOpen)
  const notify = useStore((s) => s.notify)
  // The composer lives in the store: the timeline's "Add to Chat" attaches mention tokens
  // to it (`AgentService.attachMentions`), which the view model owns in Swift too.
  const draft = useStore((s) => s.draft)
  const setDraft = useStore((s) => s.setDraft)
  const clearMentions = useStore((s) => s.clearMentions)

  const [view, setView] = useState<AgentStateView | null>(null)
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [toolInfo, setToolInfo] = useState<Record<string, ToolInfo>>({})
  const [streaming, setStreaming] = useState(false)
  const [streamingId, setStreamingId] = useState<string | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  // `isScrolledFromBottom` — true once the list sits more than 80 px above its end.
  const [scrolledUp, setScrolledUp] = useState(false)
  const scrolledUpRef = useRef(false)
  const prevCountRef = useRef(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const draftRef = useRef<HTMLTextAreaElement | null>(null)

  // Live tool states win over the persisted view until msgEnd/streamEnd refetch.
  const onlyRunning = (
    prev: Record<string, ToolInfo>,
    next: AgentMessage[]
  ): Record<string, ToolInfo> => {
    const settled = buildToolInfo(next)
    const out: Record<string, ToolInfo> = {}
    for (const [id, info] of Object.entries(prev)) {
      if (info.status === 'running' && !settled[id]) out[id] = info
    }
    return out
  }

  const refresh = async (): Promise<void> => {
    try {
      const next = await window.palmier.agentGetState()
      setView(next)
      setMessages(next.messages)
      setToolInfo((prev) => ({ ...buildToolInfo(next.messages), ...onlyRunning(prev, next.messages) }))
      setStreaming(next.streaming)
    } catch (e) {
      notify(`agent: ${(e as Error)?.message ?? String(e)}`, true)
    }
  }

  useEffect(() => {
    if (!open) return
    void refresh()
    const off = window.palmier.onAgentEvent((ev: AgentEvent) => {
      switch (ev.type) {
        case 'state':
          void refresh()
          break
        case 'msgStart':
          setMessages((prev) => (prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message]))
          if (ev.message.role === 'assistant') {
            setStreamingId(ev.message.id)
            setWaiting(false)
          }
          break
        case 'msgText': {
          const delta = ev.delta
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== ev.messageId) return m
              const blocks = [...m.blocks]
              const idx = blocks.findIndex((b) => b.kind === 'text')
              if (idx >= 0) {
                const textBlock = blocks[idx] as Extract<AgentBlock, { kind: 'text' }>
                blocks[idx] = { kind: 'text', text: textBlock.text + delta }
              } else {
                blocks.push({ kind: 'text', text: delta })
              }
              return { ...m, blocks }
            })
          )
          break
        }
        case 'msgEnd':
          setStreamingId(null)
          void refresh()
          break
        case 'toolStart':
          setToolInfo((prev) => ({ ...prev, [ev.toolUseId]: { name: ev.name, status: 'running' } }))
          break
        case 'toolEnd':
          setToolInfo((prev) => ({
            ...prev,
            [ev.toolUseId]: { ...prev[ev.toolUseId], name: prev[ev.toolUseId]?.name ?? '', status: ev.ok ? 'ok' : 'error' }
          }))
          break
        case 'streamEnd':
          setStreaming(false)
          setStreamingId(null)
          setWaiting(false)
          void refresh()
          break
        case 'error':
          setWaiting(false)
          notify(ev.message, true)
          break
      }
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Scroll tracking — `onScrollGeometryChange { distance > 80 }` from the original.
  const onListScroll = (): void => {
    const el = listRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const up = distance > 80
    scrolledUpRef.current = up
    setScrolledUp(up)
  }

  useEffect(() => {
    // Scroll the message list itself rather than calling `scrollIntoView`: that walks
    // *every* scrollable ancestor, and `overflow: hidden` does not block programmatic
    // scrolling — it used to nudge the whole document up a few pixels whenever a message
    // arrived, shifting the entire workspace.
    //
    // The original scrolls on `messages.count` / `isStreaming` changes
    // (`onChange(of:)` → `scrollToBottom`). The port additionally follows streaming
    // text growth — but only while the reader is at the bottom, so scrolling up to
    // read (and the scroll-to-latest button) survives an in-flight stream; a new
    // message or turn still yanks to the end exactly like the original.
    const list = listRef.current
    if (!list) return
    const countChanged = messages.length !== prevCountRef.current
    prevCountRef.current = messages.length
    if (countChanged || waiting || !scrolledUpRef.current) list.scrollTop = list.scrollHeight
  }, [messages, waiting])

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || streaming) return
    setDraft('')
    clearMentions()
    setWaiting(true)
    setStreaming(true)
    try {
      await window.palmier.agentSend(text)
    } catch (e) {
      setWaiting(false)
      setStreaming(false)
      notify(`agent: ${(e as Error)?.message ?? String(e)}`, true)
    }
  }

  const stop = async (): Promise<void> => {
    await window.palmier.agentCancel()
  }

  /** `populatePrompt` — fill the composer only; mentions cleared, nothing sent. */
  const populate = (prompt: string): void => {
    setDraft(prompt)
    clearMentions()
  }

  /** `modelPicker` — pick a catalog model; the provider follows the model. */
  const pickModel = async (model: string): Promise<void> => {
    if (!model || !view) return
    const provider = providerOfModel(model) ?? view.config.provider
    try {
      await window.palmier.settingsSet({ model, provider })
      await refresh()
    } catch (e) {
      notify(`Settings: ${(e as Error)?.message ?? String(e)}`, true)
    }
  }

  /** `reasoningEffortPicker` — writes the same stored effort Settings ▸ Agent edits. */
  const pickEffort = async (effort: ReasoningEffort): Promise<void> => {
    if (!view) return
    try {
      await window.palmier.settingsSet({ reasoningEffort: effort })
      await refresh()
    } catch (e) {
      notify(`Settings: ${(e as Error)?.message ?? String(e)}`, true)
    }
  }

  const sendDisabled = streaming || waiting || !draft.trim()
  const cfg = view?.config ?? null
  const needsKey = cfg !== null && !cfg.hasKey

  const sessionOptions = useMemo(() => view?.sessions ?? [], [view])

  // The model picker lists the whole catalog (both providers — picking across the
  // boundary switches `provider` with it); a custom current model leads the list
  // so the select always shows what is active.
  const modelOptions = useMemo(() => {
    const all = [...KNOWN_MODELS.anthropic, ...KNOWN_MODELS.openai]
    const cur = cfg?.model ?? ''
    return cur && !all.includes(cur) ? [cur, ...all] : all
  }, [cfg?.model])

  if (!open) return null

  return (
    <aside className="agent-panel">
      <div className="agent-header">
        <span className="agent-title">Agent</span>
        <select
          className="timeline-select agent-sessions"
          value={view?.currentId ?? ''}
          onChange={(e) => {
            const id = e.target.value
            if (id) void window.palmier.agentSelectSession(id).then(refresh)
          }}
          title="Chat history"
        >
          {sessionOptions.map((s) => (
            <option key={s.id} value={s.id}>{s.title}</option>
          ))}
        </select>
        <button className="icon" title="New chat" onClick={() => void window.palmier.agentNewSession().then(refresh)}>＋</button>
        <button
          className="icon"
          title="Delete this chat"
          onClick={() => {
            const id = view?.currentId
            if (id) void window.palmier.agentDeleteSession(id).then(refresh)
          }}
        >
          🗑
        </button>
        <button className="icon" title="Close panel" onClick={() => setAgentOpen(false)}>✕</button>
      </div>

      <div className="agent-msgwrap">
        <div className="agent-messages" ref={listRef} onScroll={onListScroll}>
          {messages.length === 0 && !streaming ? (
            <div className="agent-emptywrap">
              {/* `emptyState` — starters when `canStream`, `missingKeyState` otherwise. */}
              {view === null ? null : needsKey ? (
                <MissingKeyState provider={cfg!.provider} />
              ) : (
                <StarterPrompts onPick={populate} />
              )}
            </div>
          ) : (
            <>
              {messages.map((m) => {
                const text = messageText(m)
                const toolUses = m.blocks.filter((b): b is Extract<AgentBlock, { kind: 'toolUse' }> => b.kind === 'toolUse')
                const isStreamingMsg = streamingId === m.id
                // tool_result-only turns are visualized as chips on the assistant message.
                if (m.role === 'user' && !text) return null
                return (
                  <div key={m.id} className={`agent-msg ${m.role}`}>
                    {text && <div className="agent-text">{text}{isStreamingMsg ? '▍' : ''}</div>}
                    {toolUses.map((b) => {
                      const info = toolInfo[b.id] ?? { name: b.name, status: 'running' as ToolStatus }
                      const isOpen = !!expanded[b.id]
                      return (
                        <div key={b.id} className={`agent-tool ${info.status}`}>
                          <button
                            className="agent-tool-chip"
                            onClick={() => setExpanded((prev) => ({ ...prev, [b.id]: !prev[b.id] }))}
                            title={isOpen ? 'Collapse' : 'Show tool result'}
                          >
                            <span className="agent-tool-status">
                              {info.status === 'running' ? '◌' : info.status === 'ok' ? '✓' : '✗'}
                            </span>
                            <span className="agent-tool-name">{b.name}</span>
                            <span className="agent-tool-arrow">{isOpen ? '▾' : '▸'}</span>
                          </button>
                          {isOpen && (
                            <pre className="agent-tool-result">{info.result ?? formatInput(b.inputJSON)}</pre>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              })}

              {waiting && !streamingId && <div className="agent-waiting">Thinking<span className="dots">•••</span></div>}
              <div ref={bottomRef} />
            </>
          )}
        </div>

        {scrolledUp && messages.length > 0 && (
          <button
            type="button"
            className="agent-latest"
            title={t('Scroll to latest')}
            aria-label={t('Scroll to latest')}
            onClick={() => {
              const el = listRef.current
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
            }}
          >
            <IconArrowDown />
          </button>
        )}
      </div>

      {/* The footer's `missingKeyState` — `!canStream && !messages.isEmpty`. */}
      {needsKey && messages.length > 0 && <MissingKeyState provider={cfg!.provider} />}

      <div className="agent-input">
        <textarea
          ref={draftRef}
          value={draft}
          placeholder={streaming ? 'Agent is working… (Esc to stop)' : 'Ask the agent to edit your project…'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
            } else if (e.key === 'Escape' && streaming) {
              void stop()
            }
          }}
          rows={3}
        />
        <div className="agent-input-row">
          {/* `leadingTools` — model · effort · BYOK lamp, then Send/Stop trailing. */}
          <label className="agent-pick" title={t('Model')}>
            <select
              className="agent-pick-select agent-model"
              value={cfg?.model ?? ''}
              disabled={cfg === null}
              aria-label={t('Model')}
              onChange={(e) => void pickModel(e.target.value)}
            >
              {modelOptions.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <img
              className="agent-pick-logo"
              src={cfg?.provider === 'openai' ? logoOpenAI : logoAnthropic}
              alt=""
              width={13}
              height={13}
            />
          </label>
          <label className="agent-pick" title={t('Reasoning effort')}>
            <select
              className="agent-pick-select agent-effort"
              value={cfg?.reasoningEffort ?? 'medium'}
              disabled={cfg === null}
              aria-label={t('Reasoning effort')}
              onChange={(e) => void pickEffort(e.target.value as ReasoningEffort)}
            >
              {EFFORTS.map((f) => (
                <option key={f} value={f}>{t(EFFORT_LABEL[f])}</option>
              ))}
            </select>
            <IconBrain />
          </label>
          {cfg?.byok && (
            <span
              className="agent-byok"
              role="img"
              aria-label={
                cfg.provider === 'anthropic'
                  ? t('using Anthropic API key')
                  : t('using OpenAI API key')
              }
              title={
                cfg.provider === 'anthropic'
                  ? t('Streaming through your Anthropic API key (BYOK)')
                  : t('Streaming through your OpenAI API key (BYOK)')
              }
            >
              <IconKey />
            </span>
          )}
          <span className="agent-hint">Enter send · Shift+Enter newline</span>
          <span className="spacer" />
          {streaming ? (
            <button className="btn" onClick={() => void stop()}>■ Stop</button>
          ) : (
            <button className="btn primary" onClick={() => void send()} disabled={sendDisabled}>Send</button>
          )}
        </div>
      </div>
    </aside>
  )
}

function formatInput(inputJSON: string): string {
  try {
    return JSON.stringify(JSON.parse(inputJSON), null, 2)
  } catch {
    return inputJSON
  }
}
