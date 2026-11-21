/**
 * Agent client tests — SSE parsing + conversation conversion for both provider
 * dialects, using a mocked `fetch`. These are the exact wire formats the
 * real streaming loop consumes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { streamAgent } from './client'
import type { ClientRequest, StreamEvent } from './client'
import type { AgentMessage } from '@shared/agent'

function sseResponse(payload: string): Response {
  return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function collect(gen: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

const TOOLS = [
  { name: 'get_timeline', description: 'read', inputSchema: { type: 'object', properties: {} } },
  { name: 'split_clips', description: 'split', inputSchema: { type: 'object', properties: {} } }
]

function baseRequest(overrides: Partial<ClientRequest> = {}): ClientRequest {
  return {
    provider: 'openai',
    model: 'test-model',
    baseUrl: 'http://provider.test/v1',
    apiKey: 'k',
    system: '# Core model\ninstructions',
    reasoningEffort: 'medium',
    tools: TOOLS,
    messages: [],
    signal: new AbortController().signal,
    ...overrides
  }
}

const MESSAGES: AgentMessage[] = [
  { id: 'm1', role: 'user', blocks: [{ kind: 'text', text: 'split the first clip' }], createdAt: 1 },
  {
    id: 'm2',
    role: 'assistant',
    blocks: [
      { kind: 'text', text: 'On it.' },
      { kind: 'toolUse', id: 'call_1', name: 'split_clips', inputJSON: '{"atFrame":12}' }
    ],
    createdAt: 2
  },
  {
    id: 'm3',
    role: 'user',
    blocks: [{ kind: 'toolResult', toolUseId: 'call_1', text: '{"ok":true}', isError: false }],
    createdAt: 3
  }
]

describe('streamAgent / anthropic', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('parses text deltas, tool_use blocks and stop_reason from SSE', async () => {
    const payload = [
      'event: message_start',
      'data: {"type":"message_start"}',
      '',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}',
      '',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there"}}',
      '',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_9","name":"get_timeline"}}',
      '',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"read"}}',
      '',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"All\\":false}"}}',
      '',
      'data: {"type":"content_block_stop","index":1}',
      '',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
      '',
      'data: {"type":"message_stop"}',
      ''
    ].join('\n')
    fetchMock.mockResolvedValue(sseResponse(payload))

    const events = await collect(
      streamAgent(baseRequest({ provider: 'anthropic', baseUrl: 'http://provider.test' }))
    )

    expect(events[0]).toEqual({ type: 'text', delta: 'Hello ' })
    expect(events[1]).toEqual({ type: 'text', delta: 'there' })
    expect(events[2]).toEqual({ type: 'toolUse', id: 'tu_9', name: 'get_timeline', inputJSON: '{"readAll":false}' })
    expect(events[events.length - 1]).toEqual({ type: 'done', stop: 'toolUse' })

    // Request shape: anthropic wire format.
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('http://provider.test/v1/messages')
    const body = JSON.parse(String(init.body))
    expect(body.system).toContain('# Core model')
    expect(body.tools.map((t: any) => t.name)).toEqual(['get_timeline', 'split_clips'])
    expect(body.tools[0].input_schema).toBeDefined()
    expect(body.stream).toBe(true)
    expect(init.headers['x-api-key']).toBe('k')
  })

  it('rejects non-200 responses with the provider message', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), { status: 401 })
    )
    await expect(
      collect(streamAgent(baseRequest({ provider: 'anthropic', baseUrl: 'http://provider.test' })))
    ).rejects.toThrow(/401.*invalid x-api-key/)
  })
})

describe('streamAgent / openai-compatible', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('accumulates tool_call fragments split across chunks and converts the conversation', async () => {
    const payload = [
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"split_cli","arguments":""}}]}}]}',
      '',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"ps","arguments":"{\\"atFra"}}]}}]}',
      '',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"me\\":30}"}}]}}]}',
      '',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
      ''
    ].join('\n')
    fetchMock.mockResolvedValue(sseResponse(payload))

    const events = await collect(
      streamAgent(baseRequest({ messages: MESSAGES, reasoningEffort: 'high' }))
    )

    expect(events[0]).toEqual({
      type: 'toolUse',
      id: 'call_a',
      name: 'split_clips',
      inputJSON: '{"atFrame":30}'
    })
    expect(events[events.length - 1]).toEqual({ type: 'done', stop: 'toolUse' })

    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('http://provider.test/v1/chat/completions')
    expect(init.headers.authorization).toBe('Bearer k')
    const body = JSON.parse(String(init.body))
    expect(body.reasoning_effort).toBe('high')
    expect(body.tools[0].function.name).toBe('get_timeline')
    // Conversation: system first, then user text, assistant tool_calls, role:tool result.
    const roles = body.messages.map((m: any) => m.role)
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(body.messages[2].tool_calls[0]).toEqual({
      id: 'call_1',
      type: 'function',
      function: { name: 'split_clips', arguments: '{"atFrame":12}' }
    })
    expect(body.messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' })
    // Assistant text goes back as content alongside tool_calls.
    expect(body.messages[2].content).toBe('On it.')
  })

  it('does not send reasoning_effort at the default effort', async () => {
    fetchMock.mockResolvedValue(
      sseResponse('data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n')
    )
    await collect(streamAgent(baseRequest({ messages: [] })))
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body))
    expect(body.reasoning_effort).toBeUndefined()
  })

  it('streams plain text answers', async () => {
    fetchMock.mockResolvedValue(
      sseResponse(
        [
          'data: {"choices":[{"index":0,"delta":{"content":"Part one "}}]}',
          '',
          'data: {"choices":[{"index":0,"delta":{"content":"part two."}}]}',
          '',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          '',
          'data: [DONE]',
          ''
        ].join('\n')
      )
    )
    const events = await collect(streamAgent(baseRequest({ messages: [] })))
    expect(events).toEqual([
      { type: 'text', delta: 'Part one ' },
      { type: 'text', delta: 'part two.' },
      { type: 'done', stop: 'end' }
    ])
  })
})
