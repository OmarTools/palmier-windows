/** Read-only state probe: what does the running app's document actually hold right now? */
const BASE = 'http://127.0.0.1:19789/mcp'
let sessionId = null
let seq = 0

function parseBody(text) {
  if (!text) return null
  if (text.startsWith('event:') || text.includes('\ndata:') || text.startsWith('data:')) {
    const lines = text.split(/\r?\n/)
    const payload = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

async function rpc(method, params = {}, notification = false) {
  const body = notification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: ++seq, method, params }
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch(BASE, { method: 'POST', headers, body: JSON.stringify(body) })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (notification) return null
  const parsed = parseBody(text)
  if (parsed?.error) throw new Error(`${method}: ${JSON.stringify(parsed.error)}`)
  return parsed?.result
}

const init = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'state-probe', version: '0.0.1' }
})
console.log('server:', JSON.stringify(init?.serverInfo))
await rpc('notifications/initialized', {}, true)

const res = await rpc('tools/call', { name: 'get_timeline', arguments: {} })
const text = res?.content?.find((c) => c.type === 'text')?.text ?? '{}'
const doc = JSON.parse(text)
const clips = (doc.tracks ?? []).flatMap((t) => t.clips ?? [])
console.log(JSON.stringify({
  timeline: doc.timelineId ?? doc.id ?? null,
  tracks: (doc.tracks ?? []).length,
  trackLabels: (doc.tracks ?? []).map((t) => `${t.name ?? t.type}(${(t.clips ?? []).length})`),
  clips: clips.length,
  textClips: clips.filter((c) => c.type === 'text' || c.mediaType === 'text').map((c) => `${c.id}@${c.startFrame}`)
}, null, 1))
