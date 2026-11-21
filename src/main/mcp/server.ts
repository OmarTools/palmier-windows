/**
 * MCP HTTP server — port of `Sources/PalmierPro/Agent/MCP/MCPHTTPServer.swift`.
 *
 * Transport: Streamable HTTP at http://127.0.0.1:19789/mcp
 *   POST  → JSON-RPC request/response (initialize, tools/list, tools/call, ping, resources/*)
 *   GET   → SSE stream carrying server → client notifications
 *   Session id travels in the `mcp-session-id` header; unknown id ⇒ 404 so the client re-initializes.
 */
import http from 'http'
import { AddressInfo } from 'net'
import { TOOL_DEFINITIONS } from './tools'
import { executeTool, SERVER_INSTRUCTIONS } from './executor'

const PORT = 19789
const SESSION_IDLE_LIMIT_MS = 3600_000
const SESSION_COUNT_LIMIT = 32

interface Session {
  id: string
  lastUsed: number
  toolListAnnounced: boolean
  openStreams: Set<http.ServerResponse>
  clientInfo?: { name?: string; version?: string }
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: any
}

export class MCPServer {
  private server: http.Server | null = null
  private sessions = new Map<string, Session>()
  private counter = 0
  get port(): number { return PORT }
  /** Settings ▸ Agent ▸ Integrations — whether *this* instance's listener is up. */
  get isRunning(): boolean { return this.server !== null }

  start(): Promise<void> {
    if (this.server) return Promise.resolve()
    this.server = http.createServer((req, res) => this.handle(req, res))
    return new Promise((resolve, reject) => {
      this.server!.on('error', (err: any) => {
        if (err?.code === 'EADDRINUSE') {
          // Another instance already owns the port — MCP is still reachable through it.
          console.warn(`[mcp] port ${PORT} in use; server not started`)
          this.server = null
          resolve()
        } else reject(err)
      })
      this.server!.listen(PORT, '127.0.0.1', () => {
        console.log(`[mcp] listening on http://127.0.0.1:${PORT}/mcp`)
        resolve()
      })
    })
  }

  stop(): void {
    for (const s of this.sessions.values()) for (const stream of s.openStreams) stream.end()
    this.sessions.clear()
    this.server?.close()
    this.server = null
  }

  // -------------------------------------------------------------------------

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
    const origin = req.headers.origin

    // CORS — MCP clients in browsers need preflight to pass.
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Headers', 'content-type, mcp-session-id, mcp-protocol-version, accept, authorization')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
      res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id')
      res.setHeader('Access-Control-Max-Age', '600')
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end()
      return
    }

    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ resource: `http://127.0.0.1:${PORT}` }))
      return
    }

    if (url.pathname !== '/mcp' && url.pathname !== '/') {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found')
      return
    }

    if (req.method === 'GET') {
      this.attachStream(req, res)
      return
    }

    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'] as string | undefined
      if (sid && this.sessions.has(sid)) this.closeSession(sid)
      res.writeHead(204).end()
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }

    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      let message: JsonRpcMessage | JsonRpcMessage[]
      try {
        message = JSON.parse(body)
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
        return
      }
      const isArray = Array.isArray(message)
      const messages = isArray ? (message as JsonRpcMessage[]) : [message as JsonRpcMessage]

      const headerSid = req.headers['mcp-session-id'] as string | undefined
      let session = headerSid ? this.sessions.get(headerSid) : undefined

      const isInitialize = messages.some((m) => m.method === 'initialize')
      if (!session && !isInitialize && headerSid) {
        // Per spec: unknown session ⇒ 404 so the client re-initializes.
        res.writeHead(404, { 'Content-Type': 'text/plain', 'mcp-session-id': headerSid }).end('')
        return
      }
      if (!session) {
        session = this.createSession()
      } else {
        session.lastUsed = Date.now()
      }

      const responses: any[] = []
      Promise.all(messages.map((m) => this.dispatch(m, session))).then((outs) => {
        const done = outs.filter((o) => o !== undefined)
        const payload = done.length ? (isArray ? done : done[0]) : null
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'mcp-session-id': session!.id,
          'Cache-Control': 'no-cache'
        }
        if (res.writableEnded) return
        if (payload === null) {
          res.writeHead(202, headers).end()
        } else {
          res.writeHead(200, headers).end(JSON.stringify(payload))
        }
      }).catch((err_) => {
        if (res.writableEnded) return
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: (err_ as Error).message } })
        )
      })
      this.pruneIdleSessions()
    })
  }

  private attachStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    const sid = req.headers['mcp-session-id'] as string | undefined
    const session = sid ? this.sessions.get(sid) : undefined
    if (!session) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('')
      return
    }
    session.lastUsed = Date.now()
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
      'Cache-Control': 'no-cache',
      'mcp-session-id': session.id
    })
    res.write(': connected\n\n')
    session.openStreams.add(res)
    req.on('close', () => session.openStreams.delete(res))

    if (!session.toolListAnnounced) {
      session.toolListAnnounced = true
      this.notify(session, { jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} })
    }
  }

  private notify(session: Session, message: JsonRpcMessage): void {
    const data = `data: ${JSON.stringify(message)}\n\n`
    for (const stream of session.openStreams) {
      try { stream.write(data) } catch { session.openStreams.delete(stream) }
    }
  }

  private createSession(): Session {
    if (this.sessions.size >= SESSION_COUNT_LIMIT) {
      // evict least-recently-used
      let oldest: Session | null = null
      for (const s of this.sessions.values()) if (!oldest || s.lastUsed < oldest.lastUsed) oldest = s
      if (oldest) this.closeSession(oldest.id)
    }
    const session: Session = {
      id: `mcp-${Date.now().toString(36)}-${(++this.counter).toString(36)}`,
      lastUsed: Date.now(),
      toolListAnnounced: false,
      openStreams: new Set()
    }
    this.sessions.set(session.id, session)
    return session
  }

  private closeSession(id: string): void {
    const s = this.sessions.get(id)
    if (!s) return
    for (const stream of s.openStreams) { try { stream.end() } catch { /* ignore */ } }
    this.sessions.delete(id)
  }

  private pruneIdleSessions(): void {
    const now = Date.now()
    for (const [id, s] of this.sessions) {
      if (now - s.lastUsed > SESSION_IDLE_LIMIT_MS) this.closeSession(id)
    }
  }

  // -------------------------------------------------------------------------

  private async dispatch(m: JsonRpcMessage, session: Session): Promise<any> {
    const id = m.id ?? null
    const isNotification = m.id === undefined || m.id === null

    try {
      switch (m.method) {
        case 'initialize': {
          const requested = m.params?.protocolVersion
          session.clientInfo = m.params?.clientInfo
          return {
            jsonrpc: '2.0', id,
            result: {
              protocolVersion: typeof requested === 'string' ? requested : '2025-06-18',
              capabilities: {
                resources: { subscribe: false, listChanged: false },
                tools: { listChanged: true }
              },
              serverInfo: { name: 'palmier-pro', version: '1.0.0' },
              instructions: SERVER_INSTRUCTIONS
            }
          }
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
        case 'notifications/roots/list_changed':
          return undefined
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} }
        case 'tools/list':
          return {
            jsonrpc: '2.0', id,
            result: {
              tools: TOOL_DEFINITIONS.map((t) => ({
                name: t.name, description: t.description, inputSchema: t.inputSchema
              }))
            }
          }
        case 'tools/call': {
          const name = String(m.params?.name ?? '')
          const args = (m.params?.arguments ?? {}) as Record<string, unknown>
          const started = Date.now()
          console.log(`[mcp] → ${name}`)
          const result = await executeTool(name, args)
          console.log(`[mcp] ← ${name} ${Date.now() - started}ms${result.isError ? ' ERROR' : ''}`)
          return {
            jsonrpc: '2.0', id,
            result: {
              content: [{ type: 'text', text: result.text }],
              ...(result.isError ? { isError: true } : {}),
              ...(result.structuredContent ? { structuredContent: result.structuredContent } : {})
            }
          }
        }
        case 'resources/list':
          return {
            jsonrpc: '2.0', id,
            result: {
              resources: [
                { uri: 'palmier://tools', name: 'Every tool\'s JSON Schema (name, description, inputSchema) — read this instead of guessing argument shapes', mimeType: 'application/json' },
                { uri: 'palmier://tools/all', name: 'Alias of palmier://tools', mimeType: 'application/json' },
                { uri: 'palmier://models/video', name: 'Available video generation models', mimeType: 'application/json' },
                { uri: 'palmier://models/image', name: 'Available image generation models', mimeType: 'application/json' }
              ]
            }
          }
        case 'resources/read': {
          const uri = String(m.params?.uri ?? '')
          const toolSchema = (name: string): string | null => {
            const def = TOOL_DEFINITIONS.find((t) => t.name === name)
            return def ? JSON.stringify({ name: def.name, description: def.description, inputSchema: def.inputSchema }, null, 2) : null
          }
          let text: string | null = null
          if (uri === 'palmier://tools' || uri === 'palmier://tools/all') {
            text = JSON.stringify(
              { toolCount: TOOL_DEFINITIONS.length, tools: TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) },
              null, 2)
          } else if (uri.startsWith('palmier://tools/')) {
            text = toolSchema(uri.slice('palmier://tools/'.length))
          } else if (uri === 'palmier://models/video' || uri === 'palmier://models/image') {
            text = JSON.stringify({ models: [], loaded: false, reason: 'AI generation providers are not configured on this Windows build yet.' })
          }
          if (text === null) {
            return {
              jsonrpc: '2.0', id,
              error: { code: -32002, message: `Unknown resource: ${uri}. resources/list shows what this server exposes (palmier://tools carries every tool's JSON Schema).` }
            }
          }
          return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text }] } }
        }
        case 'prompts/list':
          return { jsonrpc: '2.0', id, result: { prompts: [] } }
        default:
          if (isNotification) return undefined
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${m.method}` } }
      }
    } catch (err) {
      if (isNotification) return undefined
      return {
        jsonrpc: '2.0', id,
        error: { code: -32603, message: (err as Error).message }
      }
    }
  }
}

export const mcpServer = new MCPServer()
