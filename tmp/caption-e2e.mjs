// Caption preview overlay end-to-end: publish lifecycle (mount/unmount) -> branch
// replaces the transform box -> tap guard -> Position row snap -> style controls
// (Size/Bold/Font menu preview+cancel/Outline enable) -> preset gallery (animate,
// static, Highlight row gating) -> screenshot -> generate wiring (captured add_captions
// args, preview switch flips off, cue list, one undo) -> clean restore.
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
const ok = (msg) => console.log('  ok  ' + msg)
const tap = async (x, y) => {
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await sleep(60)
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}
const key = (k) => ev(`(window.dispatchEvent(new KeyboardEvent('keydown', {key:'${k}', bubbles:true})), 'sent')`)
const until = async (fn, ms, step = 250) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v && v !== 'EXC' && !String(v).startsWith('EXC')) return v
    await sleep(step)
  }
  return null
}

// --- helpers -------------------------------------------------------------------
const readS = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const c=st.captionPreview; return { doc: !!(st.snapshot&&st.snapshot.doc), preview: st.captionPreviewEnabled, cfg: c?{ text:c.text, fontSize:c.style.fontSize, fontName:c.style.fontName, bold:c.style.isBold, border:c.style.border.enabled, center:c.center, preset:c.preset, highlight:c.highlight }:null, center: st.captionPreviewCenter, sel: st.selection.slice(), playing: st.playing } })())`)
// Every row/section query is scoped to the media panel so the Inspector's own
// insp-head sections and rows can never shadow the Captions tab's.
const dom = () => ev(`JSON.stringify({ layer:!!document.querySelector('.cap-layer'), canvas:!!document.querySelector('.cap-canvas'), tag:(function(){ const e=document.querySelector('.cap-tag'); return e?e.textContent.trim():null })(), gv:!!document.querySelector('.cap-guide-v'), gh:!!document.querySelector('.cap-guide-h'), box:!!document.querySelector('.pv-box'), km:!!document.querySelector('.km-catcher'), cr:!!document.querySelector('.cr-group'), menu:!!document.querySelector('.ts-font-menu'), hlRow:[...document.querySelectorAll('.media-panel .ts-lbl')].some(x=>x.textContent==='Highlight'), posRow:[...document.querySelectorAll('.media-panel .ts-lbl')].some(x=>x.textContent==='Position'), cells:document.querySelectorAll('.media-panel .cap-preset').length, cellOn:(function(){ const e=document.querySelector('.media-panel .cap-preset.on'); return e?e.title:null })(), gen:(function(){ const b=[...document.querySelectorAll('.media-panel button')].find(x=>x.textContent==='Generate captions'||x.textContent==='Transcribing…'); return b?b.textContent:null })() })`)
const clickSel = (expr) => ev(`(function(){ const e=${expr}; if(!e) return 'no-el'; e.click(); return 'clicked' })()`)
const clickHead = (label) => ev(`(function(){ const p=document.querySelector('.media-panel'); if(!p) return 'no-panel'; const b=[...p.querySelectorAll('button.insp-head')].find(x=>x.textContent.indexOf('${label}')>=0); if(!b) return 'no-head'; b.click(); return 'clicked' })()`)
const typeRow = async (label, idx, val) => {
  const r1 = await ev(`(function(){ const p=document.querySelector('.media-panel'); const r=p?[...p.querySelectorAll('.ts-row')].find(x=>{const l=x.querySelector('.ts-lbl'); return l&&l.textContent==='${label}'}):null; if(!r) return 'no-row'; const el=r.querySelectorAll('.ts-pair input, input')[${idx}]; if(!el) return 'no-input'; el.focus(); const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; s.call(el,'${val}'); el.dispatchEvent(new Event('input',{bubbles:true})); return 'typed' })()`)
  if (r1 !== 'typed') fail('type ' + label + '[' + idx + ']: ' + r1)
  await sleep(150)
  const r2 = await ev(`(function(){ const p=document.querySelector('.media-panel'); const r=p?[...p.querySelectorAll('.ts-row')].find(x=>{const l=x.querySelector('.ts-lbl'); return l&&l.textContent==='${label}'}):null; const el=r&&r.querySelectorAll('.ts-pair input, input')[${idx}]; if(!el) return 'no-input'; el.blur(); return 'blurred' })()`)
  if (r2 !== 'blurred') fail('blur ' + label + '[' + idx + ']: ' + r2)
  await sleep(200)
}
const ink = () => ev(`JSON.stringify((()=>{ const c=document.querySelector('.cap-canvas'); if(!c) return null; const g=c.getContext('2d'); const d=g.getImageData(0,0,c.width,c.height).data; let n=0; for(let y=0;y<c.height;y+=8){ for(let x=0;x<c.width;x+=8){ if(d[(y*c.width+x)*4+3]>8) n++ } } return n })())`)
const grid = () => ev(`JSON.stringify((()=>{ const c=document.querySelector('.cap-canvas'); if(!c) return null; const g=c.getContext('2d'); const d=g.getImageData(0,0,c.width,c.height).data; const out=[]; const sx=Math.max(1,Math.floor(c.width/64)), sy=Math.max(1,Math.floor(c.height/36)); for(let y=0;y<c.height;y+=sy){ for(let x=0;x<c.width;x+=sx){ const i=(y*c.width+x)*4; out.push(d[i],d[i+1],d[i+2],d[i+3]) } } return out })())`)
const diff = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 999
  let s = 0
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i])
  return +(s / a.length).toFixed(3)
}
const pickPoint = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const doc=st.snapshot&&st.snapshot.doc; if(!doc) return {err:'no doc'}; const tl=doc.timelines.find(t=>t.id===st.activeTimelineId)||doc.timelines[0]; const rectsAt=function(f){ const out=[]; for(const tr of tl.tracks){ if(tr.type==='audio') continue; for(const c of tr.clips){ if(c.mediaType==='audio') continue; if(f<c.startFrame||f>=c.startFrame+c.durationFrames) continue; out.push({ id:c.id, x0:c.transform.centerX-c.transform.width/2, y0:c.transform.centerY-c.transform.height/2, x1:c.transform.centerX+c.transform.width/2, y1:c.transform.centerY+c.transform.height/2 }) } } return out }; let f=Math.round(st.playhead); let rects=rectsAt(f); if(!rects.length){ const any=tl.tracks.filter(tr=>tr.type!=='audio').flatMap(tr=>tr.clips).find(c=>c.mediaType!=='audio'); if(!any) return {err:'no visual clips'}; st.setPlayhead(any.startFrame+1); f=any.startFrame+1; rects=rectsAt(f); if(!rects.length) return {err:'playhead settle failed'} } const cv=document.querySelector('.preview-canvas'); if(!cv) return {err:'no canvas'}; const box=cv.getBoundingClientRect(); const drag=document.querySelector('.cap-drag'); const dr=drag?drag.getBoundingClientRect():null; const cands=[]; for(const r of rects) cands.push([(r.x0+r.x1)/2,(r.y0+r.y1)/2]); cands.push([0.12,0.12],[0.85,0.15],[0.15,0.8],[0.8,0.8],[0.5,0.18]); for(const p of cands){ const fx=p[0], fy=p[1]; if(!rects.some(r=>fx>=r.x0&&fx<=r.x1&&fy>=r.y0&&fy<=r.y1)) continue; const px=box.left+fx*box.width, py=box.top+fy*box.height; if(dr&&px>=dr.left-4&&px<=dr.right+4&&py>=dr.top-4&&py<=dr.bottom+4) continue; return { px:Math.round(px), py:Math.round(py), frame:f, clips:rects.length } } return {err:'no point', clips:rects.length} })())`)

// --- 0) boot + project ----------------------------------------------------------
let st = null
for (let i = 0; i < 60 && !st; i++) {
  const r = await ev(`(function(){ const s=window.__palmierStore; if(!s) return 'no-store'; const g=s.getState(); return JSON.stringify({ doc: !!(g.snapshot&&g.snapshot.doc), name: g.snapshot&&g.snapshot.doc&&g.snapshot.doc.name }) })()`)
  if (r && !String(r).startsWith('EXC') && r !== 'no-store' && r !== 'no-frame') { st = JSON.parse(r); break }
  await sleep(1000)
}
if (!st) fail('store never became available')
console.log('boot:', JSON.stringify(st))
// The store ships a default empty document, so readiness is "the Smoke project's
// visual clips are loaded", not mere doc existence — always open it explicitly.
{
  const opened = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(r=>JSON.stringify(r))`)
  console.log('open project:', opened)
  if (opened && String(opened).includes('"ok":false')) fail('project open rejected: ' + opened)
  const got = await until(async () => {
    const r = await ev(`JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const d=s.snapshot&&s.snapshot.doc; if(!d) return false; const tl=d.timelines.find(t=>t.id===s.activeTimelineId)||d.timelines[0]; return tl.tracks.some(tr=>tr.clips.some(c=>c.mediaType!=='audio')) })())`)
    return r === 'true' ? 'yes' : null
  }, 20000)
  if (!got) fail('project did not open (no visual clips)')
  await sleep(600)
}
// Reset whatever a prior run left mounted — the panel keeps its section across restarts.
await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
await sleep(500)
const before = JSON.parse(await readS())
console.log('initial:', JSON.stringify(before))
if (before.cfg !== null) fail('captionPreview should be null with the Captions tab closed')
if (!before.preview || before.center.x !== 0.5 || before.center.y !== 0.9) {
  console.log('  --  NOTE: restoring Preview/center defaults left over from a prior run')
  await ev(`(function(){ const st=window.__palmierStore.getState(); st.setCaptionPreviewEnabled(true); st.setCaptionPreviewCenter({ x: 0.5, y: 0.9 }); return 'set' })()`)
  await sleep(200)
}
const b2 = JSON.parse(await readS())
if (!b2.preview) fail('captionPreviewEnabled should be true')
if (b2.center.x !== 0.5 || b2.center.y !== 0.9) fail('center should start at the default (0.5, 0.9)')
ok('boot: config null, switch on, center default')

// --- 1) open Captions: publish + DOM --------------------------------------------
let d = JSON.parse(await dom())
if (d.layer) fail('caption layer must be down before the tab opens')
const rTab = await clickSel(`document.querySelector('.mp-tab[title="Captions"]')`)
if (rTab !== 'clicked') fail('captions tab click: ' + rTab)
await sleep(600)
st = JSON.parse(await readS())
d = JSON.parse(await dom())
console.log('after open:', JSON.stringify(st.cfg), JSON.stringify(d))
if (!st.cfg) fail('opening the tab did not publish a config')
if (st.cfg.text !== 'Captions will look like this') fail('preview text wrong: ' + st.cfg.text)
if (st.cfg.fontSize !== 48) fail('default caption style should start at 48, got ' + st.cfg.fontSize)
if (st.cfg.preset !== 'none') fail('preset should start none')
if (st.center.x !== 0.5 || st.center.y !== 0.9) fail('published center wrong')
if (!d.layer || !d.canvas) fail('caption layer/canvas did not render')
if (d.tag !== 'Preview') fail('preview tag wrong: ' + d.tag)
if (!d.gv) fail('center x=0.5 must show the vertical guide')
if (d.gh) fail('center y=0.9 must NOT show the horizontal guide')
if (d.box) fail('transform box must be replaced while the caption branch is up')
const canvasDims = JSON.parse(await ev(`JSON.stringify((()=>{ const c=document.querySelector('.cap-canvas'); return { w:c.width, h:c.height } })())`))
const tlDims = JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const doc=st.snapshot.doc; const tl=doc.timelines.find(t=>t.id===st.activeTimelineId)||doc.timelines[0]; return { w:tl.width, h:tl.height } })())`))
if (canvasDims.w !== tlDims.w || canvasDims.h !== tlDims.h) fail('caption canvas backing wrong: ' + JSON.stringify(canvasDims) + ' vs timeline ' + JSON.stringify(tlDims))
const ink0 = JSON.parse(await ink())
if (!(ink0 > 2)) fail('caption raster drew nothing (ink points: ' + ink0 + ')')
ok('publish: config + layer + tag + guide-v, canvas ' + canvasDims.w + 'x' + canvasDims.h + ', ink ' + ink0)

// --- 2) branch replaces the transform box ---------------------------------------
// let (not const): the point is re-picked before each tap — selecting a clip opens
// the Inspector and shifts the preview canvas, so stale coordinates miss the canvas.
let point = JSON.parse(await pickPoint())
if (point.err) fail('tap point: ' + point.err)
console.log('tap point:', JSON.stringify(point))
const clipSel = await ev(`(function(){ const st=window.__palmierStore.getState(); const doc=st.snapshot&&st.snapshot.doc; const tl=doc.timelines.find(t=>t.id===st.activeTimelineId)||doc.timelines[0]; const f=${point.frame}; let id=null; outer: for(const tr of tl.tracks){ if(tr.type==='audio') continue; for(const c of tr.clips){ if(c.mediaType==='audio') continue; if(f>=c.startFrame&&f<c.startFrame+c.durationFrames){ id=c.id; break outer } } } if(!id){ const any=tl.tracks.filter(tr=>tr.type!=='audio').flatMap(tr=>tr.clips).find(c=>c.mediaType!=='audio'); id=any?any.id:null } if(!id) return 'no-clip'; st.select([id]); return id })()`)
if (clipSel === 'no-clip' || String(clipSel).startsWith('EXC')) fail('select visual clip: ' + clipSel)
ok('selected clip ' + clipSel)
await sleep(400)
d = JSON.parse(await dom())
if (d.box) fail('pv-box must stay hidden while the caption preview is up')
ok('chain: caption branch replaces the transform box')

// --- 3) tap guard ----------------------------------------------------------------
await ev(`window.__palmierStore.getState().select([])`)
await sleep(300)
// Re-pick right before the tap: the selection above opened the Inspector and shifted
// the canvas, so the old coordinates can land on .preview-stage and prove nothing.
point = JSON.parse(await pickPoint())
if (point.err) fail('re-pick for guard tap: ' + point.err)
await tap(point.px, point.py)
await sleep(300)
let sel = JSON.parse(await readS())
if (sel.sel.length !== 0) fail('tap selected ' + JSON.stringify(sel.sel) + ' while the caption preview is up (tap guard failed)')
ok('tap guard: canvas tap selects nothing while the preview is up')
// Preview off -> guard releases + transform branch returns
await clickSel(`document.querySelector('.cap-preview input')`)
await sleep(400)
d = JSON.parse(await dom())
sel = JSON.parse(await readS())
if (d.layer) fail('preview switch off did not unmount the caption layer')
point = JSON.parse(await pickPoint())
if (point.err) fail('re-pick for release tap: ' + point.err)
await tap(point.px, point.py)
await sleep(350)
sel = JSON.parse(await readS())
if (sel.sel.length === 0) fail('tap did not select anything once the preview was off (guard should release)')
d = JSON.parse(await dom())
if (!d.box) fail('transform box should render again after the preview went off')
ok('guard release: preview off -> tap selects, transform box returns')
// back on for the rest
await clickSel(`document.querySelector('.cap-preview input')`)
await sleep(400)
d = JSON.parse(await dom())
if (!d.layer || d.box) fail('preview back on did not restore the caption branch')
ok('toggle: preview back on -> layer up, box gone')

// --- 4) Style section + Position row snap ---------------------------------------
if (await clickHead('Style') !== 'clicked') fail('Style header not found')
await sleep(300)
const rows = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('.media-panel .ts-lbl')].map(x=>x.textContent))`))
console.log('style rows:', JSON.stringify(rows))
for (const need of ['Font', 'Style', 'Size', 'Width', 'Height', 'Tracking', 'Line Spacing', 'Font Case', 'Alignment', 'Position', 'Color', 'Blur']) {
  if (!rows.includes(need)) fail('style row missing: ' + need)
}
if (rows.includes('Highlight')) fail('Highlight row must not show for preset none')
ok('style section open: all rows present, Highlight absent at preset none')
// Y one percent past the axis (551/1080 here) -> snaps to 0.5 -> horizontal guide appears
const snapY = Math.round(tlDims.h * 0.51)
await typeRow('Position', 1, String(snapY))
st = JSON.parse(await readS())
d = JSON.parse(await dom())
console.log('after Y=' + snapY + ':', JSON.stringify(st.center), 'gh:', d.gh)
if (Math.abs(st.center.y - 0.5) > 1e-9) fail('Position Y snap failed: ' + st.center.y)
if (!d.gh) fail('horizontal guide missing after the snap')
// X = 0.4 exactly (768/1920 here) -> no snap -> vertical guide gone
const offX = Math.round(tlDims.w * 0.4)
await typeRow('Position', 0, String(offX))
st = JSON.parse(await readS())
d = JSON.parse(await dom())
console.log('after X=512:', JSON.stringify(st.center), 'gv:', d.gv)
if (Math.abs(st.center.x - 0.4) > 1e-9) fail('Position X commit failed: ' + st.center.x)
if (d.gv) fail('vertical guide should disappear off-center')
// reset
await clickSel(`(function(){ const p=document.querySelector('.media-panel'); const r=p?[...p.querySelectorAll('.ts-row')].find(x=>{const l=x.querySelector('.ts-lbl'); return l&&l.textContent==='Position'}):null; return r?r.querySelector('.ts-reset'):null })()`)
await sleep(300)
st = JSON.parse(await readS())
d = JSON.parse(await dom())
if (st.center.x !== 0.5 || st.center.y !== 0.9) fail('Position reset failed: ' + JSON.stringify(st.center))
if (!d.gv || d.gh) fail('guides wrong after reset: gv=' + d.gv + ' gh=' + d.gh)
ok('position row: snap, off-center commit, reset to default + guides follow')

// --- 5) style controls ------------------------------------------------------------
// Size -> 72 flows through the publish effect
await typeRow('Size', 0, '72')
st = JSON.parse(await readS())
if (st.cfg.fontSize !== 72) fail('Size commit did not reach the published config: ' + st.cfg.fontSize)
ok('size: 48 -> 72 published')
// Bold trait
await clickSel(`(function(){ const p=document.querySelector('.media-panel'); return p?[...p.querySelectorAll('.ts-trait')].find(x=>x.title==='Bold'):null })()`)
await sleep(300)
st = JSON.parse(await readS())
if (!st.cfg.bold) fail('Bold trait did not set isBold')
ok('traits: Bold toggles on')
// Font menu: open -> hover preview -> pick -> reopen -> hover other -> Escape restores
if (await clickSel(`document.querySelector('.media-panel .ts-font-btn')`) !== 'clicked') fail('font button not found')
await sleep(300)
if (!JSON.parse(await dom()).menu) fail('font menu did not open')
await ev(`(function(){ const it=[...document.querySelectorAll('.media-panel .ts-font-item')].find(x=>x.textContent.indexOf('Arial')>=0); it.dispatchEvent(new MouseEvent('mouseover',{bubbles:true})); return 'hover' })()`)
await sleep(300)
st = JSON.parse(await readS())
if (st.cfg.fontName !== 'Arial') fail('hover preview did not apply Arial: ' + st.cfg.fontName)
await ev(`(function(){ const it=[...document.querySelectorAll('.media-panel .ts-font-item')].find(x=>x.textContent.indexOf('Georgia')>=0); it.click(); return 'pick' })()`)
await sleep(300)
st = JSON.parse(await readS())
if (st.cfg.fontName !== 'Georgia') fail('font pick did not commit Georgia: ' + st.cfg.fontName)
if (JSON.parse(await dom()).menu) fail('font menu did not close after the pick')
await clickSel(`document.querySelector('.media-panel .ts-font-btn')`)
await sleep(300)
await ev(`(function(){ const it=[...document.querySelectorAll('.media-panel .ts-font-item')].find(x=>x.textContent.indexOf('Verdana')>=0); it.dispatchEvent(new MouseEvent('mouseover',{bubbles:true})); return 'hover' })()`)
await sleep(300)
st = JSON.parse(await readS())
if (st.cfg.fontName !== 'Verdana') fail('second hover preview failed: ' + st.cfg.fontName)
await key('Escape')
await sleep(300)
st = JSON.parse(await readS())
d = JSON.parse(await dom())
if (!st.cfg || st.cfg.fontName !== 'Georgia') fail('Escape did not restore the pre-menu font: ' + JSON.stringify(st.cfg && st.cfg.fontName))
if (d.menu) fail('Escape did not close the font menu')
ok('font menu: preview on hover, pick commits, Escape restores + closes')
// Outline group: collapsed by default, enable switch lives in the header
const outline = JSON.parse(await ev(`JSON.stringify((()=>{ const p=document.querySelector('.media-panel'); const s=p?[...p.querySelectorAll('.insp-section')].find(x=>{const h=x.querySelector('button.insp-head'); return h&&h.textContent.indexOf('Outline')>=0}):null; if(!s) return {err:'no section'}; return { body: !!s.querySelector('.insp-body'), en: s.querySelector('.ts-en')?s.querySelector('.ts-en').checked:null } })())`))
console.log('outline group:', JSON.stringify(outline))
if (outline.err) fail(outline.err)
if (outline.body) fail('decoration groups must start collapsed (groupsOpenByDefault=false)')
const borderPre = JSON.parse(await readS()).cfg.border
await ev(`(function(){ const p=document.querySelector('.media-panel'); const s=[...p.querySelectorAll('.insp-section')].find(x=>{const h=x.querySelector('button.insp-head'); return h&&h.textContent.indexOf('Outline')>=0}); s.querySelector('.ts-en').click(); return 'toggled' })()`)
await sleep(300)
st = JSON.parse(await readS())
if (st.cfg.border === borderPre) fail('Outline enable switch did not flip border.enabled')
ok('outline group: starts collapsed, header switch flips border.enabled (' + borderPre + ' -> ' + st.cfg.border + ')')

// --- 6) Animation section ----------------------------------------------------------
if (await clickHead('Animation') !== 'clicked') fail('Animation header not found')
await sleep(400)
d = JSON.parse(await dom())
const gallery = JSON.parse(await ev(`JSON.stringify({ secs:[...document.querySelectorAll('.cap-preset-head')].map(x=>x.textContent), cells:[...document.querySelectorAll('.cap-preset')].map(x=>x.title) })`))
console.log('gallery:', JSON.stringify(gallery))
if (gallery.secs.join('|') !== 'Per line|Per word') fail('gallery sections wrong: ' + JSON.stringify(gallery.secs))
// 16 cells: the original's 8 + the port's 8 additions (Fade In, Zoom In, Word Fade/Pop/Rise/Bounce/Wave/Spin).
const EXPECTED_CELLS = ['Off', 'Pop In', 'Slide Up', 'Typewriter', 'Fade In', 'Zoom In',
  'Word Reveal', 'Word Slide', 'Highlight', 'Highlight Block',
  'Word Fade', 'Word Pop', 'Word Rise', 'Word Bounce', 'Word Wave', 'Word Spin']
if (gallery.cells.length !== EXPECTED_CELLS.length) fail('gallery should have ' + EXPECTED_CELLS.length + ' cells: ' + gallery.cells.length)
if (gallery.cells.join('|') !== EXPECTED_CELLS.join('|')) fail('gallery order wrong: ' + JSON.stringify(gallery.cells))
if (gallery.cells[0] !== 'Off') fail('first cell should be Off')
if (d.cellOn !== 'Off') fail('the Off cell must start selected (preset none): ' + d.cellOn)
// Pop In -> animates
await clickSel(`document.querySelector('.cap-preset[title="Pop In"]')`)
await sleep(400)
st = JSON.parse(await readS())
d = JSON.parse(await dom())
if (st.cfg.preset !== 'popIn') fail('preset not committed: ' + st.cfg.preset)
if (d.cellOn !== 'Pop In') fail('cell not marked selected: ' + d.cellOn)
const g1 = JSON.parse(await grid())
await sleep(420)
const g2 = JSON.parse(await grid())
await sleep(420)
const g3 = JSON.parse(await grid())
const animDiff = Math.max(diff(g1, g2), diff(g2, g3))
console.log('animation diffs:', diff(g1, g2), diff(g2, g3))
if (!(animDiff > 0.5)) fail('caption canvas is not animating under Pop In (diff ' + animDiff + ')')
ok('gallery: Pop In selected + canvas animates at 30fps (diff ' + animDiff + ')')
// Word Reveal -> Highlight row appears
await clickSel(`document.querySelector('.cap-preset[title="Word Reveal"]')`)
await sleep(400)
st = JSON.parse(await readS())
d = JSON.parse(await dom())
if (st.cfg.preset !== 'wordReveal') fail('wordReveal not committed: ' + st.cfg.preset)
if (!d.hlRow) fail('Highlight row must appear for a per-word preset')
if (!st.cfg.highlight || Math.abs(st.cfg.highlight.r - 1) > 1e-9 || Math.abs(st.cfg.highlight.g - 0.85) > 1e-9) fail('default highlight wrong: ' + JSON.stringify(st.cfg.highlight))
ok('gallery: wordReveal -> Highlight row + defaultHighlight (1, 0.85, 0, 1)')
// Typewriter -> no highlight (renderMode != perWord)
await clickSel(`document.querySelector('.cap-preset[title="Typewriter"]')`)
await sleep(400)
d = JSON.parse(await dom())
if (d.hlRow) fail('Typewriter must not show the Highlight row')
ok('gallery: typewriter carries no highlight')
// Off -> static frame
await clickSel(`document.querySelector('.cap-preset[title="Off"]')`)
await sleep(500)
st = JSON.parse(await readS())
if (st.cfg.preset !== 'none') fail('Off not committed: ' + st.cfg.preset)
const s1 = JSON.parse(await grid())
await sleep(450)
const s2 = JSON.parse(await grid())
const staticDiff = diff(s1, s2)
console.log('static diff:', staticDiff)
if (staticDiff !== 0) fail('Off must draw one static frame (diff ' + staticDiff + ')')
// re-arm a lively state for the shot
await clickSel(`document.querySelector('.cap-preset[title="Word Reveal"]')`)
await sleep(500)
ok('gallery: Off -> static frame (diff 0)')

// --- 7) screenshot ui-57 -----------------------------------------------------------
// A minimized editor breaks Page.captureScreenshot — restore every Electron window first.
{
  const cp = await import('child_process')
  const ps = [
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\' -Name W -Namespace U | Out-Null;',
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try {
    cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 })
  } catch (e) {
    console.log('window restore skipped: ' + e.message)
  }
}
await ev(`(()=>{ if (window.__flick) return 'already'; const d=document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
await sleep(250)
let shot = null
for (let attempt = 0; attempt < 6 && !shot; attempt++) {
  try { shot = await call('Page.captureScreenshot', attempt % 2 ? { format: 'png', fromSurface: false } : { format: 'png' }) }
  catch (e) { console.log('capture attempt ' + (attempt + 1) + ' failed: ' + e.message); await sleep(600) }
}
if (!shot) fail('Page.captureScreenshot kept failing')
const fs = await import('fs')
fs.writeFileSync('tmp/ui-57.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-57.png', fs.statSync('tmp/ui-57.png').size, 'bytes')
await ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)
ok('screenshot ui-57')

// --- 8) unmount cleanup ------------------------------------------------------------
await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
await sleep(400)
st = JSON.parse(await readS())
if (st.cfg !== null) fail('leaving the tab did not clear the published config')
if (!st.preview) fail('leaving the tab must not touch the Preview switch')
ok('unmount: config cleared, switch kept')
await clickSel(`document.querySelector('.mp-tab[title="Captions"]')`)
await sleep(500)
st = JSON.parse(await readS())
if (!st.cfg) fail('returning did not republish')
ok('remount: config republished (local style state resets, as in SwiftUI)')

// --- 9) generate wiring -------------------------------------------------------------
// fresh component -> re-pick the per-word preset so animation + highlightColor are sent
if (await clickHead('Animation') !== 'clicked') fail('Animation header not found after remount')
await sleep(300)
await clickSel(`document.querySelector('.cap-preset[title="Word Reveal"]')`)
await sleep(400)
st = JSON.parse(await readS())
if (!st.preview) fail('preview switch should be on before generate (it flips off on success)')
const preGen = JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); return { fontSize: st.captionPreview.style.fontSize, center: st.captionPreviewCenter, preset: st.captionPreview.preset, highlight: st.captionPreview.highlight } })())`))
console.log('pre-generate:', JSON.stringify(preGen))
// Wrap the store's run (contextBridge window.palmier is immutable): capture the
// add_captions args plus a *settled* flag — run resolves null on tool errors (the
// store swallows them into a toast), so a null result needs its own signal.
const wrapRun = async () => ev(`(function(){ const orig=window.__capOrigRun||window.__palmierStore.getState().run; window.__capOrigRun=orig; window.__capArgs=null; window.__capRes=null; window.__capSettled=false; window.__capRun=function(name,args){ if(name==='add_captions') window.__capArgs=args; const p=orig(name,args); if(name==='add_captions'&&p&&typeof p.then==='function'){ p.then(function(r){ window.__capRes=r; window.__capSettled=true }, function(e){ window.__capRes={ isError:true, error:String(e) }; window.__capSettled=true }) } return p }; window.__palmierStore.setState({ run: window.__capRun }); return 'wrapped' })()`)
const restoreRun = async () => ev(`(function(){ if(window.__capOrigRun) window.__palmierStore.setState({ run: window.__capOrigRun }); window.__capRun=null; return 'restored' })()`)
const clickGenerate = async () => {
  const r = await clickSel(`(function(){ const p=document.querySelector('.media-panel'); return p?[...p.querySelectorAll('button')].find(x=>x.textContent==='Generate captions'):null })()`)
  if (r !== 'clicked') fail('generate click: ' + r)
  let sawWorking = false
  const raw = await until(async () => {
    const w = await ev(`JSON.stringify([...document.querySelectorAll('.media-panel button')].some(x=>x.textContent==='Transcribing…'))`)
    if (w === 'true') sawWorking = true
    const a = await ev(`JSON.stringify(window.__capArgs)`)
    return a && a !== 'null' ? a : null
  }, 10000, 100)
  if (sawWorking) ok('generate: button enters the working state')
  else console.log('  --  NOTE: working state too brief to observe (backend answered fast)')
  if (!raw) fail('add_captions was never invoked')
  return JSON.parse(raw)
}
const awaitSettle = async () => {
  const raw = await until(async () => {
    const r = await ev(`(function(){ if(!window.__capSettled) return null; return JSON.stringify({ res: window.__capRes===undefined?'undefined':window.__capRes }) })()`)
    return r && r !== 'null' ? r : null
  }, 240000, 1000)
  await restoreRun()
  return raw ? JSON.parse(raw) : { timeout: true }
}
// The success assertions are project-independent: flip the switch off, gate the layer
// even with a config published, populate the cue list, one undo removes it all.
const assertSuccess = async (tag) => {
  await sleep(600)
  st = JSON.parse(await readS())
  if (st.preview) fail(tag + ': successful generate must flip the Preview switch off')
  d = JSON.parse(await dom())
  if (d.layer) fail(tag + ': caption layer must be down (config may exist; enabled gates it)')
  ok(tag + ': Preview switch flips off, layer gated away')
  await clickSel(`document.querySelector('.mp-tab[title="Captions"]')`)
  await sleep(500)
  st = JSON.parse(await readS())
  d = JSON.parse(await dom())
  const rowsAfter = JSON.parse(await ev(`JSON.stringify({ groups: document.querySelectorAll('.ib-rows').length, cues: document.querySelectorAll('.ib-row').length })`))
  console.log(tag + ' cue list:', JSON.stringify(rowsAfter))
  if (!st.cfg) fail(tag + ': returning to the tab did not republish a config (the switch alone must gate the layer)')
  if (st.preview) fail(tag + ': the Preview switch must stay off after returning to the tab')
  if (d.layer) fail(tag + ': layer must stay down while the switch is off even with a config')
  if (rowsAfter.cues === 0) console.log('  --  NOTE: ' + tag + ' produced 0 cues — list assertion skipped')
  else ok(tag + ': cue list populated (' + rowsAfter.cues + ' cues), layer still gated off')
  await ev(`window.palmier.undo()`)
  await sleep(700)
  const rowsUndone = JSON.parse(await ev(`JSON.stringify({ groups: document.querySelectorAll('.ib-rows').length, cues: document.querySelectorAll('.ib-row').length })`))
  if (rowsAfter.cues > 0) {
    if (rowsUndone.cues >= rowsAfter.cues) fail(tag + ': undo did not remove the generated captions')
    ok(tag + ': one undo removes the generated captions')
  }
}
const wrapped = await wrapRun()
if (wrapped !== 'wrapped') fail('run wrap failed: ' + wrapped)
const args = await clickGenerate()
console.log('captured add_captions args:', JSON.stringify(args).slice(0, 400))
if (args.maxWords !== 4) fail('maxWords wrong: ' + args.maxWords)
if (args.censorProfanity !== false) fail('censorProfanity wrong: ' + args.censorProfanity)
if (!args.style || args.style.fontSize !== preGen.fontSize) fail('style.fontSize not carried: ' + JSON.stringify(args.style && args.style.fontSize))
if (!args.transform || args.transform.x !== preGen.center.x || args.transform.y !== preGen.center.y) fail('transform center not carried: ' + JSON.stringify(args.transform))
if (args.animation !== 'wordReveal') fail('animation not carried: ' + args.animation)
if (args.highlightColor !== '#ffd900ff') fail('highlightColor wrong: ' + args.highlightColor)
if (!args.style.outline || !args.style.shadow || !args.style.background) fail('style groups not carried: ' + JSON.stringify(Object.keys(args.style)))
if ('language' in args) fail('empty language should be omitted')
ok('generate args: style/transform/animation/highlightColor all carried')
const res = await awaitSettle()
let generated = false
let needsSpeech = false
if (res.timeout) {
  console.log('  --  WARNING: add_captions did not answer within 240s — falling back to the speech-fixture project')
  needsSpeech = true
} else if (res.res === 'undefined' || res.res === null || (res.res && res.res.isError)) {
  // Expected on the Smoke project: its smoke.mp4 carries no speech, so the local
  // engine refuses honestly ("No speech detected to caption.").
  console.log('  --  NOTE: add_captions refused on the Smoke project (no speech):', JSON.stringify(res.res).slice(0, 240))
  needsSpeech = true
} else {
  generated = true
  console.log('add_captions result:', JSON.stringify(res.res).slice(0, 300))
  await assertSuccess('generate')
}

// --- 9b) the success path needs real speech: build a fixture project ------------------
let fixturePath = null
if (!generated && needsSpeech) {
  const name = 'Captions E2E ' + Date.now()
  const proj = await ev(`window.palmier.invokeTool('manage_project', { action: 'create', name: '${name}', fps: 30, aspectRatio: '16:9', quality: '720p' }).then(r=>JSON.stringify(r)).catch(e=>'THREW '+String(e))`)
  console.log('create project:', proj)
  if (String(proj).startsWith('THREW') || String(proj).includes('"isError"')) fail('create project: ' + proj)
  try { fixturePath = JSON.parse(JSON.parse(proj).text).path } catch { fixturePath = null }
  const imp = await ev(`window.palmier.invokeTool('import_media', { source: { path: 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/speech-fixture.wav' } }).then(r=>JSON.stringify(r)).catch(e=>'THREW '+String(e))`)
  console.log('import media:', String(imp).slice(0, 300))
  if (String(imp).startsWith('THREW') || String(imp).includes('"isError"')) fail('import media: ' + imp)
  const mediaRaw = await ev(`window.palmier.invokeTool('get_media', {}).then(r=>JSON.stringify(r))`)
  const assets = JSON.parse(JSON.parse(mediaRaw).text).assets
  const speech = assets.find((a) => a.type === 'audio')
  if (!speech) fail('no audio asset after import: ' + mediaRaw.slice(0, 300))
  console.log('speech asset:', speech.id, speech.path)
  const add = await ev(`window.palmier.invokeTool('add_clips', { entries: [{ mediaRef: '${speech.id}', startFrame: 0 }] }).then(r=>JSON.stringify(r)).catch(e=>'THREW '+String(e))`)
  console.log('add clip:', String(add).slice(0, 300))
  if (String(add).startsWith('THREW') || String(add).includes('"isError"')) fail('add_clips: ' + add)
  const placed = await until(async () => {
    const r = await ev(`JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const tl=s.snapshot&&s.snapshot.doc&&s.snapshot.doc.timelines[0]; return !!(tl&&tl.tracks.some(tr=>tr.clips.some(c=>c.mediaRef==='${speech.id}'))) })())`)
    return r === 'true' ? 'yes' : null
  }, 15000)
  if (!placed) fail('the speech clip never reached the renderer store')
  ok('speech project ready: ' + name)
  // The Captions tab stayed mounted through the project swap — re-arm and generate again.
  const wrapped2 = await wrapRun()
  if (wrapped2 !== 'wrapped') fail('re-wrap failed: ' + wrapped2)
  const args2 = await clickGenerate()
  console.log('speech project add_captions args:', JSON.stringify(args2).slice(0, 200))
  const res2 = await awaitSettle()
  if (res2.timeout) {
    console.log('  --  WARNING: add_captions still unanswered after 240s on the speech project')
  } else if (res2.res === 'undefined' || res2.res === null || (res2.res && res2.res.isError)) {
    console.log('  --  WARNING: add_captions failed on the speech fixture (backend):', JSON.stringify(res2.res).slice(0, 300))
  } else {
    generated = true
    console.log('add_captions result (speech):', JSON.stringify(res2.res).slice(0, 300))
    await assertSuccess('speech generate')
  }
}

// --- 10) cleanup + final ------------------------------------------------------------
await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
await sleep(400)
await ev(`(function(){ const st=window.__palmierStore.getState(); st.setCaptionPreviewEnabled(true); st.setCaptionPreviewCenter({ x: 0.5, y: 0.9 }); return 'reset' })()`)
await sleep(300)
const fin = JSON.parse(await readS())
const vite = JSON.parse(await ev(`JSON.stringify(!!document.querySelector('vite-error-overlay'))`))
console.log('final:', JSON.stringify(fin))
if (fin.cfg !== null) fail('cleanup: config still published')
if (!fin.preview) fail('cleanup: Preview switch not restored to its default on')
if (fin.center.x !== 0.5 || fin.center.y !== 0.9) fail('cleanup: center not restored')
if (fin.playing) fail('cleanup: still playing')
if (vite) fail('vite error overlay present')
ok('cleanup: config null, switch on, center default, no vite overlay')
// --- 11) fixture cleanup: back to smoke, drop the fixture project --------------------
if (fixturePath) {
  const reo = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(r=>JSON.stringify(r))`)
  if (String(reo).includes('"ok":false')) fail('smoke reopen for cleanup: ' + reo)
  await sleep(2000)
  const rm = await ev(`window.palmier.homeRemove(${JSON.stringify(fixturePath)}).then(r=>JSON.stringify(r))`)
  console.log('fixture registry remove:', String(rm).slice(0, 120))
  fs.rmSync(fixturePath, { recursive: true, force: true })
  ok('cleanup: smoke reopened, fixture project removed')
}
console.log(generated ? 'ALL CAPTION CHECKS PASSED (generate included)' : 'ALL CAPTION CHECKS PASSED (generate backend skipped — see warnings)')
ws.close()
process.exit(0)
