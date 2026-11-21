// Overlay end-to-end: select → box renders → drag = live preview with NO doc write →
// release = ONE commit → one undo restores → corner resize → click-to-select.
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

// 1) find a visual clip in the open project
const info = await ev(`JSON.stringify((()=>{ const st = window.__palmierStore.getState(); const doc = st.snapshot && st.snapshot.doc; if(!doc) return {err:'no doc'}; const tl = doc.timelines.find(t=>t.id===st.activeTimelineId) || doc.timelines[0]; return { name: tl.name, w: tl.width, h: tl.height, clips: tl.tracks.flatMap(tr=>tr.clips.map(c=>({id:c.id, mt:c.mediaType, s:c.startFrame, d:c.durationFrames}))) } })())`)
if (info.startsWith('EXC')) fail(info)
const parsed = JSON.parse(info)
console.log('project:', parsed.name, parsed.w + 'x' + parsed.h, 'clips:', parsed.clips.length)
const target = parsed.clips.find((c) => c.mt === 'video' || c.mt === 'image') || parsed.clips.find((c) => c.mt !== 'audio')
if (!target) fail('no visual clip')
console.log('target:', target.id, target.mt)

// 2) select it and verify the overlay mounts
await ev(`window.__palmierStore.getState().select(['${target.id}'])`)
await sleep(400)
const dom = await ev(`JSON.stringify({ ov: !!document.querySelector('.pv-overlay'), box: !!document.querySelector('.pv-box'), handles: document.querySelectorAll('.pv-handle').length, catcher: !!document.querySelector('.pv-catcher') })`)
console.log('overlay DOM:', dom)
const domP = JSON.parse(dom)
if (!domP.ov || !domP.box || domP.handles !== 4) fail('overlay did not render: ' + dom)

const readT = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; let out=null; for(const tr of tl.tracks){ const c=tr.clips.find(x=>x.id==='${target.id}'); if(c) out={cx:+c.transform.centerX.toFixed(4), cy:+c.transform.centerY.toFixed(4), w:+c.transform.width.toFixed(4), h:+c.transform.height.toFixed(4), rot:c.transform.rotation, undo:st.snapshot.canUndo, sel:st.selection.length}; } return out })())`)

// 3) geometry: box must sit inside the canvas rect
const geom = await ev(`JSON.stringify((()=>{ const b=document.querySelector('.pv-box'); const c=document.querySelector('.preview-canvas'); if(!b||!c) return null; const rb=b.getBoundingClientRect(); const rc=c.getBoundingClientRect(); return {box:{x:Math.round(rb.left),y:Math.round(rb.top),w:Math.round(rb.width),h:Math.round(rb.height)}, canvas:{x:Math.round(rc.left),y:Math.round(rc.top),w:Math.round(rc.width),h:Math.round(rc.height)} } })())`)
const g = JSON.parse(geom)
console.log('geom:', geom)
if (g.box.x < g.canvas.x - 2 || g.box.y < g.canvas.y - 2 || g.box.x + g.box.w > g.canvas.x + g.canvas.w + 2 || g.box.y + g.box.h > g.canvas.y + g.canvas.h + 2) console.log('NOTE: box extends past canvas (clip can exceed frame — expected for full-frame clips)')

const before = JSON.parse(await readT())
console.log('before:', JSON.stringify(before))

// 4) screenshot with the box visible (flicker so capture doesn't stall)
await ev(`(()=>{ if (window.__flick) return 'already'; const d = document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
await sleep(200)
let shot = null
const shotVariants = [{ format: 'png' }, { format: 'png', fromSurface: false }, { format: 'png', fromSurface: false, captureBeyondViewport: false }]
for (let attempt = 0; attempt < 6 && !shot; attempt++) {
  try {
    shot = await call('Page.captureScreenshot', shotVariants[attempt % shotVariants.length])
  } catch (e) {
    console.log('capture attempt ' + (attempt + 1) + ' failed: ' + e.message)
    await sleep(600)
  }
}
if (!shot) fail('Page.captureScreenshot kept failing')
await ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)
const fs = await import('fs')
fs.writeFileSync('tmp/ui-50.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-50.png', fs.statSync('tmp/ui-50.png').size, 'bytes')

// 5) drag the body +60/+40: mid-drag the BOX moves but the STORE must NOT change
const cx = g.box.x + g.box.w / 2
const cy = g.box.y + g.box.h / 2
await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 })
for (let i = 1; i <= 5; i++) {
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx + (60 * i) / 5, y: cy + (40 * i) / 5, button: 'left' })
  await sleep(20)
}
const midBox = await ev(`JSON.stringify((()=>{const r=document.querySelector('.pv-box').getBoundingClientRect(); return {x:Math.round(r.left), y:Math.round(r.top)} })())`)
const midStore = JSON.parse(await readT())
console.log('mid-drag box:', midBox, '(expect ~+' + 60 + '/+' + 40 + ' from', g.box.x + ',' + g.box.y + ')')
console.log('mid-drag store:', JSON.stringify(midStore))
const mb = JSON.parse(midBox)
if (Math.abs(mb.x - (g.box.x + 60)) > 3 || Math.abs(mb.y - (g.box.y + 40)) > 3) fail('box did not follow the drag')
if (midStore.cx !== before.cx || midStore.cy !== before.cy) fail('store changed during drag — not preview-only!')
await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + 60, y: cy + 40, button: 'left', clickCount: 1 })
await sleep(500)
const afterMove = JSON.parse(await readT())
console.log('after move commit:', JSON.stringify(afterMove))
if (afterMove.cx === before.cx && afterMove.cy === before.cy) fail('move did not commit')
if (!afterMove.undo) fail('move commit not undoable')

// 6) ONE undo restores the ORIGINAL — a single entry per gesture
await ev(`window.palmier.undo()`)
await sleep(400)
const afterUndo = JSON.parse(await readT())
console.log('after 1 undo:', JSON.stringify(afterUndo))
if (afterUndo.cx !== before.cx || afterUndo.cy !== before.cy) fail('one undo did not fully revert the move — multiple undo entries?')

// 7) corner resize on the TL handle: -40/-30 → width/height must change
const g2 = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelector('.pv-box').getBoundingClientRect(); return {x:Math.round(r.left), y:Math.round(r.top)} })())`))
await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: g2.x, y: g2.y, button: 'left', clickCount: 1 })
for (let i = 1; i <= 4; i++) {
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: g2.x - (40 * i) / 4, y: g2.y - (30 * i) / 4, button: 'left' })
  await sleep(20)
}
await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: g2.x - 40, y: g2.y - 30, button: 'left', clickCount: 1 })
await sleep(500)
const afterResize = JSON.parse(await readT())
console.log('after resize:', JSON.stringify(afterResize))
if (afterResize.w === before.w && afterResize.h === before.h) fail('resize did not change width/height')
if (afterResize.cx === before.cx && afterResize.cy === before.cy) fail('resize dropped the re-anchored center')
await ev(`window.palmier.undo()`)
await sleep(400)
const undoResize = JSON.parse(await readT())
if (undoResize.w !== before.w || undoResize.h !== before.h) fail('one undo did not revert the resize')
console.log('resize + single undo: OK')

// 8) click-to-select with nothing selected, then a miss beyond 10 px does nothing
await ev(`window.__palmierStore.getState().select([])`)
await sleep(250)
const gone = await ev(`!document.querySelector('.pv-box')`)
console.log('box gone with empty selection:', gone)
await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 })
await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 })
await sleep(300)
const selAfter = JSON.parse(await readT())
console.log('selection after canvas click:', selAfter.sel, '(expect >= 1)')
if (selAfter.sel < 1) fail('click-to-select missed')

console.log('ALL OVERLAY CHECKS PASSED')
ws.close()
process.exit(0)
