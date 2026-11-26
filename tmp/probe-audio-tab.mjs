/** Focused audio-source-tab probe: create a scratch, import a wav, open its tab and
 *  report the element's readiness/seek behaviour over time. Deletes the scratch. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIX = path.join(ROOT, 'tmp', 'tabs-probe')
const STORAGE = 'C:/Users/aottw/Documents/Palmier Pro'
const MCP = 'http://127.0.0.1:19789/mcp'
const AUDIO = path.join(FIX, 'tabs-audio.wav')
fs.mkdirSync(FIX, { recursive: true })
if (!fs.existsSync(AUDIO)) {
  spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '2', '-y', AUDIO])
}

let sid = null
let seq = 0
async function rpc(method, params, { notification = false } = {}) {
  const body = { jsonrpc: '2.0', method, params }
  if (!notification) body.id = ++seq
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(MCP, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id'); if (s) sid = s
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  const head = text.trimStart()
  if (head.startsWith('data:') || head.startsWith('event:')) {
    const payload = head.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args })
  const text = (r?.result?.content ?? []).find((c) => c.type === 'text')?.text ?? ''
  let payload = null
  try { payload = JSON.parse(text) } catch { /* not json */ }
  return { isError: r?.result?.isError === true, text, payload }
}

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
const ws = new WebSocket(t.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }) })
let id = 0
const pend = new Map()
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result) } })
const cdp = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pend.set(n, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: n, method, params })) })
const ev = async (e) => { const r = await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const S = 'window.__palmierStore'

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'audio-probe', version: '1' } })
await rpc('notifications/initialized', {}, { notification: true })

const scratch = `Audio Probe ${Date.now()}`
console.log('create:', (await call('manage_project', { action: 'create', name: scratch })).text.slice(0, 120))
await call('set_project_settings', { width: 640, height: 360, fps: 30 })
const imp = await call('import_media', { source: { path: AUDIO }, name: 'Probe Audio' })
console.log('import:', imp.text.slice(0, 200))
await sleep(600)
const entry = (await ev(`${S}.getState().snapshot.manifest.entries.map((e) => ({ id: e.id, name: e.name, type: e.type, duration: e.duration }))`)).find((e) => e.name === 'Probe Audio')
console.log('entry:', entry)
await ev(`${S}.getState().openPreviewTab(${JSON.stringify(entry.id)})`)
for (let i = 0; i < 15; i++) {
  const v = await ev(`(() => {
    const a = document.querySelector('.preview-media-frame-audio audio')
    const f = document.querySelector('.preview-media-frame-audio')
    return { t: Date.now(), frame: !!f, audio: !!a, ready: a?.readyState, net: a?.networkState, src: a?.src?.slice(0, 60), dur: a?.duration, ct: a?.currentTime, err: a?.error?.code ?? null, head: ${S}.getState().sourcePlayhead, playing: ${S}.getState().sourcePlaying }
  })()`)
  console.log(i, v)
  if (v.ready >= 1) break
  await sleep(200)
}
// Seek via the store (equivalent to scrubbing to 1.5 s).
await ev(`${S}.getState().setSourcePlaying(false); ${S}.getState().setSourcePlayhead(45)`)
await sleep(400)
console.log('after seek:', await ev(`(() => { const a = document.querySelector('.preview-media-frame-audio audio'); return { ready: a?.readyState, ct: a?.currentTime, dur: a?.duration, err: a?.error?.code ?? null } })()`))
// Transport play.
await ev(`${S}.getState().setSourcePlaying(true)`)
await sleep(600)
console.log('after play:', await ev(`(() => { const a = document.querySelector('.preview-media-frame-audio audio'); return { paused: a?.paused, ct: a?.currentTime, head: ${S}.getState().sourcePlayhead, playing: ${S}.getState().sourcePlaying } })()`))

await call('manage_project', { action: 'close' })
fs.rmSync(path.join(STORAGE, `${scratch}.palmier`), { recursive: true, force: true })
console.log('reopen:', (await call('manage_project', { action: 'open', name: 'Smoke 1791374140185' })).text.slice(0, 120))
ws.close()
