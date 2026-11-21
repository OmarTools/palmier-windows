/**
 * Streaming LLM clients for the in-app Agent — the port of
 * `Agent/Clients/AnthropicProvider.swift` and `OpenAIProvider.swift`.
 *
 * Differences from the original, deliberate:
 *  - Anthropic: same `/v1/messages` SSE protocol (content_block_start/delta/stop,
 *    message_delta stop_reason). The original's `output_config`/adaptive-thinking
 *    fields target models that don't exist on the public API yet, so they are not
 *    sent (they would 400 on current Claude models).
 *  - OpenAI: the original uses the Responses API; the port uses chat completions
 *    (`/chat/completions`) because it is the one dialect understood by OpenAI,
 *    Ollama, LM Studio, OpenRouter, vLLM, Groq… — `baseUrl` is configurable.
 *    `reasoning_effort` is sent only when the user picks a non-default effort.
 */
import type { ToolDef } from '../mcp/tools'
import type { AgentBlock, AgentMessage } from '@shared/agent'
import type { ReasoningEffort } from '@shared/agent-settings'

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'toolUse'; id: string; name: string; inputJSON: string }
  | { type: 'done'; stop: 'end' | 'toolUse' | 'length' | 'other' }

export interface ClientRequest {
  provider: 'anthropic' | 'openai'
  model: string
  baseUrl: string
  apiKey: string
  system: string
  reasoningEffort: ReasoningEffort
  tools: ToolDef[]
  messages: AgentMessage[]
  signal: AbortSignal
}

const ANTHROPIC_VERSION = '2023-06-01'
/** The original's AgentModel.maxOutputTokens. */
const MAX_OUTPUT_TOKENS = 64_000

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json || '{}')
  } catch {
    return {}
  }
}

// ---------------------------------------------------------------------------
// conversation → provider message shapes
// ---------------------------------------------------------------------------

function toAnthropicMessages(messages: AgentMessage[]): unknown[] {
  const out: Array<{ role: string; content: unknown[] }> = []
  for (const m of messages) {
    if (m.role === 'assistant') {
      const content: unknown[] = []
      for (const b of m.blocks) {
        if (b.kind === 'text' && b.text) content.push({ type: 'text', text: b.text })
        else if (b.kind === 'toolUse') {
          content.push({ type: 'tool_use', id: b.id, name: b.name, input: safeParse(b.inputJSON) })
        }
      }
      if (content.length) out.push({ role: 'assistant', content })
    } else {
      const results = m.blocks.filter((b): b is Extract<AgentBlock, { kind: 'toolResult' }> => b.kind === 'toolResult')
      const texts = m.blocks.filter((b): b is Extract<AgentBlock, { kind: 'text' }> => b.kind === 'text' && !!b.text)
      // tool_result blocks must lead the user message that follows a tool_use turn.
      if (results.length) {
        out.push({
          role: 'user',
          content: results.map((b) => ({
            type: 'tool_result',
            tool_use_id: b.toolUseId,
            content: b.text,
            is_error: !!b.isError
          }))
        })
      }
      if (texts.length) {
        out.push({ role: 'user', content: texts.map((b) => ({ type: 'text', text: b.text })) })
      }
    }
  }
  // The Messages API prefers alternating roles — merge adjacent same-role turns.
  const merged: typeof out = []
  for (const msg of out) {
    const prev = merged[merged.length - 1]
    if (prev && prev.role === msg.role) prev.content.push(...(msg.content as unknown[]))
    else merged.push(msg)
  }
  return merged
}

function toOpenAIMessages(system: string, messages: AgentMessage[]): unknown[] {
  const out: Array<Record<string, unknown>> = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (m.role === 'assistant') {
      const toolCalls = m.blocks.filter(
        (b): b is Extract<AgentBlock, { kind: 'toolUse' }> => b.kind === 'toolUse'
      )
      const text = m.blocks
        .filter((b): b is Extract<AgentBlock, { kind: 'text' }> => b.kind === 'text')
        .map((b) => b.text)
        .join('')
      if (!toolCalls.length && !text) continue
      const msg: Record<string, unknown> = { role: 'assistant', content: text || null }
      if (toolCalls.length) {
        msg.tool_calls = toolCalls.map((b) => ({
          id: b.id,
          type: 'function',
          function: { name: b.name, arguments: b.inputJSON || '{}' }
        }))
      }
      out.push(msg)
    } else {
      const results = m.blocks.filter(
        (b): b is Extract<AgentBlock, { kind: 'toolResult' }> => b.kind === 'toolResult'
      )
      for (const b of results) {
        out.push({ role: 'tool', tool_call_id: b.toolUseId, content: b.text })
      }
      const text = m.blocks
        .filter((b): b is Extract<AgentBlock, { kind: 'text' }> => b.kind === 'text' && !!b.text)
        .map((b) => b.text)
        .join('\n')
      if (text) out.push({ role: 'user', content: text })
      else if (!results.length) out.push({ role: 'user', content: '' })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// SSE plumbing
// ---------------------------------------------------------------------------

/** Iterate `data:` lines of a text/event-stream body. */
async function* sseLines(response: Response, signal: AbortSignal): AsyncGenerator<string> {
  const body = response.body
  if (!body) throw new Error('Provider returned no response body')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      if (signal.aborted) return
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (line.startsWith('data:')) yield line.slice(5).trim()
      }
    }
    const rest = buffer.trim()
    if (rest.startsWith('data:')) yield rest.slice(5).trim()
  } finally {
    reader.releaseLock?.()
  }
}

async function providerError(response: Response): Promise<Error> {
  let detail = ''
  try {
    detail = (await response.text()).slice(0, 800)
  } catch { /* ignore */ }
  let message = `Provider error ${response.status}`
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: string } }
    if (parsed?.error?.message) message = `Provider error ${response.status}: ${parsed.error.message}`
  } catch {
    if (detail) message += ` ${detail}`
  }
  return new Error(message)
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

async function* streamAnthropic(req: ClientRequest): AsyncGenerator<StreamEvent> {
  const tools = req.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema
  }))
  const body = JSON.stringify({
    model: req.model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: req.system,
    stream: true,
    messages: toAnthropicMessages(req.messages),
    tools
  })
  const response = await fetch(`${req.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': req.apiKey,
      'anthropic-version': ANTHROPIC_VERSION
    },
    body,
    signal: req.signal
  })
  if (!response.ok) throw await providerError(response)

  type Pending = { id: string; name: string; json: string }
  const pending = new Map<number, Pending>()
  let stopReason: 'end' | 'toolUse' | 'length' | 'other' = 'other'
  let sawEvent = false

  for await (const data of sseLines(response, req.signal)) {
    if (!data || data === '[DONE]') continue
    let ev: Record<string, any>
    try {
      ev = JSON.parse(data)
    } catch {
      continue
    }
    if (ev.type === 'error') {
      throw new Error(`Anthropic stream error: ${JSON.stringify(ev.error ?? ev).slice(0, 400)}`)
    }
    sawEvent = true
    if (ev.type === 'content_block_start') {
      if (ev.content_block?.type === 'tool_use') {
        pending.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, json: '' })
      }
    } else if (ev.type === 'content_block_delta') {
      const d = ev.delta
      if (d?.type === 'text_delta' && d.text) yield { type: 'text', delta: d.text }
      else if (d?.type === 'input_json_delta' && pending.has(ev.index)) {
        const p = pending.get(ev.index)!
        p.json += d.partial_json ?? ''
      }
    } else if (ev.type === 'content_block_stop') {
      const p = pending.get(ev.index)
      if (p) {
        pending.delete(ev.index)
        yield { type: 'toolUse', id: p.id, name: p.name, inputJSON: p.json || '{}' }
      }
    } else if (ev.type === 'message_delta') {
      const reason = ev.delta?.stop_reason
      if (reason === 'tool_use') stopReason = 'toolUse'
      else if (reason === 'max_tokens') stopReason = 'length'
      else if (reason === 'end_turn') stopReason = 'end'
    }
  }
  if (!sawEvent) throw new Error('Provider returned an empty stream')
  yield { type: 'done', stop: stopReason }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible chat completions
// ---------------------------------------------------------------------------

interface ToolCallBuf {
  id: string
  name: string
  args: string
}

async function* streamOpenAI(req: ClientRequest): AsyncGenerator<StreamEvent> {
  const body: Record<string, unknown> = {
    model: req.model,
    stream: true,
    messages: toOpenAIMessages(req.system, req.messages)
  }
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema }
    }))
  }
  // Only sent when non-default: older/reasoning-less models reject the field.
  if (req.reasoningEffort && req.reasoningEffort !== 'medium') {
    body.reasoning_effort = req.reasoningEffort
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (req.apiKey) headers.authorization = `Bearer ${req.apiKey}`

  const response = await fetch(`${req.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: req.signal
  })
  if (!response.ok) throw await providerError(response)

  const toolBufs = new Map<number, ToolCallBuf>()
  let finish: 'end' | 'toolUse' | 'length' | 'other' = 'other'
  let sawFinish = false
  let sawText = false

  for await (const data of sseLines(response, req.signal)) {
    if (!data || data === '[DONE]') break
    let ev: Record<string, any>
    try {
      ev = JSON.parse(data)
    } catch {
      continue
    }
    if (ev.error) throw new Error(`OpenAI stream error: ${JSON.stringify(ev.error).slice(0, 400)}`)
    const choice = ev.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? {}
    if (typeof delta.content === 'string' && delta.content) {
      sawText = true
      yield { type: 'text', delta: delta.content }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0
        const buf = toolBufs.get(idx) ?? { id: '', name: '', args: '' }
        if (tc.id) buf.id = tc.id
        if (tc.function?.name) buf.name += tc.function.name
        if (typeof tc.function?.arguments === 'string') buf.args += tc.function.arguments
        toolBufs.set(idx, buf)
      }
    }
    if (choice.finish_reason) {
      sawFinish = true
      const reason = choice.finish_reason
      if (reason === 'tool_calls') finish = 'toolUse'
      else if (reason === 'length') finish = 'length'
      else finish = 'end'
      if (reason === 'tool_calls') {
        const ids = [...toolBufs.entries()].sort((a, b) => a[0] - b[0])
        for (const [, buf] of ids) {
          if (!buf.name) continue
          yield {
            type: 'toolUse',
            id: buf.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            name: buf.name,
            inputJSON: buf.args || '{}'
          }
        }
        toolBufs.clear()
      }
    }
  }
  if (!sawFinish && toolBufs.size) {
    // Stream ended without a finish chunk — flush whatever calls were buffered.
    const ids = [...toolBufs.entries()].sort((a, b) => a[0] - b[0])
    for (const [, buf] of ids) {
      if (!buf.name) continue
      yield {
        type: 'toolUse',
        id: buf.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        name: buf.name,
        inputJSON: buf.args || '{}'
      }
    }
    finish = 'toolUse'
  }
  if (!sawFinish && !sawText && !toolBufs.size) throw new Error('Provider returned an empty stream')
  yield { type: 'done', stop: finish }
}

// ---------------------------------------------------------------------------

export async function* streamAgent(req: ClientRequest): AsyncGenerator<StreamEvent> {
  if (req.provider === 'anthropic') yield* streamAnthropic(req)
  else yield* streamOpenAI(req)
}
