// Read the open project + media manifest through the renderer bridge.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!t) {
  console.error('no page target')
  process.exit(1)
}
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
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result?.value
}
const doc = await ev(`(async () => {
  const snap = await window.palmier.getDoc()
  return {
    project: snap.projectName,
    path: snap.projectPath,
    timeline: snap.doc.timelines.find((x) => x.id === snap.doc.activeTimelineId)?.name,
    entries: snap.manifest.entries.map((e) => ({ id: e.id, name: e.name, type: e.type, duration: e.duration, w: e.sourceWidth, h: e.sourceHeight })),
  }
})()`)
console.log(JSON.stringify(doc, null, 2))
ws.close()
