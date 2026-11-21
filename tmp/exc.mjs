// Print the full exception description for one expression in the editor target.
const expr = process.argv[2] || '1'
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
const out = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
if (out.exceptionDetails) {
  console.log('EXC:', out.exceptionDetails.exception?.description || JSON.stringify(out.exceptionDetails))
} else {
  console.log('OK:', JSON.stringify(out.result?.value))
}
ws.close()
process.exit(0)
