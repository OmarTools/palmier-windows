// Crop overlay end-to-end: toggle enters crop mode (transform layer swaps out) →
// corner resize commits one undoable step → pan preserves the window size → aspect
// lock keeps the pixel ratio → reset/Escape/Return/selection-change exits →
// click-to-select is dead while crop mode is up.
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
const press = (x, y) => call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
const move = async (x1, y1, x2, y2, steps) => {
  for (let i = 1; i <= steps; i++) {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps, button: 'left' })
    await sleep(20)
  }
}
const release = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
const tap = async (x, y) => { await press(x, y); await sleep(40); await release(x, y) }
const key = (k) => ev(`(window.dispatchEvent(new KeyboardEvent('keydown', {key:${JSON.stringify(k)}, bubbles:true})), 'sent')`)

// --- setup: find a video clip + a text clip + the canvas rect -------------------
const info = await ev(`JSON.stringify((()=>{ const st = window.__palmierStore.getState(); const doc = st.snapshot && st.snapshot.doc; if(!doc) return {err:'no doc'}; const tl = doc.timelines.find(t=>t.id===st.activeTimelineId) || doc.timelines[0]; const clips = tl.tracks.flatMap(tr=>tr.clips.map(c=>({id:c.id, mt:c.mediaType}))); const entry = (st.snapshot.manifest.entries||[]).find(e=>e.id===''); return { name: tl.name, w: tl.width, h: tl.height, clips } })())`)
if (info.startsWith('EXC')) fail(info)
const base = JSON.parse(info)
console.log('project:', base.name, base.w + 'x' + base.h, 'clips:', base.clips.length)
const vid = base.clips.find((c) => c.mt === 'video' || c.mt === 'image')
const txt = base.clips.find((c) => c.mt === 'text')
if (!vid) fail('no video/image clip')
console.log('video:', vid.id, '| text:', txt && txt.id)

const readS = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; let out=null; for(const tr of tl.tracks){ const c=tr.clips.find(x=>x.id==='${vid.id}'); if(c) out={ crop:{ l:+c.crop.left.toFixed(4), t:+c.crop.top.toFixed(4), r:+c.crop.right.toFixed(4), b:+c.crop.bottom.toFixed(4) }, kf:(c.cropTrack&&c.cropTrack.keyframes||[]).length, undo:st.snapshot.canUndo, sel:st.selection.slice(), cropEditing:st.cropEditing, aspect:st.cropAspect }; } return out })())`)
const readDims = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; let out=null; for(const tr of tl.tracks){ const c=tr.clips.find(x=>x.id==='${vid.id}'); if(c){ const e=(st.snapshot.manifest.entries||[]).find(x=>x.id===c.mediaRef); out={ w:e&&e.sourceWidth||0, h:e&&e.sourceHeight||0, mt:c.mediaType }; } } return out })())`)

await ev(`window.__palmierStore.getState().select(['${vid.id}'])`)
await sleep(400)
const domBefore = await ev(`JSON.stringify({ box: !!document.querySelector('.pv-box'), cr: !!document.querySelector('.cr-group'), cropEditing: window.__palmierStore.getState().cropEditing })`)
console.log('before:', domBefore)
const db = JSON.parse(domBefore)
if (db.cropEditing) { await key('Escape'); await sleep(200) }
if (!JSON.parse(await ev(`JSON.stringify({box:!!document.querySelector('.pv-box')})`)).box) fail('transform layer not up before entering crop mode')

// --- 1) toggle ON: crop layer replaces the transform layer ------------------------
const dims = JSON.parse(await readDims())
console.log('source dims:', dims)
await ev(`document.querySelector('[title="Edit crop on canvas"]').click()`)
await sleep(350)
const dom = await ev(`JSON.stringify({ cr:!!document.querySelector('.cr-group'), box:!!document.querySelector('.pv-box'), handles:document.querySelectorAll('.cr-handle').length, dims:document.querySelectorAll('.cr-dim').length, thirds:document.querySelectorAll('.cr-third').length, border:document.querySelectorAll('.cr-border').length, pan:document.querySelectorAll('.cr-pan').length, editing:window.__palmierStore.getState().cropEditing })`)
console.log('crop DOM:', dom)
const d = JSON.parse(dom)
if (!d.cr) fail('cr-group did not render')
if (d.box) fail('transform box still rendered during crop mode')
if (d.handles !== 4 || d.dims !== 4 || d.thirds !== 4 || d.border !== 1 || d.pan !== 1) fail('crop overlay parts wrong: ' + dom)
if (!d.editing) fail('store cropEditing not set by toggle')

// geometry: the group IS the clip box (identity crop → group rect = clip rect)
const geom = await ev(`JSON.stringify((()=>{const r=document.querySelector('.cr-group').getBoundingClientRect(); const c=document.querySelector('.preview-canvas').getBoundingClientRect(); return {x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),cw:c.width,ch:c.height} })())`)
const g = JSON.parse(geom)
console.log('clip rect:', g)

const start = JSON.parse(await readS())
console.log('start:', JSON.stringify(start))
if (start.crop.l !== 0 || start.crop.t !== 0 || start.crop.r !== 0 || start.crop.b !== 0) console.log('NOTE: crop was not identity at start:', JSON.stringify(start.crop))

// --- 2) corner resize: TL handle +100/+60 → live preview only, one commit ---------
const hRect = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelectorAll('.cr-handle')[0].getBoundingClientRect(); return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)} })())`))
console.log('TL handle at:', hRect)
// flicker + screenshot mid-drag (dim bands visible)
await ev(`(()=>{ if (window.__flick) return 'already'; const d=document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
await sleep(200)
await press(hRect.x, hRect.y)
await move(hRect.x, hRect.y, hRect.x + 100, hRect.y + 60, 5)
await sleep(120)
const midCrop = JSON.parse(await readS())
const midBox = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelector('.cr-pan').getBoundingClientRect(); return {x:Math.round(r.left),y:Math.round(r.top)} })())`))
console.log('mid-drag store crop:', JSON.stringify(midCrop.crop), '| cr-pan at:', midBox)
if (midCrop.crop.l !== start.crop.l || midCrop.crop.t !== start.crop.t) fail('store changed during corner drag — not preview-only!')
let shot = null
for (let attempt = 0; attempt < 6 && !shot; attempt++) {
  try { shot = await call('Page.captureScreenshot', attempt % 2 ? { format: 'png', fromSurface: false } : { format: 'png' }) }
  catch (e) { console.log('capture attempt ' + (attempt + 1) + ' failed: ' + e.message); await sleep(600) }
}
if (!shot) fail('Page.captureScreenshot kept failing')
const fs = await import('fs')
fs.writeFileSync('tmp/ui-54.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-54.png', fs.statSync('tmp/ui-54.png').size, 'bytes')
await release(hRect.x + 100, hRect.y + 60)
await sleep(500)
const afterCorner = JSON.parse(await readS())
console.log('after corner commit:', JSON.stringify(afterCorner.crop))
const expL = Math.min(start.crop.l + 100 / g.w, 0.95 - start.crop.r)
const expT = Math.min(start.crop.t + 60 / g.h, 0.95 - start.crop.b)
if (Math.abs(afterCorner.crop.l - expL) > 0.01) fail('corner resize left inset wrong: ' + afterCorner.crop.l + ' expected ~' + expL)
if (Math.abs(afterCorner.crop.t - expT) > 0.01) fail('corner resize top inset wrong: ' + afterCorner.crop.t + ' expected ~' + expT)
if (!afterCorner.undo) fail('corner commit not undoable')
if (afterCorner.crop.r !== 0 || afterCorner.crop.b !== 0) fail('TL resize moved the opposite edges')

// --- 3) pan: window slides, size preserved, again one commit ---------------------
const panC = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelector('.cr-pan').getBoundingClientRect(); return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)} })())`))
await press(panC.x, panC.y)
await move(panC.x, panC.y, panC.x - 60, panC.y - 40, 5)
const midPan = JSON.parse(await readS())
if (midPan.crop.l !== afterCorner.crop.l || midPan.crop.t !== afterCorner.crop.t) fail('store changed during pan — not preview-only!')
await release(panC.x - 60, panC.y - 40)
await sleep(500)
const afterPan = JSON.parse(await readS())
console.log('after pan commit:', JSON.stringify(afterPan.crop))
const sizeA = afterCorner.crop.l + afterCorner.crop.r
const sizeB = afterPan.crop.l + afterPan.crop.r
const sizeAv = afterCorner.crop.t + afterCorner.crop.b
const sizeBv = afterPan.crop.t + afterPan.crop.b
if (Math.abs(sizeA - sizeB) > 1e-6 || Math.abs(sizeAv - sizeBv) > 1e-6) fail('pan changed the window size (l+r / t+b must be invariant)')
if (!(afterPan.crop.l < afterCorner.crop.l)) fail('pan did not move left')

// --- 4) one undo per gesture ------------------------------------------------------
await ev(`window.palmier.undo()`)
await sleep(400)
const undoPan = JSON.parse(await readS())
if (Math.abs(undoPan.crop.l - afterCorner.crop.l) > 1e-6 || Math.abs(undoPan.crop.t - afterCorner.crop.t) > 1e-6) fail('one undo did not revert the pan to the corner state — multiple entries?')
await ev(`window.palmier.undo()`)
await sleep(400)
const undoAll = JSON.parse(await readS())
if (undoAll.crop.l !== 0 || undoAll.crop.t !== 0 || undoAll.crop.r !== 0 || undoAll.crop.b !== 0) fail('undo did not fully restore identity crop')
console.log('single-undo-per-gesture: OK')

// --- 5) aspect preset 1:1 refits, then a locked drag keeps the pixel ratio --------
const setSel = await ev(`(function(){ const s=document.querySelector('.cr-aspect'); if(!s) return 'no select'; const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set; setter.call(s,'1x1'); s.dispatchEvent(new Event('change',{bubbles:true})); return 'set' })()`)
console.log('preset set:', setSel)
await sleep(500)
const afterPreset = JSON.parse(await readS())
console.log('after 1:1 preset:', JSON.stringify(afterPreset.crop), 'lock:', JSON.stringify(afterPreset.aspect))
if (afterPreset.aspect.kind !== 'fixed' || afterPreset.aspect.w !== 1 || afterPreset.aspect.h !== 1) fail('lock not set to 1:1')
if (dims.w > 0 && dims.h > 0) {
  const sa = dims.w / dims.h
  const exp = sa > 1 ? { l: (1 - 1 / sa) / 2, r: (1 - 1 / sa) / 2, t: 0, b: 0 } : { l: 0, r: 0, t: (1 - sa) / 2, b: (1 - sa) / 2 }
  if (Math.abs(afterPreset.crop.l - exp.l) > 0.01 || Math.abs(afterPreset.crop.t - exp.t) > 0.01) fail('1:1 preset crop refit wrong: ' + JSON.stringify(afterPreset.crop))
}
// locked corner drag: +80 horizontal only — pixel ratio must stay 1
const h2 = JSON.parse(await ev(`JSON.stringify((()=>{const r=document.querySelectorAll('.cr-handle')[0].getBoundingClientRect(); return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)} })())`))
await press(h2.x, h2.y)
await move(h2.x, h2.y, h2.x + 80, h2.y, 5)
await release(h2.x + 80, h2.y)
await sleep(500)
const afterLocked = JSON.parse(await readS())
console.log('after locked drag:', JSON.stringify(afterLocked.crop))
if (dims.w > 0 && dims.h > 0) {
  const visW = 1 - afterLocked.crop.l - afterLocked.crop.r
  const visH = 1 - afterLocked.crop.t - afterLocked.crop.b
  const ratio = (visW * dims.w) / (visH * dims.h)
  console.log('crop pixel ratio after locked drag:', ratio.toFixed(4))
  if (Math.abs(ratio - 1) > 0.02) fail('aspect lock broke: pixel ratio ' + ratio)
  if (Math.abs(visW - (1 - afterPreset.crop.l - afterPreset.crop.r)) < 1e-6) fail('locked drag did not change the size at all')
}
// final screenshot: square crop with dim bands
await ev(`(()=>{ if (window.__flick) return 'already'; const d=document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
await sleep(200)
let shot2 = null
for (let attempt = 0; attempt < 6 && !shot2; attempt++) {
  try { shot2 = await call('Page.captureScreenshot', attempt % 2 ? { format: 'png', fromSurface: false } : { format: 'png' }) }
  catch (e) { await sleep(600) }
}
if (shot2) { fs.writeFileSync('tmp/ui-55.png', Buffer.from(shot2.data, 'base64')); console.log('wrote tmp/ui-55.png', fs.statSync('tmp/ui-55.png').size, 'bytes') }
await ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)

// --- 6) reset → identity + Freeform, one undoable step ----------------------------
await ev(`document.querySelector('[title="Reset: Crop"]').click()`)
await sleep(500)
const afterReset = JSON.parse(await readS())
console.log('after reset:', JSON.stringify(afterReset.crop), 'lock:', JSON.stringify(afterReset.aspect))
if (afterReset.crop.l !== 0 || afterReset.crop.t !== 0 || afterReset.crop.r !== 0 || afterReset.crop.b !== 0) fail('reset did not restore identity crop')
if (afterReset.aspect.kind !== 'free') fail('reset did not free the aspect lock')

// --- 7) Escape exits crop mode, transform layer returns ---------------------------
await key('Escape')
await sleep(300)
const escDom = JSON.parse(await ev(`JSON.stringify({ cr:!!document.querySelector('.cr-group'), box:!!document.querySelector('.pv-box'), editing:window.__palmierStore.getState().cropEditing })`))
console.log('after Escape:', escDom)
if (escDom.cr || escDom.editing || !escDom.box) fail('Escape did not exit crop mode cleanly')

// --- 8) click-to-select is dead while crop mode is up ------------------------------
await ev(`document.querySelector('[title="Edit crop on canvas"]').click()`)
await sleep(350)
const txtPos = txt ? JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]; for(const tr of tl.tracks){ const c=tr.clips.find(x=>x.id==='${txt.id}'); if(c){ const cv=document.querySelector('.preview-canvas').getBoundingClientRect(); return { x: Math.round(cv.left + c.transform.centerX*cv.width), y: Math.round(cv.top + c.transform.centerY*cv.height) } } } return null })())`)) : null
if (txtPos) {
  console.log('clicking over the text clip at:', txtPos)
  await tap(txtPos.x, txtPos.y)
  await sleep(300)
  const afterTap = JSON.parse(await readS())
  console.log('selection after canvas tap in crop mode:', afterTap.sel)
  if (afterTap.sel.length !== 1 || afterTap.sel[0] !== vid.id) fail('click-to-select fired during crop mode!')
  if (!afterTap.cropEditing) fail('crop mode ended by a tap — it should stay up')
} else console.log('no text clip — skipping tap-guard check')

// --- 9) Return exits too ------------------------------------------------------------
await key('Enter')
await sleep(300)
const enterDom = JSON.parse(await ev(`JSON.stringify({ cr:!!document.querySelector('.cr-group'), editing:window.__palmierStore.getState().cropEditing, box:!!document.querySelector('.pv-box') })`))
console.log('after Return:', enterDom)
if (enterDom.cr || enterDom.editing || !enterDom.box) fail('Return did not exit crop mode')

// --- 10) a selection change exits crop mode (Inspector onChange port) ---------------
if (txt) {
  await ev(`document.querySelector('[title="Edit crop on canvas"]').click()`)
  await sleep(350)
  const entered = await ev(`window.__palmierStore.getState().cropEditing`)
  if (entered !== true) fail('could not re-enter crop mode: ' + entered)
  await ev(`window.__palmierStore.getState().select(['${txt.id}'])`)
  await sleep(350)
  const afterSel = JSON.parse(await ev(`JSON.stringify({ editing:window.__palmierStore.getState().cropEditing, cr:!!document.querySelector('.cr-group') })`))
  console.log('after selection change:', afterSel)
  if (afterSel.editing || afterSel.cr) fail('selection change did not exit crop mode')
}

// --- cleanup: restore selection, unwind the test commits -----------------------------
await ev(`window.__palmierStore.getState().select(['${vid.id}'])`)
await sleep(300)
for (let i = 0; i < 3; i++) { await ev(`window.palmier.undo()`); await sleep(350) }
const final = JSON.parse(await readS())
console.log('final:', JSON.stringify(final))
if (final.crop.l !== 0 || final.crop.t !== 0 || final.crop.r !== 0 || final.crop.b !== 0) fail('cleanup left a non-identity crop: ' + JSON.stringify(final.crop))
const finalDom = await ev(`JSON.stringify({ box:!!document.querySelector('.pv-box'), cr:!!document.querySelector('.cr-group'), editing:window.__palmierStore.getState().cropEditing, lock:JSON.stringify(window.__palmierStore.getState().cropAspect) })`)
console.log('final DOM:', finalDom)

console.log('ALL CROP CHECKS PASSED')
ws.close()
process.exit(0)
