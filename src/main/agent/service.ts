/**
 * In-app Agent service — the port of `Agent/Chat/AgentService.swift`.
 *
 * One run = one user turn → stream assistant → execute tool_use blocks through
 * the SAME `executeTool` dispatcher MCP uses (shared undo history), plus the two
 * in-app-only skill tools (`read_skill` / `manage_skills`) the original's
 * `AgentTool.inAppAgent` adds on top of the MCP set → feed the tool_result
 * blocks back → repeat until the model stops. Chat sessions persist per project
 * under `<storageDir>/chats/<sha1(projectPath)>.json`, mirroring the original's
 * per-project `chat/` directory.
 */
import fs from 'fs'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import { store, storageDir } from '../store'
import { executeTool, SERVER_INSTRUCTIONS, PROJECT_NAVIGATION } from '../mcp/executor'
import { TOOL_DEFINITIONS } from '../mcp/tools'
import { SKILL_TOOL_DEFINITIONS, isSkillTool, executeSkillTool } from './skilltools'
import { skillStore } from '../skills'
import { activeAgentConfig } from '../settings'
import type { AgentProvider, ReasoningEffort } from '@shared/agent-settings'
import type { AgentBlock, AgentChatSession, AgentEvent, AgentMessage, AgentStateView } from '@shared/agent'
import { streamAgent } from './client'

/** Safety valve — the original loops until the model stops or the user cancels. */
const MAX_ITERATIONS = 40
/** Guard against a tool returning megabytes back into the model context. */
const MAX_TOOL_RESULT = 100_000

const AGENT_SYSTEM = `${SERVER_INSTRUCTIONS}
${PROJECT_NAVIGATION.replace('# Projects (MCP)', '# Projects (in-app)')
  .replace(
    "- `action:'open'` / `action:'create'` rebinds this session's project AND brings the editor window forward — this app opens to its Home project browser, so a project you open becomes the one on screen.",
    "- `action:'open'` / `action:'create'` rebinds this session's project AND updates the visible app window (the Home window steps back for it)."
  )}

# This session
- You are Palmier's in-app agent: the user is chatting with you inside the editor.
- You have direct control of the open project through the tools below. Every mutating call is one undo action the user can step back with Ctrl+Z.
- Keep replies short and concrete: say what you changed (or what you found), not what you could do.`

/** `ToolDefinitions.inAppAgent` — the MCP set plus the two in-app-only skill tools. */
const AGENT_TOOLS = [...TOOL_DEFINITIONS, ...SKILL_TOOL_DEFINITIONS]

/** `AgentInstructions.skillsSection` — only rendered when skills exist (in-app agent only). */
function skillsSection(index: string): string {
  if (!index) return ''
  return `

# Skills
Playbooks for specific tasks. Before a task that matches one, call read_skill(id) to load its full procedure, then follow it.
${index}`
}

export interface EffectiveConfig {
  provider: AgentProvider
  model: string
  baseUrl: string
  apiKey: string
  reasoningEffort: ReasoningEffort
}

interface PersistedChats {
  version: 1
  currentId: string | null
  sessions: AgentChatSession[]
}

let configOverride: EffectiveConfig | null = null

/** Dev/smoke hook: temporarily force the provider config without touching settings. */
export function setAgentConfigOverride(cfg: EffectiveConfig | null): void {
  configOverride = cfg
}

function currentConfig(): EffectiveConfig {
  return configOverride ?? activeAgentConfig()
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function chatsPath(): string {
  const key = store.projectPath ?? 'untitled'
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 16)
  return path.join(storageDir(), 'chats', `${hash}.json`)
}

/** Exposed for the `PALMIER_AGENT_SMOKE` self-test (backup/restore of chats). */
export function chatsFilePath(): string {
  return chatsPath()
}

function uid(): string {
  return randomUUID()
}

function newSession(title = 'New chat'): AgentChatSession {
  return { id: uid(), title, updatedAt: Date.now(), messages: [], isOpen: true }
}

export class AgentService {
  private sessions: AgentChatSession[] = []
  private currentId: string | null = null
  private loadedKey: string | null = null
  private streaming = false
  private abort: AbortController | null = null
  private listeners: Array<(ev: AgentEvent) => void> = []

  on(listener: (ev: AgentEvent) => void): void {
    this.listeners.push(listener)
  }

  private emit(ev: AgentEvent): void {
    for (const l of this.listeners) {
      try {
        l(ev)
      } catch { /* a dead renderer must not break the loop */ }
    }
  }

  // ------------------------------------------------------------------ persistence

  private projectKey(): string {
    return store.projectPath ?? 'untitled'
  }

  /** Reload chats when the visible project changes (open/create/close). */
  syncProject(): void {
    const key = this.projectKey()
    if (key === this.loadedKey) return
    this.loadedKey = key
    this.sessions = []
    this.currentId = null
    try {
      const raw = fs.readFileSync(chatsPath(), 'utf8')
      const parsed = JSON.parse(raw) as PersistedChats
      if (Array.isArray(parsed?.sessions)) {
        this.sessions = parsed.sessions.filter(
          (s) => s && typeof s.id === 'string' && Array.isArray(s.messages)
        )
        this.currentId = parsed.currentId ?? null
      }
    } catch { /* no chats yet */ }
    if (!this.sessions.length) this.sessions = [newSession()]
    if (!this.currentId || !this.sessions.some((s) => s.id === this.currentId)) {
      this.currentId = this.sessions[0].id
    }
    this.emit({ type: 'state' })
  }

  private persist(): void {
    if (!this.loadedKey) return
    try {
      const file: PersistedChats = { version: 1, currentId: this.currentId, sessions: this.sessions }
      const target = chatsPath()
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, JSON.stringify(file, null, 2), 'utf8')
    } catch (e) {
      console.error('[agent] persist failed:', e)
    }
  }

  // ------------------------------------------------------------------ state

  private currentSession(): AgentChatSession | null {
    return this.sessions.find((s) => s.id === this.currentId) ?? null
  }

  getState(): AgentStateView {
    this.syncProject()
    const cfg = currentConfig()
    const current = this.currentSession()
    return {
      sessions: this.sessions
        .slice()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((s) => ({
          id: s.id,
          title: s.title,
          updatedAt: s.updatedAt,
          messageCount: s.messages.length,
          isOpen: s.id === this.currentId
        })),
      currentId: this.currentId,
      messages: current?.messages ?? [],
      streaming: this.streaming,
      config: {
        provider: cfg.provider,
        model: cfg.model,
        baseUrl: cfg.baseUrl,
        reasoningEffort: cfg.reasoningEffort,
        hasKey: !!cfg.apiKey || isLocalBaseUrl(cfg.baseUrl),
        byok: !!cfg.apiKey
      }
    }
  }

  newSession(): void {
    this.syncProject()
    const s = newSession()
    this.sessions.push(s)
    this.currentId = s.id
    this.persist()
    this.emit({ type: 'state' })
  }

  select(id: string): void {
    if (!this.sessions.some((s) => s.id === id)) return
    this.currentId = id
    this.persist()
    this.emit({ type: 'state' })
  }

  delete(id: string): void {
    if (this.streaming && id === this.currentId) return
    this.sessions = this.sessions.filter((s) => s.id !== id)
    if (!this.sessions.length) this.sessions = [newSession()]
    if (this.currentId === id || !this.sessions.some((s) => s.id === this.currentId)) {
      this.currentId = this.sessions[0].id
    }
    this.persist()
    this.emit({ type: 'state' })
  }

  /** Drop in-memory sessions and re-read from disk (used by the smoke restore). */
  reload(): void {
    this.loadedKey = null
    this.sessions = []
    this.currentId = null
    this.syncProject()
  }

  cancel(): void {
    this.abort?.abort()
  }

  // ------------------------------------------------------------------ run loop

  /** One user turn → the full tool loop (mirrors `AgentService.runLoop`). */
  async send(text: string): Promise<void> {
    this.syncProject()
    const trimmed = (text ?? '').trim()
    if (!trimmed) return
    if (this.streaming) {
      this.emit({ type: 'error', message: 'The agent is already responding — stop it first.' })
      return
    }
    let session = this.currentSession()
    if (!session) {
      session = newSession()
      this.sessions.push(session)
      this.currentId = session.id
    }
    const userMsg: AgentMessage = { id: uid(), role: 'user', blocks: [{ kind: 'text', text: trimmed }], createdAt: Date.now() }
    session.messages.push(userMsg)
    if (session.title === 'New chat' || !session.title) {
      session.title = trimmed.length > 48 ? `${trimmed.slice(0, 48)}…` : trimmed
    }
    session.updatedAt = Date.now()
    this.persist()
    this.emit({ type: 'msgStart', sessionId: session.id, message: userMsg })
    this.emit({ type: 'state' })
    await this.run(session)
  }

  private async run(session: AgentChatSession): Promise<void> {
    const cfg = currentConfig()
    if (!cfg.apiKey && !isLocalBaseUrl(cfg.baseUrl)) {
      this.emit({
        type: 'error',
        message: `No API key configured for ${cfg.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'} — open Settings (⚙) and add one (local endpoints like Ollama need no key).`
      })
      this.emit({ type: 'streamEnd', sessionId: session.id })
      return
    }

    this.streaming = true
    this.abort = new AbortController()
    const signal = this.abort.signal
    let iterations = 0

    try {
      while (!signal.aborted && iterations < MAX_ITERATIONS) {
        iterations++
        const assistant: AgentMessage = { id: uid(), role: 'assistant', blocks: [], createdAt: Date.now() }
        let textBuf = ''
        let started = false
        const toolUses: Extract<AgentBlock, { kind: 'toolUse' }>[] = []

        const iterate = async (): Promise<void> => {
          for await (const ev of streamAgent({
            provider: cfg.provider,
            model: cfg.model,
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            system: AGENT_SYSTEM + skillsSection(skillStore.skillIndex),
            reasoningEffort: cfg.reasoningEffort,
            tools: AGENT_TOOLS,
            messages: session.messages,
            signal
          })) {
            if (signal.aborted) return
            if (ev.type === 'text') {
              if (!started) {
                started = true
                session.messages.push(assistant)
                this.emit({ type: 'msgStart', sessionId: session.id, message: assistant })
              }
              textBuf += ev.delta
              this.emit({ type: 'msgText', sessionId: session.id, messageId: assistant.id, delta: ev.delta })
            } else if (ev.type === 'toolUse') {
              if (!started) {
                started = true
                session.messages.push(assistant)
                this.emit({ type: 'msgStart', sessionId: session.id, message: assistant })
              }
              const tu: Extract<AgentBlock, { kind: 'toolUse' }> = {
                kind: 'toolUse',
                id: ev.id,
                name: ev.name,
                inputJSON: ev.inputJSON
              }
              toolUses.push(tu)
              assistant.blocks.push(tu)
              this.emit({ type: 'toolStart', sessionId: session.id, messageId: assistant.id, toolUseId: ev.id, name: ev.name })
            }
            // 'done' events only terminate the stream — tool use is decided by
            // whether any tool_use blocks actually arrived (see below).
          }
        }
        await iterate()

        if (!started) {
          // Empty response (or aborted before any output) — nothing to persist.
          if (signal.aborted) break
          throw new Error(`${cfg.provider} returned an empty response.`)
        }

        // Normalize the text block once the stream is complete.
        if (textBuf) {
          const existing = assistant.blocks.find((b) => b.kind === 'text') as Extract<AgentBlock, { kind: 'text' }> | undefined
          if (existing) existing.text = textBuf
          else assistant.blocks.unshift({ kind: 'text', text: textBuf })
        }
        session.updatedAt = Date.now()
        this.persist()
        this.emit({ type: 'msgEnd', sessionId: session.id, messageId: assistant.id })

        if (!toolUses.length) break
        if (signal.aborted) break

        // Execute this batch and feed the results back (the tool loop).
        const results: AgentBlock[] = []
        for (const tu of toolUses) {
          if (signal.aborted) {
            results.push({ kind: 'toolResult', toolUseId: tu.id, text: 'Cancelled by the user.', isError: true })
            continue
          }
          let input: Record<string, unknown> = {}
          try {
            const parsed: unknown = JSON.parse(tu.inputJSON || '{}')
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed as Record<string, unknown>
          } catch { /* malformed args → {} (handlers validate) */ }

          // The two skill tools are in-app-only (never MCP); everything else
          // goes through the same executeTool dispatcher MCP uses.
          const out = isSkillTool(tu.name)
            ? executeSkillTool(tu.name, input)
            : await executeTool(tu.name, input)
          let text = out.text ?? ''
          if (text.length > MAX_TOOL_RESULT) {
            text = `${text.slice(0, MAX_TOOL_RESULT)}\n…[truncated ${text.length - MAX_TOOL_RESULT} chars]`
          }
          results.push({ kind: 'toolResult', toolUseId: tu.id, text, isError: !!out.isError })
          this.emit({ type: 'toolEnd', sessionId: session.id, messageId: assistant.id, toolUseId: tu.id, ok: !out.isError })
        }

        const resultMsg: AgentMessage = { id: uid(), role: 'user', blocks: results, createdAt: Date.now() }
        session.messages.push(resultMsg)
        session.updatedAt = Date.now()
        this.persist()
        this.emit({ type: 'msgStart', sessionId: session.id, message: resultMsg })

        if (signal.aborted) break
      }

      if (iterations >= MAX_ITERATIONS && !signal.aborted) {
        this.emit({ type: 'error', message: `Stopped after ${MAX_ITERATIONS} tool iterations — ask the agent to continue if it isn't finished.` })
      }
    } catch (e) {
      if (!signal.aborted) {
        const message = (e as Error)?.message ?? String(e)
        console.error('[agent] run failed:', message)
        this.emit({ type: 'error', message })
      }
    } finally {
      this.streaming = false
      this.abort = null
      this.persist()
      this.emit({ type: 'streamEnd', sessionId: session.id })
      this.emit({ type: 'state' })
    }
  }
}

export const agentService = new AgentService()
