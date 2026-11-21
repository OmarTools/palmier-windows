const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
const ws = new WebSocket(t.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
let id = 0
const pend = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const state = () => ev(`JSON.stringify({ font: (window.__palmierStore.getState().captionPreview||{}).style ? window.__palmierStore.getState().captionPreview.style.fontName : null, menu: !!document.querySelector('.ts-font-menu'), items: document.querySelectorAll('.ts-font-item').length, section: !!document.querySelector('.media-panel .ts-font-btn') })`)

console.log('before:', await state())
// instrument: log every window keydown listener invocation order
await ev(`(function(){ window.__keylog=[]; const orig = window.dispatchEvent.bind(window); window.dispatchEvent = function(e){ if(e.type==='keydown') window.__keylog.push('dispatch:'+e.key); return orig(e) }; return 'patched' })()`)
await ev(`(function(){ window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return 'sent' })()`)
await sleep(300)
console.log('after window dispatch:', await state())
console.log('keylog:', await ev('JSON.stringify(window.__keylog)'))
// try dispatching on the menu element itself (capture path from window)
console.log('menu-dispatch:', await ev(`(function(){ const m=document.querySelector('.ts-font-menu'); if(!m) return 'no-menu'; m.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return 'sent' })()`))
await sleep(300)
console.log('after menu dispatch:', await state())
ws.close()
process.exit(0)
