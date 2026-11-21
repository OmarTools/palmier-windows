/** Focused repro for the `inspect_color` stall: pings the server between steps. */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const BASE = 'http://127.0.0.1:19789/mcp'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURE = path.join(ROOT, 'tmp', 'smoke.mp4')

let sessionId = null
let seq = 0

async function post(body, timeoutMs = 30000) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (sessionId) headers['mcp-session-id'] = sessionId
    const res = await fetch(BASE, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal })
    const sid = res.headers.get('mcp-session-id')
    if (sid) sessionId = sid
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
    if (!text.trim()) return null
    if (text.startsWith('data:') || text.includes('\ndata:')) {
      const payload = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
      return payload ? JSON.parse(payload) : null
    }
    return JSON.parse(text)
  } finally {
    clearTimeout(t)
  }
}

const rpc = (method, params = {}) => post({ jsonrpc: '2.0', id: ++seq, method, params })

async function ping(label) {
  const t0 = Date.now()
  try {
    await rpc('ping')
    console.log(`  ping(${label}) ${Date.now() - t0}ms`)
    return true
  } catch (e) {
    console.log(`  ping(${label}) FAILED after ${Date.now() - t0}ms: ${e.message}`)
    return false
  }
}

async function call(name, args = {}, timeoutMs = 30000) {
  const t0 = Date.now()
  const msg = await post({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }, timeoutMs)
  if (msg?.error) {
    console.log(`\n▶ ${name}  (${Date.now() - t0}ms) RPC ERROR`)
    console.log(`  ${JSON.stringify(msg.error).slice(0, 500)}`)
    await ping('after ' + name)
    return ''
  }
  const result = msg?.result
  const text = result?.content?.find((c) => c.type === 'text')?.text ?? JSON.stringify(msg)
  console.log(`\n▶ ${name}  (${Date.now() - t0}ms)${result?.isError ? ' ERROR' : ''}`)
  console.log(`  ${text.replace(/\n\s*/g, ' ').slice(0, 500)}`)
  await ping('after ' + name)
  return text
}

async function main() {
  if (!fs.existsSync(FIXTURE)) throw new Error('run scripts/make-fixture.mjs first')
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'probe', version: '0.0.1' }
  })
  console.log('init:', JSON.stringify(init?.result?.serverInfo), 'session', sessionId)
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  await ping('startup')

  const created = await call('manage_project', { action: 'create', name: `Probe ${Date.now()}` })
  const imported = await call('import_media', { source: { path: FIXTURE } })
  const mediaRef = JSON.parse(imported).mediaRef
  await call('add_clips', { entries: [{ mediaRef, startFrame: 0, source: [0, 3] }] })
  const tl = JSON.parse(await call('get_timeline', {}))
  const clipId = tl.tracks?.[0]?.clips?.[0]?.clipId
  console.log('clipId:', clipId, '| project:', JSON.parse(created).name)

  console.log('\n—— inspect_color ————————————————————————')
  await call('inspect_color', { clipId, atFrame: 15 }, 40000)

  console.log('\nprobe done')
}

main().catch((e) => {
  console.error('\nprobe failed:', e)
  process.exitCode = 1
})
