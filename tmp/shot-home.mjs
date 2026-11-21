// Dev aid (#12): photograph one of the app's windows through CDP (no staged run needed).
//   node tmp/shot-home.mjs [outfile] [home|editor]
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const out = process.argv[2] || path.join(root, 'tmp', 'home-peek.png')
const want = process.argv[3] || 'home'

async function listTargets() {
  const res = await fetch('http://127.0.0.1:9333/json/list')
  return res.json()
}

const deadline = Date.now() + 45000
let target = null
while (Date.now() < deadline) {
  try {
    const all = await listTargets()
    target = all.find((t) =>
      t.type === 'page' && (want === 'home' ? t.url.includes('win=home') : !t.url.includes('win='))
    )
    if (target) break
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 700))
}
if (!target) { console.error(`no ${want} target`); process.exit(1) }
console.log(`target: ${target.url}`)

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
const call = (method, params = {}, timeoutMs = 20000) =>
  new Promise((resolve, reject) => {
    const n = ++id
    const t = setTimeout(() => { pending.delete(n); reject(new Error(`timeout: ${method}`)) }, timeoutMs)
    pending.set(n, {
      resolve: (v) => { clearTimeout(t); resolve(v) },
      reject: (e) => { clearTimeout(t); reject(e) }
    })
    ws.send(JSON.stringify({ id: n, method, params }))
  })

await call('Page.enable')
let shot
try {
  shot = await call('Page.captureScreenshot', { format: 'png' })
} catch (e) {
  console.error(`screenshot failed: ${e.message}`)
  process.exit(2)
}
ws.close()
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'))
console.log(`${out} ${fs.statSync(out).size} bytes`)
