/**
 * Proves the stdio bridge end to end (the app must be running):
 *
 *   node scripts/stdio-smoke.mjs
 *
 * Pipes initialize → notifications/initialized → tools/list through
 * scripts/mcp-stdio.mjs and asserts the handshake, the swallowed notification
 * and the full 50-tool catalog come back on stdout.
 *
 * No process.exit(): tearing libuv down under a pending stdout write asserts
 * on Windows (`UV_HANDLE_CLOSING`, exit 0xC0000409).
 */
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import path from 'path'

const bridge = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.mjs')

const messages = [
  {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-smoke', version: '1' } }
  },
  { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' }
]
const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n'

const run = spawnSync(process.execPath, [bridge], {
  input, encoding: 'utf8', timeout: 60_000, windowsHide: true
})
const fail = (msg) => {
  const e = new Error(msg)
  e.aux = run.stderr?.trim()
  throw e
}

try {
  if (run.error) fail(`bridge spawn failed: ${run.error.message}`)
  if (run.status !== 0) fail(`bridge exited ${run.status}`)

  const lines = (run.stdout || '').split(/\r?\n/).filter(Boolean)
  if (lines.length !== 2) fail(`expected 2 stdout lines (notification answered with nothing), got ${lines.length}`)

  const parsed = lines.map((l, i) => {
    try { return JSON.parse(l) } catch { fail(`line ${i + 1} is not JSON: ${l.slice(0, 120)}`) }
  })
  const init = parsed.find((m) => m.id === 1)
  const list = parsed.find((m) => m.id === 2)
  if (init?.error) fail(`initialize error: ${init.error.message}`)
  if (init?.result?.serverInfo?.name !== 'palmier-pro') fail(`serverInfo: ${JSON.stringify(init?.result?.serverInfo)}`)
  if (list?.error) fail(`tools/list error: ${list.error.message}`)
  const count = list?.result?.tools?.length
  if (count !== 50) fail(`expected 50 tools, got ${count}`)

  console.log(`✓ stdio bridge: initialize ok, notification swallowed, ${count} tools round-trip`)
} catch (e) {
  console.error(`✗ ${e.message}`)
  if (e.aux) console.error(e.aux)
  process.exitCode = 1
}
