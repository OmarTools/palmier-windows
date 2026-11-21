// End-to-end toast proof: poll for the REAL completion toast, flicker, capture with it alive.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!t) { console.error('no editor target'); process.exit(1) }
const ws = new WebSocket(t.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
let id = 0
const pend = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id)
    pend.delete(m.id)
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
  }
})
const call = (method, params = {}) =>
  new Promise((res, rej) => {
    const n = ++id
    pend.set(n, { resolve: res, reject: rej })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
const ev = async (e) => {
  const r = await call('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const fs = await import('fs')

// 1) wait (in-page) for the real toast from the queued export
const found = await ev(`(()=>{
  return (async () => {
    const st = () => window.__palmierStore.getState()
    const t0 = Date.now()
    while (Date.now() - t0 < 55000) {
      const t = st().toast
      if (t && t.action) return JSON.stringify({found: true, text: t.text, label: t.action.label})
      await new Promise(r => setTimeout(r, 200))
    }
    return JSON.stringify({found: false, statuses: st().exportJobs.map(j => j.status)})
  })()
})()`)
console.log('toast:', found)
const info = JSON.parse(found)
if (!info.found) { ws.close(); process.exit(1) }

// 2) flicker so the capture doesn't wait out the toast's lifetime
await ev(`(()=>{
  if (window.__flick) return 'already'
  const d = document.createElement('div')
  d.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'
  document.body.appendChild(d)
  let f = 0
  const tick = () => { d.style.background = (f++ % 2) ? '#000' : '#010101'; requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
  window.__flick = d
  return 'on'
})()`)
const t1 = performance.now()
const shot = await call('Page.captureScreenshot', { format: 'png' })
console.log('capture:', Math.round(performance.now() - t1) + 'ms')
const alive = await ev('!!window.__palmierStore.getState().toast')
console.log('toast alive after capture:', alive)
fs.writeFileSync('tmp/ui-49.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-49.png', fs.statSync('tmp/ui-49.png').size, 'bytes')

// 3) structural checks: no chip, toast position
const check = await ev(`JSON.stringify({
  chipGone: document.querySelectorAll('.export-status').length === 0,
  toastRect: (() => { const el = document.querySelector('.toast'); if (!el) return null; const r = el.getBoundingClientRect(); return {top: Math.round(r.top), right: Math.round(innerWidth - r.right)} })()
})`)
console.log('structure:', check)
console.log('stop flicker:', await ev('window.__flick && (window.__flick.remove(), window.__flick = null, "stopped")'))
ws.close()
process.exit(0)
