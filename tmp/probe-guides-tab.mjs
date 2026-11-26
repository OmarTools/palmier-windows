/** Focused probe: why the image tab's Canvas Guides popover does/doesn't open. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIX = path.join(ROOT, 'tmp', 'tabs-probe')
const IMAGE = path.join(FIX, 'tabs-image.png')
const STORAGE = 'C:/Users/aottw/Documents/Palmier Pro'
const MCP = 'http://127.0.0.1:19789/mcp'
fs.mkdirSync(FIX, { recursive: true })
if (!fs.existsSync(IMAGE)) {
  spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x2E7D32:s=480x270', '-frames:v', '1', '-y', IMAGE])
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
async function realClick(x, y) {
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'guides-probe', version: '1' } })
await rpc('notifications/initialized', {}, { notification: true })

const scratch = `Guides Probe ${Date.now()}`
console.log('create:', (await call('manage_project', { action: 'create', name: scratch })).text.slice(0, 120))
await call('set_project_settings', { width: 640, height: 360, fps: 30 })
console.log('import:', (await call('import_media', { source: { path: IMAGE }, name: 'Probe Image' })).text.slice(0, 160))
await sleep(500)
const entry = (await ev(`${S}.getState().snapshot.manifest.entries.find((e) => e.name === 'Probe Image')`))
await ev(`${S}.getState().openPreviewTab(${JSON.stringify(entry.id)})`)
await sleep(400)
console.log('buttons:', await ev(`[...document.querySelectorAll('.preview-bar button')].map((b) => ({ title: b.title, text: b.textContent.trim(), disabled: b.disabled }))`))
console.log('menu before:', await ev(`({ menus: document.querySelectorAll('.bar-menu').length })`))
const pos = await ev(`(() => { const b = [...document.querySelectorAll('.preview-bar button')].find((x) => x.title === 'Canvas Guides'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height } })()`)
console.log('guides button rect:', pos)
await realClick(pos.x, pos.y)
await sleep(350)
console.log('after real click:', await ev(`({
  menus: [...document.querySelectorAll('.bar-menu')].map((m) => ({ label: m.getAttribute('aria-label'), down: m.classList.contains('down'), items: [...m.querySelectorAll('.bar-menu-item')].map((i) => i.textContent.trim()), sections: [...m.querySelectorAll('.bar-menu-section')].map((x) => x.textContent.trim()) })),
  focused: ${S}.getState().focusedPanel,
})`))
// Click 3x3 with a real mouse press.
const item = await ev(`(() => { const i = [...document.querySelectorAll('.bar-menu .bar-menu-item')].find((x) => x.textContent.trim() === '3 × 3'); if (!i) return null; const r = i.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
console.log('3x3 item:', item)
if (item) await realClick(item.x, item.y)
await sleep(300)
console.log('overlay after pick:', await ev(`(() => {
  const c = document.querySelector('.canvas-guides')
  const f = document.querySelector('.preview-media-frame')?.getBoundingClientRect()
  const g = c?.getBoundingClientRect()
  return { present: !!c, cw: Math.round(g?.width ?? 0), ch: Math.round(g?.height ?? 0), fw: Math.round(f?.width ?? 0), fh: Math.round(f?.height ?? 0), lines: c?.querySelectorAll('line').length ?? 0, menus: document.querySelectorAll('.bar-menu').length }
})()`))
console.log('screenshot:', (await cdp('Page.captureScreenshot', { format: 'png' })).data.length)

await call('manage_project', { action: 'close' })
fs.rmSync(path.join(STORAGE, `${scratch}.palmier`), { recursive: true, force: true })
console.log('reopen:', (await call('manage_project', { action: 'open', name: 'Smoke 1791374140185' })).text.slice(0, 120))
ws.close()
