import fs from 'node:fs'
const url = 'http://127.0.0.1:19789/mcp'
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
async function post(body, sid) {
  const h = { ...headers }
  if (sid) h['mcp-session-id'] = sid
  const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) })
  const text = await r.text()
  const sid2 = r.headers.get('mcp-session-id')
  let json = null
  if (text.trimStart().startsWith('{')) json = JSON.parse(text)
  else {
    const line = text.split(/\r?\n/).find(l => l.startsWith('data:'))
    if (line) json = JSON.parse(line.slice(5).trim())
  }
  return { json, sid: sid2 || sid, status: r.status }
}
const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'audit', version: '1' } } })
console.log('init', init.status, init.json?.result?.serverInfo)
const sid = init.sid
await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid)
const res = await post({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'palmier://tools' } }, sid)
const contents = res.json?.result?.contents || []
const text = contents[0]?.text || ''
const data = JSON.parse(text)
const tools = data.tools || data
fs.writeFileSync('tmp/tools-port.json', JSON.stringify(tools, null, 2))
console.log('tools', tools.length, 'names:', tools.map(t => t.name).join(','))
