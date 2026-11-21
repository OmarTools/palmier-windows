// Read-only: does the RUNNING main process carry the new animation preset enum?
// Streamable-HTTP MCP: initialize (capture session header) -> notifications/initialized -> tools/list.
const H = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const init = await fetch('http://127.0.0.1:19789/mcp', {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } })
})
const sid = init.headers.get('mcp-session-id')
await init.text()
const h2 = { ...H, ...(sid ? { 'mcp-session-id': sid } : {}) }
await fetch('http://127.0.0.1:19789/mcp', {
  method: 'POST',
  headers: h2,
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
}).then((r) => r.text()).catch(() => {})
const lr = await fetch('http://127.0.0.1:19789/mcp', {
  method: 'POST',
  headers: h2,
  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
})
let body = await lr.text()
if (body.startsWith('event:')) {
  const dataLine = body.split('\n').find((l) => l.startsWith('data:'))
  body = dataLine ? dataLine.slice(5).trim() : body
}
const j = JSON.parse(body)
const tools = j.result?.tools ?? []
const t = tools.find((x) => x.name === 'add_captions')
const anim = t?.inputSchema?.properties?.animation ?? {}
const enumList = anim.enum ?? []
console.log('tools:', tools.length, '| add_captions found:', !!t)
console.log(enumList.includes('wordSpin') ? 'MAIN LIVE: wordSpin in add_captions enum (' + enumList.length + ' values)' : 'MAIN STALE: ' + JSON.stringify(enumList))
// Never process.exit() here: tearing libuv down under pending stdout writes trips the
// UV_HANDLE_CLOSING assertion (exit -1073704091). Set the code; let the loop drain.
process.exitCode = enumList.includes('wordSpin') ? 0 : 2
