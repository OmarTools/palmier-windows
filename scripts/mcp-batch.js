/**
 * Batch MCP caller: runs several Palmier tool calls in sequence against the
 * running app and prints each result as readable UTF-8 (avoids the PowerShell
 * quoting + codepage problems of `call.mjs` on Windows).
 *
 *   node scripts/mcp-batch.js ops.json
 *
 * ops.json: [ { "tool": "add_clips", "args": { ... } }, ... ]
 * A result beginning with "!!" in the printed block marks a failed call.
 */
const fs = require('fs')

const opsPath = process.argv[2]
if (!opsPath) { console.error('usage: node scripts/mcp-batch.js <ops.json>'); process.exit(1) }
const ops = JSON.parse(fs.readFileSync(opsPath, 'utf8'))

let sid = null
const URL = 'http://127.0.0.1:19789/mcp'

async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(URL, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id')
  if (s) sid = s
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  const payload = text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('')
  return payload ? JSON.parse(payload) : JSON.parse(text)
}

;(async () => {
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'batch', version: '1' } } })
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

  let failed = 0
  for (let i = 0; i < ops.length; i++) {
    const { tool, args } = ops[i]
    let label = tool
    try {
      const r = await post({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: tool, arguments: args || {} } })
      const txt = r?.result?.content?.find(c => c.type === 'text')?.text ?? JSON.stringify(r)
      const bad = r?.result?.isError === true
      if (bad) failed++
      console.log(`\n### [${i + 1}/${ops.length}] ${tool} ${bad ? '!! FAILED' : ''}`)
      console.log(txt.length > 6000 ? txt.slice(0, 6000) + `\n...[${txt.length - 6000} more chars]` : txt)
    } catch (e) {
      failed++
      console.log(`\n### [${i + 1}/${ops.length}] ${tool} !! THREW\n${e.message}`)
    }
  }
  console.log(`\n--- ${ops.length - failed}/${ops.length} succeeded ---`)
  process.exitCode = failed ? 1 : 0
})().catch(e => { console.error('FATAL', e.message); process.exitCode = 1 })
