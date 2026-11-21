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

// observe: unhandled rejections, run invocations, button text
console.log('setup:', await ev(`(function(){
  window.__obs = { rejs: [], runs: [] };
  window.addEventListener('unhandledrejection', function(e){ window.__obs.rejs.push(String(e.reason && e.reason.stack || e.reason)) });
  const st = window.__palmierStore.getState();
  const cur = window.__capRun || st.run;
  const orig = window.__capOrigRun || cur;
  window.__capOrigRun = orig;
  window.__capArgs = null; window.__capRes = null;
  window.__capRun = function(name, args){
    if(name==='add_captions'){ window.__capArgs = args; window.__obs.runs.push('invoke') }
    try {
      const p = orig(name, args);
      window.__obs.runs.push('returned:' + (p && typeof p.then === 'function' ? 'thenable' : typeof p));
      if(name==='add_captions' && p && typeof p.then === 'function'){
        p.then(function(r){ window.__obs.runs.push('resolved'); window.__capRes = r },
                function(e){ window.__obs.runs.push('rejected:' + String(e).slice(0,120)); window.__capRes = { isError: true, error: String(e) } });
      }
      return p;
    } catch (err) {
      window.__obs.runs.push('threw:' + String(err).slice(0,200));
      throw err;
    }
  };
  window.__palmierStore.setState({ run: window.__capRun });
  return 'instrumented' })()`))
const click = await ev(`(function(){ const b=[...document.querySelectorAll('.media-panel button')].find(x=>x.textContent==='Generate captions'); if(!b) return 'no-el'; b.click(); return 'clicked' })()`)
console.log('click:', click)
for (let i = 0; i < 30; i++) {
  await sleep(200)
  const snap = JSON.parse(await ev(`JSON.stringify({ btn: (function(){ const b=[...document.querySelectorAll('.media-panel button')].find(x=>x.textContent.indexOf('Generate')>=0||x.textContent.indexOf('Transcrib')>=0); return b?b.textContent:null })(), args: !!window.__capArgs, res: window.__capRes ? 'set' : null, obs: window.__obs })`))
  console.log((i + 1) * 200 + 'ms', JSON.stringify(snap))
  if (snap.res) break
}
ws.close()
process.exit(0)
