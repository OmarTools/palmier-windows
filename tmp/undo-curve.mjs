// Clear leftover color.curves from a failed adjust-e2e run: undo the latest entry
// until no clip carries the effect, then report the doc size.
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
const hasCurves = async () =>
  ev(`JSON.stringify((function(){
    var st = window.__palmierStore.getState();
    var d = st.snapshot && st.snapshot.doc;
    if (!d) return null;
    var hits = [];
    d.timelines.forEach(function(tl){ tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){
      (c.effects || []).forEach(function(e){ if (e.type === 'color.curves') hits.push(c.id); });
    }) }) });
    return hits;
  })())`)
for (let i = 0; i < 15; i++) {
  const h = await hasCurves()
  if (h === 'null' || String(h).startsWith('EXC')) { console.log('no doc'); break }
  const arr = JSON.parse(h)
  if (!arr.length) { console.log('clean: no color.curves anywhere'); break }
  const r = await ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
  console.log('undo:', r)
  await sleep(500)
}
const doc = await ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
console.log('doc bytes:', String(doc).length)
await sleep(1500)
const pj = await (await fetch('http://127.0.0.1:9333/json/list')).json()
console.log('leftover color.curves on disk check follows in probe baseline')
ws.close()
process.exit(0)
