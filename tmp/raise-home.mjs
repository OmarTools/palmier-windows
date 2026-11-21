// Dev aid (#12): put the Home window in front using the app's own logic — open the most
// recent project (the editor comes forward, see `reconcileWindow`) and close it again
// (Home comes back) — so CDP can photograph it. Also a live check of that round trip.
//   node tmp/raise-home.mjs
let sessionId = null
let seq = 0

async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch('http://127.0.0.1:19789/mcp', { method: 'POST', headers, body: JSON.stringify(body) })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  if (text.includes('data:')) {
    const payload = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

async function call(name, args) {
  const r = await post({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } })
  const text = r?.result?.content?.[0]?.text ?? JSON.stringify(r)
  return { isError: !!r?.result?.isError, text }
}

await post({ jsonrpc: '2.0', id: ++seq, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raise-home', version: '1' } } })
await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

const list = await call('manage_project', { action: 'list' })
let parsed = null
try { parsed = JSON.parse(list.text) } catch { /* the tool may answer with prose */ }
const entries = parsed?.projects ?? parsed?.entries ?? []
if (!entries.length) { console.error(`no projects in list: ${list.text.slice(0, 300)}`); process.exit(1) }

const first = entries[0]
const mode = process.argv[2] || 'both'
const sel = first.path ? { path: first.path } : first.name ? { name: first.name } : { id: first.id }
if (mode === 'list') {
  console.log(JSON.stringify(entries.slice(0, 3), null, 1))
  process.exit(0)
}
const opened = await call('manage_project', { action: 'open', ...sel })
console.log(`open:  ${opened.isError ? 'FAIL ' : 'ok'} ${(opened.text || '').slice(0, 120)}`)
if (mode === 'open') process.exit(0)

const closed = await call('manage_project', { action: 'close' })
console.log(`close: ${closed.isError ? 'FAIL ' : 'ok'} ${(closed.text || '').slice(0, 120)}`)
