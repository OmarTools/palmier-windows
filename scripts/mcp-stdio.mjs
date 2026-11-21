/**
 * MCP stdio ⇄ streamable-HTTP bridge for Palmier Pro.
 *
 * Some MCP clients (Claude Desktop, Cursor, Windsurf, Cline, …) only speak the
 * stdio transport. This forwards newline-delimited JSON-RPC from stdin to the
 * running app's HTTP endpoint and writes each response back to stdout:
 *
 *   node scripts/mcp-stdio.mjs
 *   PALMIER_MCP_URL=http://127.0.0.1:19789/mcp node scripts/mcp-stdio.mjs
 *
 * Behavior when the app is NOT running: the bridge stays alive and answers every
 * request with a JSON-RPC error that says how to start Palmier — so the client's
 * connection survives and the first call after the app boots succeeds.
 *
 * PALMIER_MCP_DEBUG=1 logs traffic to stderr (stdout stays pure JSON-RPC).
 */
const ENDPOINT = process.env.PALMIER_MCP_URL || 'http://127.0.0.1:19789/mcp'
const DEBUG = process.env.PALMIER_MCP_DEBUG === '1'

let sessionId = null

const log = (...args) => { if (DEBUG) console.error('[palmier-bridge]', ...args) }
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')

/** POST one JSON-RPC message (or batch) to the app, tracking the MCP session id. */
async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch(ENDPOINT, { method: 'POST', headers, body: JSON.stringify(body) })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 400)}`)
  if (!text.trim()) return null // 202 — notification, nothing to answer
  if (text.includes('data:')) { // single SSE frame (server falls back to this shape)
    const payload = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

const idsOf = (msg) =>
  (Array.isArray(msg) ? msg : [msg]).map((m) => m?.id).filter((id) => id !== undefined && id !== null)

/** Forward one stdin line; never throw — a dead app must not kill the client's bridge. */
async function forward(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }
  let out
  try {
    out = await post(msg)
  } catch (err) {
    const hint =
      `Palmier Pro MCP unreachable at ${ENDPOINT} (${err.message}). ` +
      'Start the app first (npm run dev, or npm run build && npm start) and retry.'
    log('unreachable:', err.message)
    const ids = idsOf(msg)
    if (!ids.length) return
    out = Array.isArray(msg) ? ids.map((id) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: hint } }))
      : { jsonrpc: '2.0', id: ids[0], error: { code: -32000, message: hint } }
  }
  if (out) write(out)
}

// Messages are serialized so `initialize` always lands before the calls that
// depend on the session id it establishes.
let queue = Promise.resolve()
const enqueue = (line) => { queue = queue.then(() => forward(line)).catch((err) => log('forward failed:', err)) }

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (line) enqueue(line)
  }
})
// No explicit exit: calling process.exit() from the stdin teardown races libuv's
// handle closing on Windows (assert in src\win\async.c). The loop drains — pending
// fetches keep it alive, an open stdin keeps it alive — and exits naturally at 0.
process.stdin.on('end', () => {
  const rest = buf.trim()
  if (rest) enqueue(rest)
})
process.stdin.on('error', () => { process.exitCode = 1 })
