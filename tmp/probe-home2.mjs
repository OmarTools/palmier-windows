// Dev aid (#12), part 2: the grid's rows are 44px while the cards are 120px, so the
// track sizing is coming from something other than the card's aspect ratio. This dumps
// the grid's children, the card's in-flow children, and what `min-content` tracks would
// be — the number that 44px has to explain.
//   node tmp/probe-home.mjs
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

const EXPR = `(() => {
  const grid = document.querySelector('.home-grid')
  const card = document.querySelector('[data-card]')
  const kids = (el) => [...el.children].map((k) => {
    const r = k.getBoundingClientRect()
    const s = getComputedStyle(k)
    return { tag: k.tagName, cls: k.className, pos: s.position, disp: s.display, rect: [Math.round(r.width), Math.round(r.height)] }
  })
  const out = {
    gridKids: kids(grid),
    cardKids: kids(card),
    cardScroll: [card.clientHeight, card.scrollHeight],
    rowsBefore: getComputedStyle(grid).gridTemplateRows,
    autoRows: getComputedStyle(grid).gridAutoRows
  }
  // what does the grid think a min-content row is?
  grid.style.setProperty('grid-auto-rows', 'min-content')
  out.rowsMin = getComputedStyle(grid).gridTemplateRows
  grid.style.removeProperty('grid-auto-rows')
  // …and a max-content row?
  grid.style.setProperty('grid-auto-rows', 'max-content')
  out.rowsMax = getComputedStyle(grid).gridTemplateRows
  grid.style.removeProperty('grid-auto-rows')
  // is the card's aspect ratio visible to track sizing at all? Give it an explicit
  // height from the ratio and see whether the tracks follow.
  out.rowsBeforeResize = getComputedStyle(grid).gridTemplateRows
  out.cardRect = [Math.round(card.getBoundingClientRect().width), Math.round(card.getBoundingClientRect().height)]
  return JSON.stringify(out, null, 1)
})()`

async function listTargets() {
  const res = await fetch('http://127.0.0.1:9333/json/list')
  return res.json()
}

const deadline = Date.now() + 45000
let target = null
while (Date.now() < deadline) {
  try {
    target = (await listTargets()).find((t) => t.type === 'page' && t.url.includes('win=home'))
    if (target) break
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 700))
}
if (!target) { console.error('no Home target'); process.exit(1) }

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
    const p = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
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
if (!raw) { console.error('empty', JSON.stringify(out).slice(0, 400)); process.exit(1) }
const data = JSON.parse(raw)
fs.writeFileSync(path.join(root, 'tmp', 'home-geometry2.json'), JSON.stringify(data, null, 2))
console.log(JSON.stringify(data, null, 2))
