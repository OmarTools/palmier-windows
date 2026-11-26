const fs = await import('node:fs')
const path = await import('node:path')
const { fileURLToPath } = await import('node:url')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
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
console.log(await ev(`${S}.getState().snapshot.projectName`))
console.log('overlay before:', await ev(`(() => { const c = document.querySelector('.canvas-guides'); return { present: !!c, lines: c?.querySelectorAll('line').length ?? 0 } })()`))
// open the guides menu with a synthetic click and dump all items
console.log(await ev(`(async () => {
  const b = [...document.querySelectorAll('.preview-bar button')].find((x) => x.title === 'Canvas Guides')
  b.click()
  await new Promise((r) => setTimeout(r, 250))
  const m = document.querySelector('.bar-menu')
  return JSON.stringify({ open: !!m, label: m?.getAttribute('aria-label'), items: [...(m?.querySelectorAll('.bar-menu-item') ?? [])].map((i) => ({ text: i.textContent, check: i.querySelector('.bar-menu-check')?.textContent, selected: i.getAttribute('aria-checked') })) })
})()`))
console.log('overlay after open:', await ev(`(() => { const c = document.querySelector('.canvas-guides'); return { present: !!c, lines: c?.querySelectorAll('line').length ?? 0 } })()`))
// click the 3x3 item by aria-checked false + text content includes
console.log(await ev(`(async () => {
  const m = document.querySelector('.bar-menu')
  const i = [...m.querySelectorAll('.bar-menu-item')].find((x) => x.textContent.includes('3 × 3'))
  if (!i) return 'no item'
  i.click()
  await new Promise((r) => setTimeout(r, 250))
  const c = document.querySelector('.canvas-guides')
  return JSON.stringify({ lines: c?.querySelectorAll('line').length ?? 0, items: [...document.querySelectorAll('.bar-menu .bar-menu-item')].map((x) => ({ t: x.textContent, sel: x.getAttribute('aria-checked') })) })
})()`))
const shot = await cdp('Page.captureScreenshot', { format: 'png' })
fs.writeFileSync(path.join(ROOT, 'tmp', 'guide-menu.png'), Buffer.from(shot.data, 'base64'))
ws.close()
