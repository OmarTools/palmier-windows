// Re-run add_captions on the Captions E2E project and inspect the clips it leaves.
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

// Is the Captions E2E project open? If not, open it.
const proj = await ev(`(function(){ const s=window.__palmierStore.getState(); return JSON.stringify({ tl: (s.snapshot && s.snapshot.doc && s.snapshot.doc.timelines[0] || {}).id, clips: (s.snapshot && s.snapshot.doc && s.snapshot.doc.timelines[0] || {tracks:[]}).tracks.reduce((n,tr)=>n+tr.clips.length,0) })()`)

// Open the speech project by path (name has a space — forward slashes).
const opened = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Captions E2E 1791458203337.palmier').then(r=>JSON.stringify(r)).catch(e=>'THREW '+String(e))`)
console.log('open:', opened)
await sleep(1200)

const before = await ev(`JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const tl=s.snapshot.doc.timelines[0]; return { tracks: tl.tracks.map(tr=>({ type: tr.type, n: tr.clips.length })), clips: tl.tracks.flatMap(tr=>tr.clips).map(c=>({ id: c.id, mt: c.mediaType, cg: c.captionGroupId, txt: (c.textContent||'').slice(0,20) })) } })())`)
console.log('before:', before)

// Run add_captions on this project (it has the speech clip).
const res = await ev(`window.palmier.invokeTool('add_captions', { maxWords: 4, censorProfanity: false, transform: { x: 0.5, y: 0.9 } }).then(r=>JSON.stringify(r)).catch(e=>'THREW '+String(e))`)
console.log('add_captions:', String(res).slice(0, 400))
await sleep(800)

const after = await ev(`JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const tl=s.snapshot.doc.timelines[0]; const caps = tl.tracks.flatMap(tr=>tr.clips).filter(c=>c.mediaType==='text'); return { capCount: caps.length, sample: caps.slice(0,3).map(c=>({ id:c.id, cg:c.captionGroupId, txt:(c.textContent||'').slice(0,20), start:c.startFrame })), groups: (function(){ const m=new Map(); for(const tr of tl.tracks){ for(const c of tr.clips){ if(c.mediaType!=='text'||!c.captionGroupId) continue; m.set(c.captionGroupId,(m.get(c.captionGroupId)||0)+1) } } return [...m.entries()] })() } })())`)
console.log('after:', after)

// What does the CaptionsTab's own selector path see?
const tab = await ev(`JSON.stringify({ tabOpen: !!document.querySelector('.mp-tab.on[title="Captions"]'), rows: document.querySelectorAll('.ib-rows').length, cues: document.querySelectorAll('.ib-row').length, empty: !!document.querySelector('.ib-empty') })`)
console.log('tab state (captions tab may not be active):', tab)

// Clean up: undo the captions.
await ev(`window.palmier.undo()`)
await sleep(500)
const cleaned = await ev(`JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const tl=s.snapshot.doc.timelines[0]; return tl.tracks.flatMap(tr=>tr.clips).filter(c=>c.mediaType==='text').length })()`)
console.log('after undo, text clips:', cleaned)

ws.close()
process.exit(0)
