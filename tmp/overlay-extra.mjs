// Extra overlay checks: center-snap guides mid-drag (ui-51), rotated box (ui-52),
// text-clip corner resize via update_text fontSize (ui-53), all with undo restoration.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!t) { console.error('no editor target'); process.exit(1) }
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

const snap = async (out) => {
  let shot = null
  for (let a = 0; a < 6 && !shot; a++) {
    try { shot = await call('Page.captureScreenshot', { format: 'png' }) } catch (e) { await sleep(500) }
  }
  if (!shot) fail('capture failed for ' + out)
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'))
  console.log('wrote ' + out + ' ' + fs.statSync(out).size + ' bytes')
}
const flickerOn = () => ev(`(()=>{ if (window.__flick) return 'already'; const d = document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
const flickerOff = () => ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)

// inventory
const info = JSON.parse(await ev(`JSON.stringify((()=>{ const st = window.__palmierStore.getState(); const tl = st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId) || st.snapshot.doc.timelines[0]; return { clips: tl.tracks.flatMap(tr=>tr.clips.map(c=>({id:c.id, mt:c.mediaType, rot:c.transform.rotation, fs:c.textStyle && c.textStyle.fontSize}))) } })())`))
console.log('clips:', JSON.stringify(info.clips))
const video = info.clips.find((c) => c.mt === 'video' || c.mt === 'image')
const text = info.clips.find((c) => c.mt === 'text' || c.mt === 'caption')
if (!video) fail('no video clip')

const canvasRect = async () => JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelector('.preview-canvas').getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width,h:r.height} })())`))

// ---- 1) center-snap guides mid-drag (clip sits at 0.5/0.5; a 4px nudge stays inside the 8px threshold) ----
await ev(`window.__palmierStore.getState().select(['${video.id}'])`)
await sleep(300)
const c = await canvasRect()
const cx = c.x + c.w / 2
const cy = c.y + c.h / 2
await flickerOn()
await sleep(150)
await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 })
await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx + 4, y: cy + 4, button: 'left' })
await sleep(120)
const guides = await ev(`JSON.stringify({v: !!document.querySelector('.pv-guide-v'), h: !!document.querySelector('.pv-guide-h')})`)
console.log('guides mid-drag:', guides)
await snap('tmp/ui-51.png')
await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + 4, y: cy + 4, button: 'left', clickCount: 1 })
await sleep(400)
const afterNudge = JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; for(const tr of tl.tracks){const cl=tr.clips.find(x=>x.id==='${video.id}'); if(cl) return {cx:+cl.transform.centerX.toFixed(4), cy:+cl.transform.centerY.toFixed(4), undo:st.snapshot.canUndo}} })())`))
console.log('after 4px nudge (should snap back to 0.5, ideally no undo entry):', JSON.stringify(afterNudge))

// ---- 2) rotated box render ----
if (afterNudge.undo) { await ev(`window.palmier.undo()`); await sleep(300) }
await ev(`window.__palmierStore.getState().run('set_clip_properties', { clipIds: ['${video.id}'], transform: { rotation: 30 } })`)
await sleep(600)
await snap('tmp/ui-52.png')
const boxStyle = await ev(`JSON.stringify((()=>{const b=document.querySelector('.pv-box'); return b ? {tr: b.style.transform} : null })())`)
console.log('rotated box style:', boxStyle)
await ev(`window.palmier.undo()`)
await sleep(300)

// ---- 3) text clip corner resize → update_text fontSize ----
if (!text) {
  console.log('no text clip in project — text resize path skipped')
} else {
  await ev(`window.__palmierStore.getState().select(['${text.id}'])`)
  await sleep(400)
  const beforeText = JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; for(const tr of tl.tracks){const cl=tr.clips.find(x=>x.id==='${text.id}'); if(cl) return {fs: cl.textStyle && cl.textStyle.fontSize, w:+cl.transform.width.toFixed(4), h:+cl.transform.height.toFixed(4)}} })())`))
  console.log('text before:', JSON.stringify(beforeText))
  const box = await ev(`JSON.stringify((()=>{const b=document.querySelector('.pv-box'); if(!b) return null; const r=b.getBoundingClientRect(); return {x:Math.round(r.left), y:Math.round(r.top), w:Math.round(r.width), h:Math.round(r.height)} })())`)
  if (!box || box === 'null') fail('no box on text clip')
  const b = JSON.parse(box)
  await flickerOn()
  await sleep(150)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x, y: b.y, button: 'left', clickCount: 1 })
  for (let i = 1; i <= 4; i++) {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x - (30 * i) / 4, y: b.y - (20 * i) / 4, button: 'left' })
    await sleep(20)
  }
  await snap('tmp/ui-53.png')
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x - 30, y: b.y - 20, button: 'left', clickCount: 1 })
  await flickerOff()
  await sleep(600)
  const afterText = JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; for(const tr of tl.tracks){const cl=tr.clips.find(x=>x.id==='${text.id}'); if(cl) return {fs: cl.textStyle && cl.textStyle.fontSize, w:+cl.transform.width.toFixed(4), h:+cl.transform.height.toFixed(4), undo: st.snapshot.canUndo}} })())`))
  console.log('text after:', JSON.stringify(afterText))
  if (afterText.fs === beforeText.fs) fail('text resize did not change fontSize')
  await ev(`window.palmier.undo()`)
  await sleep(400)
  const undone = JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; for(const tr of tl.tracks){const cl=tr.clips.find(x=>x.id==='${text.id}'); if(cl) return {fs: cl.textStyle && cl.textStyle.fontSize}} })())`))
  console.log('text after undo:', JSON.stringify(undone))
  if (undone.fs !== beforeText.fs) fail('text undo did not restore fontSize')
  console.log('text resize + undo: OK')
}

console.log('EXTRA OVERLAY CHECKS DONE')
ws.close()
process.exit(0)
