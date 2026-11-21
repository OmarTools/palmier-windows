// Dev aid (#12): measure the Home window through CDP, because a screenshot can only
// suggest that the card grid's rows are too short — it cannot say by how much.
//   node tmp/probe-home.mjs
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

const EXPR = `(() => {
  const grid = document.querySelector('.home-grid')
  const card = document.querySelector('[data-card]')
  if (!grid || !card) return JSON.stringify({ error: 'no grid/card', html: document.body.innerHTML.slice(0, 300) })
  const g = getComputedStyle(grid)
  const c = getComputedStyle(card)
  const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] }
  const cards = [...document.querySelectorAll('[data-card]')]
  const cols = {}
  for (const el of cards) {
    const r = el.getBoundingClientRect()
    const key = Math.round(r.x)
    ;(cols[key] = cols[key] || []).push(Math.round(r.top))
  }
  const thumb = card.querySelector('.home-thumb')
  const meta = card.querySelector('.home-card-meta')
  return JSON.stringify({
    dpr: window.devicePixelRatio,
    win: [window.innerWidth, window.innerHeight],
    grid: { display: g.display, cols: g.gridTemplateColumns, rows: g.gridTemplateRows, gap: g.gap, rect: rect(grid) },
    card: { rect: rect(card), aspect: c.aspectRatio, width: c.width, height: c.height, position: c.position, display: c.display, align: c.alignSelf },
    thumb: thumb ? { position: getComputedStyle(thumb).position, rect: rect(thumb) } : null,
    meta: meta ? { position: getComputedStyle(meta).position, rect: rect(meta) } : null,
    byColumn: cols,
    count: cards.length
  })
})()`

async function listTargets() {
  const res = await fetch('http://127.0.0.1:9333/json/list')
  return res.json()
}

const deadline = Date.now() + 60000
let target = null
while (Date.now() < deadline) {
  try {
    const targets = await listTargets()
    target = targets.find((t) => t.type === 'page' && t.url.includes('win=home'))
    if (target) break
  } catch { /* dev server not up yet */ }
  await new Promise((r) => setTimeout(r, 700))
}
if (!target) {
  console.error('no Home target (is the app running with --remote-debugging-port=9333?)')
  process.exit(1)
}

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true })
  ws.addEventListener('error', reject, { once: true })
})
let id = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message))
    else resolve(msg.result)
  }
})
const call = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const n = ++id
    pending.set(n, { resolve, reject })
    ws.send(JSON.stringify({ id: n, method, params }))
  })

await call('Runtime.enable')
const out = await call('Runtime.evaluate', { expression: EXPR, returnByValue: true })
ws.close()

const raw = out?.result?.value
if (!raw) {
  console.error('empty result', JSON.stringify(out).slice(0, 500))
  process.exit(1)
}
const data = JSON.parse(raw)
fs.writeFileSync(path.join(root, 'tmp', 'home-geometry.json'), JSON.stringify(data, null, 2))
console.log(JSON.stringify(data, null, 2))
