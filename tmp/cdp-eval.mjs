// Dev aid: run one expression in *every* page target of the app and print url + result.
// Used to read window/page visibility during the #12 plain-launch checks.
//   node tmp/cdp-eval.mjs "JSON.stringify([document.visibilityState, document.hidden])"
import process from 'process'

const expr = process.argv[2] || 'document.visibilityState'
const filter = process.argv[3] // optional substring the target URL must contain

async function listTargets() {
  const res = await fetch('http://127.0.0.1:9333/json/list')
  return res.json()
}

const deadline = Date.now() + 45000
let targets = null
while (Date.now() < deadline) {
  try {
    targets = await listTargets()
    if (targets.some((t) => t.type === 'page')) break
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 700))
}
if (!targets?.some((t) => t.type === 'page')) {
  console.error('no page targets (is the app running with --remote-debugging-port=9333?)')
  process.exit(1)
}

for (const t of targets.filter((x) => x.type === 'page' && (!filter || x.url.includes(filter)))) {
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  try {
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
    const call = (method, params = {}, timeoutMs = 10000) =>
      new Promise((resolve, reject) => {
        const n = ++id
        const timer = setTimeout(() => { pending.delete(n); reject(new Error(`timeout ${method}`)) }, timeoutMs)
        pending.set(n, {
          resolve: (v) => { clearTimeout(timer); resolve(v) },
          reject: (e) => { clearTimeout(timer); reject(e) }
        })
        ws.send(JSON.stringify({ id: n, method, params }))
      })
    await call('Runtime.enable')
    // `awaitPromise`: the checks are async IIFEs — without this CDP hands back the pending
    // Promise object, which serializes as `{}`.
    const out = await call('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true
    })
    const value = out?.exceptionDetails ? `ERR ${out.exceptionDetails.text}` : out?.result?.value
    console.log(`${t.url}\n    ${typeof value === 'string' ? value : JSON.stringify(value)}`)
  } catch (e) {
    console.log(`${t.url}\n    ERR ${e.message}`)
  } finally {
    ws.close()
  }
}
