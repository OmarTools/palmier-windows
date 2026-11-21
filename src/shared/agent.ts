/**
 * The renderer ⇄ main contract for the in-app Agent chat — the port of the
 * original's `AgentService`/`ChatSession` surface (`Sources/PalmierPro/Agent`).
 * Messages are block-based exactly like the Swift model: an assistant turn holds
 * text + tool_use blocks, the follow-up user turn holds the tool_result blocks.
 */
import type { AgentProvider, ReasoningEffort } from './agent-settings'

export type AgentBlock =
  | { kind: 'text'; text: string }
  | { kind: 'toolUse'; id: string; name: string; inputJSON: string }
  | { kind: 'toolResult'; toolUseId: string; text: string; isError: boolean }

export interface AgentMessage {
  id: string
  role: 'user' | 'assistant'
  blocks: AgentBlock[]
  createdAt: number
}

export interface AgentChatSession {
  id: string
  title: string
  updatedAt: number
  messages: AgentMessage[]
  isOpen: boolean
}

/** What the UI needs to render the session list + config status. */
export interface AgentStateView {
  sessions: Array<{
    id: string
    title: string
    updatedAt: number
    messageCount: number
    isOpen: boolean
  }>
  currentId: string | null
  /** Full messages of the current session (others load on switch). */
  messages: AgentMessage[]
  streaming: boolean
  config: {
    provider: AgentProvider
    model: string
    baseUrl: string
    reasoningEffort: ReasoningEffort
    hasKey: boolean
    /** A stored key for the active provider (the BYOK lamp next to the pickers) —
     *  `hasKey` alone also covers local endpoints like Ollama, which need no key. */
    byok: boolean
  }
}

export type AgentEvent =
  /** Sessions/metadata changed — renderer should refetch state. */
  | { type: 'state' }
  /** A message was appended (user turn or a completed assistant/tool turn). */
  | { type: 'msgStart'; sessionId: string; message: AgentMessage }
  /** Live streaming delta for the in-flight assistant message. */
  | { type: 'msgText'; sessionId: string; messageId: string; delta: string }
  /** The in-flight turn finished; renderer should refetch messages. */
  | { type: 'msgEnd'; sessionId: string; messageId: string }
  | { type: 'toolStart'; sessionId: string; messageId: string; toolUseId: string; name: string }
  | { type: 'toolEnd'; sessionId: string; messageId: string; toolUseId: string; ok: boolean }
  /** The whole run (all turns) finished. */
  | { type: 'streamEnd'; sessionId: string }
  | { type: 'error'; message: string }
