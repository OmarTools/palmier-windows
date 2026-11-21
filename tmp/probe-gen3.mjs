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

console.log('state:', await ev(`JSON.stringify({ footer: !!document.querySelector('.cap-footer'), anim: !!document.querySelector('.cap-preset'), cfgPreset: (window.__palmierStore.getState().captionPreview||{}).preset, enabled: window.__palmierStore.getState().captionPreviewEnabled, sectionIdx: !!document.querySelector('.mp-tab.on[title="Index"]'), capTabOn: !!document.querySelector('.mp-tab.on[title="Captions"]') })`))
const btn = () => ev(`(function(){ const b=[...document.querySelectorAll('.media-panel button')].filter(x=>x.textContent.indexOf('Generate')>=0||x.textContent.indexOf('Transcrib')>=0); return JSON.stringify(b.map(x=>({t:x.textContent, dis:x.disabled}))) })()`)
console.log('buttons:', await btn())
console.log('args:', await ev(`window.__capArgs ? 'set' : 'null'`), 'res:', await ev(`window.__capRes ? JSON.stringify(window.__capRes).slice(0,200) : 'pending'`))
ws.close()
process.exit(0)
