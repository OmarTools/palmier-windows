// Key-color sampler end-to-end: gate (single video/image only) → arm (pause + the
// preview-only chroma disable) → sample (9x9 average → HSV, one apply_effect, spill
// preserved, one undo) → gray refusal → every exit path (toggle / Escape / Return
// keeping it / selection change) → the chroma > crop chain → clean restore.
//
// All three video clips share one source, so the pixel assertions pick a frame where
// exactly one video clip is visible: keying it out then reveals the background, and
// the arm-time preview patch brings it back (frame-diff, not just luminance).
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
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', button2: undefined, clickCount: 1 })
}
const key = (k) => ev(`(window.dispatchEvent(new KeyboardEvent('keydown', {key:'${k}', bubbles:true})), 'sent')`)

// --- helpers -------------------------------------------------------------------
const readS = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); return { chroma: st.chromaSampling, playing: st.playing, sel: st.selection.slice(), crop: st.cropEditing, frame: Math.round(st.playhead) } })())`)
const fxState = (clipId) => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const tl=(st.snapshot.doc.timelines.find(t=>t.id===st.activeTimelineId)||st.snapshot.doc.timelines[0]); for(const tr of tl.tracks){ const c=tr.clips.find(x=>x.id==='${clipId}'); if(c){ const e=(c.effects||[]).find(x=>x.type==='key.chroma'); if(!e) return { has:false, n:(c.effects||[]).length }; const v=(p)=> typeof p==='number'? p : (p&&typeof p.value==='number'? p.value:null); return { has:true, enabled: e.enabled!==false, keyHue:v(e.params.keyHue), tolerance:v(e.params.tolerance), softness:v(e.params.softness), spill:v(e.params.spill) } } } return { has:false, err:'clip not found' } })())`)
// Grid sample of the canvas backing store — enough to diff two frames robustly.
const snap = () => ev(`JSON.stringify((()=>{ const c=document.querySelector('.preview-canvas'); const g=c.getContext('2d'); const d=g.getImageData(0,0,c.width,c.height).data; const out=[]; const sx=Math.max(1,Math.floor(c.width/64)); const sy=Math.max(1,Math.floor(c.height/36)); for(let y=0;y<c.height;y+=sy){ for(let x=0;x<c.width;x+=sx){ const i=(y*c.width+x)*4; out.push(d[i],d[i+1],d[i+2]) } } return out })())`)
const diff = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 999
  let s = 0
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i])
  return +(s / a.length).toFixed(3)
}
const runFx = (args) => ev(`window.__palmierStore.getState().run('apply_effect', ${JSON.stringify(args)}).then(r=>JSON.stringify(r))`)
const btn = () => ev(`JSON.stringify(Array.from(document.querySelectorAll('button')).filter(b=>b.textContent==='Sample key color'||b.textContent==='Cancel sampling').map(b=>({t:b.textContent, dis:b.disabled, title:b.title})))`)
const clickSampleBtn = (label) => ev(`(function(){ const b=Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='${label}'); if(!b) return 'no-btn'; b.click(); return 'clicked' })()`)
const ensureFxOpen = async () => {
  let b = JSON.parse(await btn())
  if (b.length) return b
  const r = await ev(`(function(){ const h=Array.from(document.querySelectorAll('.insp-head')).find(x=>x.textContent.indexOf('Effects')>=0); if(!h) return 'no-head'; h.click(); return 'clicked' })()`)
  if (r === 'no-head') fail('Effects section header not found')
  await sleep(300)
  b = JSON.parse(await btn())
  if (!b.length) fail('Sample key color button not reachable after opening Effects: ' + JSON.stringify(b))
  return b
}
// A frame where exactly ONE video/image clip is visible — keying it reveals the
// background, which is what makes the arm-time preview patch observable.
const pickTarget = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const doc=st.snapshot&&st.snapshot.doc; if(!doc) return {err:'no doc'}; const tl=doc.timelines.find(t=>t.id===st.activeTimelineId)||doc.timelines[0]; const vis=tl.tracks.filter(t=>t.type==='video'); const covers=(c,f)=> f>=c.startFrame && f<c.startFrame+c.durationFrames; let total=0; for(const tr of tl.tracks) for(const c of tr.clips) total=Math.max(total,c.startFrame+c.durationFrames); for(let f=5; f<total-5; f+=5){ const hits=vis.flatMap(t=>t.clips.filter(c=>covers(c,f)&&(c.mediaType==='video'||c.mediaType==='image')).map(c=>c.id)); if(hits.length===1) return { frame:f, id:hits[0] } } return {err:'no clean frame'} })())`)
// Sample point finder + exact replica of the component's read (same rounding, same
// 9x9 window, same HSV) — the expected hue for the click assertion.
const findPoints = () => ev(`JSON.stringify((()=>{ const c=document.querySelector('.preview-canvas'); const g=c.getContext('2d'); const box=c.getBoundingClientRect(); const map=(rx,ry)=>{ const px=(rx/box.width)*c.width, py=(ry/box.height)*c.height; const cx=Math.min(Math.max(0,Math.round(px)),c.width-1); const cy=Math.min(Math.max(0,Math.round(py)),c.height-1); const x0=Math.max(0,cx-4),y0=Math.max(0,cy-4),x1=Math.min(c.width,cx+5),y1=Math.min(c.height,cy+5); const d=g.getImageData(x0,y0,x1-x0,y1-y0).data; let rs=0,gs=0,bs=0; for(let i=0;i<d.length;i+=4){rs+=d[i];gs+=d[i+1];bs+=d[i+2]} const n=d.length/4; const mr=rs/n/255,mg=gs/n/255,mb=bs/n/255; const mx=Math.max(mr,mg,mb),mn=Math.min(mr,mg,mb),dd=mx-mn; const sat=mx>0?dd/mx:0; let hue=0; if(dd>1e-9){ if(mx===mr) hue=((mg-mb)/dd)%6; else if(mx===mg) hue=(mb-mr)/dd+2; else hue=(mr-mg)/dd+4; hue/=6; if(hue<0) hue+=1 } return { sat:+sat.toFixed(6), hue } }; let satP=null, grayP=null; for(let fy=0.15; fy<0.9 && !(satP&&grayP); fy+=0.1){ for(let fx2=0.1; fx2<0.95 && !(satP&&grayP); fx2+=0.08){ const rx=box.width*fx2, ry=box.height*fy; const v=map(rx,ry); if(!satP && v.sat>=0.35) satP={ rx:Math.round(rx), ry:Math.round(ry), sat:v.sat, hue:v.hue }; if(!grayP && v.sat<0.12) grayP={ rx:Math.round(rx), ry:Math.round(ry), sat:v.sat, hue:v.hue } } } return { satP, grayP, left:Math.round(box.left), top:Math.round(box.top), w:Math.round(box.width), h:Math.round(box.height) } })())`)
const histHue = () => ev(`JSON.stringify((()=>{ const c=document.querySelector('.preview-canvas'); const g=c.getContext('2d'); const d=g.getImageData(0,0,c.width,c.height).data; const bins=new Array(12).fill(0); for(let y=0;y<c.height;y+=8){ for(let x=0;x<c.width;x+=8){ const i=(y*c.width+x)*4; const r=d[i]/255,gg=d[i+1]/255,b=d[i+2]/255; const mx=Math.max(r,gg,b),mn=Math.min(r,gg,b),dd=mx-mn; if(dd<=1e-9||mx<0.05) continue; let h; if(mx===r) h=((gg-b)/dd)%6; else if(mx===gg) h=(b-r)/dd+2; else h=(r-gg)/dd+4; h/=6; if(h<0)h+=1; bins[Math.floor(h*12)%12]++ } } let bi=0; for(let i=1;i<12;i++) if(bins[i]>bins[bi]) bi=i; return { hue:+((bi+0.5)/12).toFixed(6), bins } })())`)
// Land on `f` AND force a real redraw+seek: the brief playing window advanced the media
// element itself, and React batches same-tick sets — a final value equal to the current
// one never changes the effect deps. So land on f+1 first (that commit changes the deps
// and triggers the composite + media seek), wait for it, then come back to f.
const settleFrame = async (f) => {
  await ev(`(window.__palmierStore.getState().setPlayhead(${f + 1}), 'nudged')`)
  await sleep(600)
  await ev(`(window.__palmierStore.getState().setPlayhead(${f}), 'settled')`)
  await sleep(800)
}

// --- 0) setup: pick the test frame + target clip -------------------------------
const info = await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const doc=st.snapshot&&st.snapshot.doc; if(!doc) return {err:'no doc'}; const tl=doc.timelines.find(t=>t.id===st.activeTimelineId)||doc.timelines[0]; return { name: tl.name, clips: tl.tracks.flatMap(tr=>tr.clips.map(c=>({id:c.id, mt:c.mediaType}))) } })())`)
if (info.startsWith('EXC')) fail(info)
const base = JSON.parse(info)
console.log('project:', base.name, 'clips:', base.clips.length)
const target = JSON.parse(await pickTarget())
if (target.err) fail('target pick: ' + target.err)
console.log('test frame:', target.frame, 'target clip:', target.id)
await settleFrame(target.frame)
await ev(`window.__palmierStore.getState().select(['${target.id}'])`)
await sleep(400)
const vids = base.clips.filter((c) => c.mt === 'video' || c.mt === 'image' && c.id !== target.id)
const otherVid = vids.find((c) => c.id !== target.id)
const text = base.clips.find((c) => c.mt === 'text')
const audio = base.clips.find((c) => c.mt === 'audio')
const preFx = JSON.parse(await fxState(target.id))
console.log('pre key.chroma:', JSON.stringify(preFx))

// --- 1) gate: single video/image only, hidden otherwise ------------------------
let b = await ensureFxOpen()
if (b.length !== 1 || b[0].dis) fail('G1 button should exist and be enabled: ' + JSON.stringify(b))
ok('G1 video selected -> button shown, enabled')
if (audio) {
  await ev(`window.__palmierStore.getState().select(['${target.id}','${audio.id}'])`)
  await sleep(350)
  b = await ensureFxOpen()
  if (b.length !== 1) fail('G2 video+audio should still show the button (audio does not count): ' + JSON.stringify(b))
  ok('G2 video+audio -> button shown')
}
if (otherVid) {
  await ev(`window.__palmierStore.getState().select(['${target.id}','${otherVid.id}'])`)
  await sleep(350)
  const g3 = JSON.parse(await btn())
  if (g3.length) fail('G3 two visual clips -> button must be hidden: ' + JSON.stringify(g3))
  ok('G3 two visual clips -> button hidden')
}
if (text) {
  await ev(`window.__palmierStore.getState().select(['${text.id}'])`)
  await sleep(350)
  const g4 = JSON.parse(await btn())
  if (g4.length) fail('G4 text selected -> button must be hidden: ' + JSON.stringify(g4))
  ok('G4 text selected -> button hidden')
}
await ev(`window.__palmierStore.getState().select(['${target.id}'])`)
await sleep(350)
b = await ensureFxOpen()
if (b.length !== 1) fail('G5 re-select target -> button back: ' + JSON.stringify(b))
ok('G5 selection restored -> button back')

// --- 2) pick sample points (pristine content at the test frame) ----------------
const pts = JSON.parse(await findPoints())
console.log('points:', JSON.stringify(pts))
if (!pts.satP) fail('no saturated point found in the frame (sampler needs sat >= 0.12)')
ok('saturated point found: ' + JSON.stringify(pts.satP) + (pts.grayP ? ' | gray point: ' + JSON.stringify(pts.grayP) : ' | NO gray point (gray refusal will be skipped)'))

// --- 3) seed the effect, prove the preview applies it --------------------------
const H = JSON.parse(await histHue())
console.log('dominant hue for seed:', H.hue)
const baseSnap = JSON.parse(await snap())
await runFx({ clipIds: [target.id], effects: [{ type: 'key.chroma', enabled: true, params: { keyHue: H.hue, tolerance: 1, softness: 0.05, spill: 0.7 } }] })
await sleep(700)
const fxSeeded = JSON.parse(await fxState(target.id))
// apply_effect rounds to the descriptor's 3-digit precision (0.208333 -> 0.208).
if (!fxSeeded.has || Math.abs(fxSeeded.keyHue - H.hue) > 0.00051 || Math.abs(fxSeeded.spill - 0.7) > 1e-9) fail('seed apply_effect did not land: ' + JSON.stringify(fxSeeded))
const keyedSnap = JSON.parse(await snap())
const dBaseKeyed = diff(baseSnap, keyedSnap)
console.log('diff base->keyed:', dBaseKeyed)
if (!(dBaseKeyed > 6)) fail('seeded chroma did not visibly key the preview (diff ' + dBaseKeyed + ')')
ok('effect applies in preview (frame diff ' + dBaseKeyed + ')')

// --- 4) arm: preview-only disable + crosshair catcher --------------------------
// NB: no playback before the pixel assertions — a playing window advances the media
// element itself (not just the playhead) and poisons base/armed comparisons. The
// pause-on-arm test lives in its own section (8b), after every frame-diff is done.
const before = JSON.parse(await readS())
if (before.chroma) fail('already armed at start')
if (before.playing) fail('playback should be off before the pixel tests')
b = await ensureFxOpen()
if (b[0].t !== 'Sample key color') fail('button label wrong before arm: ' + JSON.stringify(b))
const armRes = await clickSampleBtn('Sample key color')
if (armRes !== 'clicked') fail('arm click failed: ' + armRes)
await sleep(500)
const armed = JSON.parse(await readS())
console.log('after arm:', JSON.stringify(armed))
if (armed.chroma !== target.id) fail('chromaSampling not set to the clip')
if (armed.playing) fail('arm did not pause playback')
if (armed.crop) fail('arm should not touch crop mode')
const armDom = JSON.parse(await ev(`JSON.stringify({ km:!!document.querySelector('.km-catcher'), box:!!document.querySelector('.pv-box'), cr:!!document.querySelector('.cr-group'), cursor:(function(){ const k=document.querySelector('.km-catcher'); return k?getComputedStyle(k).cursor:null })(), btn:Array.from(document.querySelectorAll('button')).filter(x=>x.textContent==='Cancel sampling').map(x=>({title:x.title, active:x.className.indexOf('active')>=0})) })`))
console.log('arm DOM:', JSON.stringify(armDom))
if (!armDom.km || armDom.box || armDom.cr) fail('arm DOM wrong (need km-catcher only): ' + JSON.stringify(armDom))
if (armDom.cursor !== 'crosshair') fail('sampler cursor is not crosshair: ' + armDom.cursor)
if (!armDom.btn.length || !armDom.btn[0].active || armDom.btn[0].title !== 'Cancel key color sampling') fail('armed button state wrong: ' + JSON.stringify(armDom.btn))
ok('armed: catcher up, box/crop gone, crosshair, button flips')
// settle on the test frame (deterministic here — nothing played) so armed/base are
// the same video frame, then diff.
await settleFrame(target.frame)
const armedSnap = JSON.parse(await snap())
const dKeyedArmed = diff(keyedSnap, armedSnap)
const dBaseArmed = diff(baseSnap, armedSnap)
console.log('diff keyed->armed:', dKeyedArmed, '| base->armed:', dBaseArmed)
if (!(dKeyedArmed > 6)) fail('arm did not restore the un-keyed frame (diff ' + dKeyedArmed + ')')
if (!(dBaseArmed < 3)) fail('armed preview is not back to the base frame (diff ' + dBaseArmed + ')')
ok('preview-only disable: un-keyed frame returns while armed')

// --- 5) sample: one click -> one apply_effect, hue exact, spill preserved -------
await settleFrame(target.frame)
const canvasRect = JSON.parse(await ev(`JSON.stringify((()=>{ const r=document.querySelector('.preview-canvas').getBoundingClientRect(); return { left:Math.round(r.left), top:Math.round(r.top) } })())`))
const clickX = canvasRect.left + pts.satP.rx
const clickY = canvasRect.top + pts.satP.ry
console.log('sampling at', clickX, clickY)
await tap(clickX, clickY)
await sleep(800)
const afterSample = JSON.parse(await readS())
const fxSampled = JSON.parse(await fxState(target.id))
console.log('after sample:', JSON.stringify(afterSample), JSON.stringify(fxSampled))
if (afterSample.chroma) fail('sampler did not auto-exit after a good sample')
if (!fxSampled.has) fail('sample did not write key.chroma')
// exact hue, up to apply_effect's 3-digit param rounding
if (Math.abs(fxSampled.keyHue - pts.satP.hue) > 0.00051) fail('keyHue wrong: wrote ' + fxSampled.keyHue + ' expected ' + pts.satP.hue)
if (Math.abs(fxSampled.tolerance - 0.15) > 1e-9 || Math.abs(fxSampled.softness - 0.1) > 1e-9) fail('tolerance/softness wrong: ' + JSON.stringify(fxSampled))
if (Math.abs(fxSampled.spill - 0.7) > 1e-9) fail('spill was not preserved (expected the pre-arm 0.7): ' + JSON.stringify(fxSampled))
if (fxSampled.enabled !== true) fail('sample must commit enabled:true')
ok('sample: hue=' + fxSampled.keyHue + ' matches click, tolerance=0.15 softness=0.1, spill kept 0.7, auto-exit')
// one undo per sample -> back to the seed params
await ev(`window.palmier.undo()`)
await sleep(500)
const fxUndone = JSON.parse(await fxState(target.id))
if (!fxUndone.has || Math.abs(fxUndone.keyHue - H.hue) > 0.00051 || Math.abs(fxUndone.tolerance - 1) > 1e-9) fail('one undo did not revert the sample to the seed: ' + JSON.stringify(fxUndone))
ok('one undo reverts the sample (params back to seed)')

// --- 6) gray refusal: beep, stay armed, no write -------------------------------
if (pts.grayP) {
  const g1 = await clickSampleBtn('Sample key color')
  if (g1 !== 'clicked') fail('re-arm for gray test failed: ' + g1)
  await sleep(350)
  const st6 = JSON.parse(await readS())
  if (st6.chroma !== target.id) fail('could not re-arm for the gray test')
  await tap(canvasRect.left + pts.grayP.rx, canvasRect.top + pts.grayP.ry)
  await sleep(500)
  const st6b = JSON.parse(await readS())
  const fx6 = JSON.parse(await fxState(target.id))
  if (st6b.chroma !== target.id) fail('gray tap exited the sampler — it must beep and stay armed')
  if (JSON.stringify(fx6) !== JSON.stringify(fxUndone)) fail('gray tap wrote to the effect: ' + JSON.stringify(fx6))
  ok('gray pixel refused (stayed armed, no write)')
  await key('Escape')
  await sleep(300)
  if (JSON.parse(await readS()).chroma) fail('Escape failed after the gray test')
} else {
  console.log('  --  gray refusal skipped (no pixel under 0.12 saturation in this frame)')
}

// --- 7) exits: toggle, Escape, Return NOT cancelling, selection change ----------
let r = await clickSampleBtn('Sample key color')
if (r !== 'clicked') fail('re-arm #1 failed: ' + r)
await sleep(300)
if (JSON.parse(await readS()).chroma !== target.id) fail('re-arm #1 did not arm')
r = await clickSampleBtn('Cancel sampling')
if (r !== 'clicked') fail('cancel click failed: ' + r)
await sleep(300)
if (JSON.parse(await readS()).chroma) fail('eyedropper toggle did not cancel')
ok('exit: eyedropper toggle cancels')

await clickSampleBtn('Sample key color')
await sleep(300)
await key('Escape')
await sleep(300)
if (JSON.parse(await readS()).chroma) fail('Escape did not cancel sampling')
ok('exit: Escape cancels')

await clickSampleBtn('Sample key color')
await sleep(300)
await key('Enter')
await sleep(300)
const afterEnter = JSON.parse(await readS())
if (afterEnter.chroma !== target.id) fail('Return must NOT cancel chroma sampling (Swift only handles crop there)')
ok('non-exit: Return leaves the sampler up')
if (otherVid) {
  await ev(`window.__palmierStore.getState().select(['${otherVid.id}'])`)
  await sleep(350)
  if (JSON.parse(await readS()).chroma) fail('selection change did not cancel sampling')
  ok('exit: selection change cancels')
  await ev(`window.__palmierStore.getState().select(['${target.id}'])`)
  await sleep(350)
  await ensureFxOpen()
} else {
  await key('Escape')
  await sleep(300)
  if (JSON.parse(await readS()).chroma) fail('Escape did not cancel after the Enter test')
}

// --- 8) chain: chroma above crop (Escape falls back to crop mode) ---------------
const cropBtn = await ev(`(function(){ const b=document.querySelector('[title="Edit crop on canvas"]'); if(!b) return 'no-btn'; b.click(); return 'clicked' })()`)
if (cropBtn !== 'clicked') fail('crop toggle not found: ' + cropBtn)
await sleep(400)
if (!JSON.parse(await readS()).crop) fail('could not enter crop mode')
if (!JSON.parse(await ev(`JSON.stringify(!!document.querySelector('.cr-group'))`))) fail('crop layer did not render')
await ensureFxOpen()
r = await clickSampleBtn('Sample key color')
if (r !== 'clicked') fail('arm for chain test failed: ' + r)
await sleep(400)
const chain = JSON.parse(await readS())
const chainDom = JSON.parse(await ev(`JSON.stringify({ km:!!document.querySelector('.km-catcher'), cr:!!document.querySelector('.cr-group'), box:!!document.querySelector('.pv-box') })`))
console.log('chain:', JSON.stringify(chain), JSON.stringify(chainDom))
if (chain.chroma !== target.id || !chain.crop) fail('chain state wrong (need chroma AND crop both on): ' + JSON.stringify(chain))
if (!chainDom.km || chainDom.cr || chainDom.box) fail('chroma must unmount the crop layer while armed: ' + JSON.stringify(chainDom))
ok('chain: chroma mounts over crop, crop mode stays live underneath')
await key('Escape')
await sleep(400)
const chain2 = JSON.parse(await readS())
const chain2Dom = JSON.parse(await ev(`JSON.stringify({ km:!!document.querySelector('.km-catcher'), cr:!!document.querySelector('.cr-group') })`))
if (chain2.chroma || !chain2.crop) fail('first Escape must drop chroma only: ' + JSON.stringify(chain2))
if (chain2Dom.km || !chain2Dom.cr) fail('crop layer must come back after the chroma Escape: ' + JSON.stringify(chain2Dom))
ok('chain: Escape leaves chroma first, crop layer returns')
await key('Escape')
await sleep(400)
const chain3 = JSON.parse(await readS())
if (chain3.crop || chain3.chroma) fail('second Escape did not leave crop mode')
if (!JSON.parse(await ev(`JSON.stringify(!!document.querySelector('.pv-box'))`))) fail('transform layer did not come back after crop exit')
ok('chain: second Escape leaves crop, transform returns')

// --- 8b) pause-on-arm: Swift's `pause()` when arming while playing --------------
// Deliberately AFTER every frame-diff: playing here drifts the media element, but no
// pixel assertion follows (the screenshot only cares about the UI).
await ev(`window.__palmierStore.getState().setPlaying(true)`)
await sleep(200)
let st8b = JSON.parse(await readS())
if (!st8b.playing) fail('could not start playback for the pause test')
await ensureFxOpen()
r = await clickSampleBtn('Sample key color')
if (r !== 'clicked') fail('arm for pause test failed: ' + r)
await sleep(400)
st8b = JSON.parse(await readS())
if (st8b.chroma !== target.id) fail('pause-test arm did not arm: ' + JSON.stringify(st8b))
if (st8b.playing) fail('arm did not pause playback')
ok('pause-on-arm: arming while playing stops playback')
await key('Escape')
await sleep(300)
if (JSON.parse(await readS()).chroma) fail('Escape did not cancel after the pause test')

// --- 9) screenshot ui-56 (armed state) ------------------------------------------
await ensureFxOpen()
r = await clickSampleBtn('Sample key color')
if (r !== 'clicked') fail('arm for screenshot failed: ' + r)
await sleep(400)
await ev(`(()=>{ if (window.__flick) return 'already'; const d=document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
await sleep(200)
let shot = null
for (let attempt = 0; attempt < 6 && !shot; attempt++) {
  try { shot = await call('Page.captureScreenshot', attempt % 2 ? { format: 'png', fromSurface: false } : { format: 'png' }) }
  catch (e) { console.log('capture attempt ' + (attempt + 1) + ' failed: ' + e.message); await sleep(600) }
}
if (!shot) fail('Page.captureScreenshot kept failing')
const fs = await import('fs')
fs.writeFileSync('tmp/ui-56.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-56.png', fs.statSync('tmp/ui-56.png').size, 'bytes')
await ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)
await key('Escape')
await sleep(300)

// --- 10) cleanup + final assertions ---------------------------------------------
const stEnd = JSON.parse(await readS())
if (stEnd.chroma) fail('cleanup: sampler still armed')
if (stEnd.crop) fail('cleanup: crop mode still on')
if (stEnd.playing) fail('cleanup: still playing')
// the only commits this script made are [seed, sample(undone)] -> one undo restores
await ev(`window.palmier.undo()`)
await sleep(500)
// cosmetic: the pause test advanced the playhead a few frames — put it back
await settleFrame(target.frame)
const fxFinal = JSON.parse(await fxState(target.id))
console.log('final key.chroma:', JSON.stringify(fxFinal), '| pre:', JSON.stringify(preFx))
if (JSON.stringify(fxFinal) !== JSON.stringify(preFx)) fail('cleanup did not restore the pre-test effect state')
ok('effect stack restored to pre-test state')
const vite = JSON.parse(await ev(`JSON.stringify(!!document.querySelector('vite-error-overlay'))`))
if (vite) fail('vite error overlay present')
console.log('final state:', JSON.stringify(stEnd))
console.log('ALL CHROMA CHECKS PASSED')
ws.close()
process.exit(0)
