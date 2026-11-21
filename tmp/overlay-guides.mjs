// Center-snap guides: first drag the clip off-center, then drag it back INTO the 8px
// snap zone (mid-drag guides visible → capture ui-51), then restore with undo.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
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
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fail = (msg) => { console.error('FAIL: ' + msg); ws.close(); process.exit(1) }
const fs = await import('fs')

const info = JSON.parse(await ev(`JSON.stringify((()=>{ const st = window.__palmierStore.getState(); const tl = st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId) || st.snapshot.doc.timelines[0]; const c = tl.tracks.flatMap(tr=>tr.clips).find(c=>c.mediaType==='video'||c.mediaType==='image'); return c ? {id:c.id} : null })())`))
if (!info) fail('no video clip')
await ev(`window.__palmierStore.getState().select(['${info.id}'])`)
await sleep(300)
const c = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelector('.preview-canvas').getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width,h:r.height} })())`))

const drag = async (x0, y0, dx, dy) => {
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', clickCount: 1 })
  for (let i = 1; i <= 5; i++) {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + (dx * i) / 5, y: y0 + (dy * i) / 5, button: 'left' })
    await sleep(18)
  }
}

// step 1: move off-center (+60/+40), release, commit
const cx = c.x + c.w / 2
const cy = c.y + c.h / 2
await drag(cx, cy, 60, 40)
await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + 60, y: cy + 40, button: 'left', clickCount: 1 })
await sleep(400)
const off = await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; const cl=tl.tracks.flatMap(tr=>tr.clips).find(c=>c.id==='${info.id}'); return {cx:+cl.transform.centerX.toFixed(3), cy:+cl.transform.centerY.toFixed(3)} })())`)
console.log('off-center:', off)

// step 2: drag back INTO the snap zone (55/37 px back → within 8px of 0.5), capture mid-drag
await ev(`(()=>{ if (window.__flick) return 'already'; const d = document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
await sleep(150)
await drag(cx + 60, cy + 40, -55, -37)
await sleep(150)
const guides = await ev(`JSON.stringify({v: !!document.querySelector('.pv-guide-v'), h: !!document.querySelector('.pv-guide-h')})`)
console.log('guides mid-drag:', guides)
let shot = null
for (let a = 0; a < 6 && !shot; a++) {
  try { shot = await call('Page.captureScreenshot', { format: 'png' }) } catch (e) { await sleep(500) }
}
if (!shot) fail('capture failed')
fs.writeFileSync('tmp/ui-51.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-51.png ' + fs.statSync('tmp/ui-51.png').size + ' bytes')
await ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)
await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + 5, y: cy + 3, button: 'left', clickCount: 1 })
await sleep(400)

// restore: undo release-commit + off-center-commit
await ev(`window.palmier.undo()`)
await sleep(300)
await ev(`window.palmier.undo()`)
await sleep(300)
const end = await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; const cl=tl.tracks.flatMap(tr=>tr.clips).find(c=>c.id==='${info.id}'); return {cx:+cl.transform.centerX.toFixed(3), cy:+cl.transform.centerY.toFixed(3), undo: st.snapshot.canUndo} })())`)
console.log('restored:', end)

if (JSON.parse(guides).v !== true || JSON.parse(guides).h !== true) fail('center guides did not appear')
if (JSON.parse(end).cx !== 0.5 || JSON.parse(end).cy !== 0.5) fail('did not restore to center')
console.log('GUIDE SNAP CHECK PASSED')
ws.close()
process.exit(0)
