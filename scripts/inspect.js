/**
 * Renders composited timeline frames via inspect_timeline and saves each one as a
 * PNG on disk (the MCP response carries them as base64 image blocks, which the
 * batch caller would otherwise discard).
 *
 *   node scripts/inspect.js <startFrame> [endFrame] [maxFrames] [outPrefix]
 */
const fs = require('fs')
const path = require('path')

const OUTDIR = 'C:/Users/aottw/AppData/Local/Temp/opencode/frames'
fs.mkdirSync(OUTDIR, { recursive: true })

const startFrame = Number(process.argv[2] || 0)
const endFrame = process.argv[3] ? Number(process.argv[3]) : undefined
const maxFrames = process.argv[4] ? Number(process.argv[4]) : undefined
const prefix = process.argv[5] || 'f'

let sid = null
const URL = 'http://127.0.0.1:19789/mcp'
async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(URL, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id'); if (s) sid = s
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  const payload = text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('')
  return payload ? JSON.parse(payload) : (text.trim() ? JSON.parse(text) : null)
}

;(async () => {
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'inspect', version: '1' } } })
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  const args = { startFrame }
  if (endFrame !== undefined) args.endFrame = endFrame
  if (maxFrames !== undefined) args.maxFrames = maxFrames
  const r = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inspect_timeline', arguments: args } })
  const items = r?.result?.content || []
  let n = 0
  for (const it of items) {
    if (it.type === 'image') {
      const p = path.join(OUTDIR, `${prefix}-${n}.png`)
      fs.writeFileSync(p, Buffer.from(it.data, 'base64'))
      console.log(`WROTE ${p}  (${(it.data.length * 0.75 / 1024).toFixed(0)} KB)`)
      n++
    } else if (it.type === 'text') {
      console.log('TEXT:', it.text.slice(0, 2000))
    }
  }
  if (!n) console.log('no image blocks; raw keys:', JSON.stringify(items.map(i => Object.keys(i))))
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1 })
