// Reopen the smoke project and remove any "Captions E2E" fixture projects the caption
// probe leaves behind (registry row via homeRemove, then the file).
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const ed = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!ed) { console.error('no editor target'); process.exit(1) }
const ws = new WebSocket(ed.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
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
const ev = async (expression) => {
  const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const opened = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(r=>JSON.stringify(r))`)
console.log('smoke open:', opened)
if (String(opened).includes('"ok":false')) { console.error('FAIL: smoke open'); process.exit(1) }
await sleep(2500)

const fs = await import('fs')
const path = await import('path')
const dir = 'C:/Users/aottw/Documents/Palmier Pro'
let removed = 0
for (const f of fs.readdirSync(dir)) {
  if (!f.startsWith('Captions E2E ') || !f.endsWith('.palmier')) continue
  const p = path.join(dir, f)
  const rm = await ev(`window.palmier.homeRemove(${JSON.stringify(p)}).then(r=>JSON.stringify(r))`)
  console.log('registry remove', f, '->', String(rm).slice(0, 80))
  fs.rmSync(p, { recursive: true, force: true })
  removed++
}
console.log('fixtures removed:', removed)
console.log('DONE')
ws.close()
process.exit(0)
