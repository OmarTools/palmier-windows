// One-off: after a crashed probe run left language=ar (main store + settings.json),
// put language back to 'system' the same way the app does (settingsSet), so
// i18n-flip.mjs starts from its documented baseline.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const ed = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!ed) { console.error('editor tab not found'); process.exit(1) }
const ws = new WebSocket(ed.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }) })
let id = 0
const pend = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id); pend.delete(m.id)
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
  }
})
const call = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pend.set(n, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: n, method, params })) })
const r = await call('Runtime.evaluate', {
  expression: `window.palmier.settingsSet({ language: 'system' }).then(function (s) { return JSON.stringify(s.language) }).catch(function (e) { return 'THREW ' + String(e) })`,
  awaitPromise: true, returnByValue: true
})
console.log('settingsSet system →', r.result?.value)
ws.close()
