// The three user-reported regressions, end-to-end against the running app:
//   1) wrap   — the caption sample ran out past the frame: the Helvetica-only AFM table
//      measured "Captions will look like this" in Arial Black at 967px (fits 972) while
//      the real ink is 1235px, so nothing wrapped and the ink-fit raster grew wider than
//      the canvas. Now rasterizeText wraps with the real font -> ink sits inside the
//      frame on two lines. Detected by the .cap-canvas ink bbox (margins + height).
//   2) width  — the suffix lived inside the editable value: every keystroke re-appended
//      it, so typing grew "99%" into "9%%99%" and Number() never parsed a commit. The
//      field now edits the bare number; "%" sits beside it as .ts-sfx.
//   3) steppers — ▲▼ buttons step the value by the field increment (10^-digits).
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
const until = async (fn, ms, step = 250) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v && v !== 'EXC' && !String(v).startsWith('EXC')) return v
    await sleep(step)
  }
  return null
}
const clickSel = (expr) => ev(`(function(){ const e=${expr}; if(!e) return 'no-el'; e.click(); return 'clicked' })()`)
const charKey = (ch) => call('Input.dispatchKeyEvent', { type: 'char', text: ch, key: ch, unmodifiedText: ch })

const readCfg = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const c=st.captionPreview; return c?{ font:c.style.fontName, size:c.style.fontSize, width:c.style.widthScale, text:c.text, preview:st.captionPreviewEnabled, center:st.captionPreviewCenter }:null })())`)
const bbox = () => ev(`JSON.stringify((()=>{ const c=document.querySelector('.cap-canvas'); if(!c) return null; const g=c.getContext('2d'); const d=g.getImageData(0,0,c.width,c.height).data; let l=c.width, r=-1, top=c.height, bot=-1; for(let y=0;y<c.height;y+=4){ for(let x=0;x<c.width;x+=1){ if(d[(y*c.width+x)*4+3]>8){ if(x<l)l=x; if(x>r)r=x; if(y<top)top=y; if(y>bot)bot=y } } } return { w:c.width, h:c.height, l, r, t:top, b:bot } })())`)
const rowCtl = (label) => `(function(){ const p=document.querySelector('.media-panel'); if(!p) return 'no-panel'; const r=[...p.querySelectorAll('.ts-row')].find(x=>{const l=x.querySelector('.ts-lbl'); return l&&l.textContent==='${label}'}); if(!r) return 'no-row'; return r })()`
const widthDom = () => ev(`JSON.stringify((()=>{ const r=${rowCtl('Width')}; if(typeof r==='string') return r; const i=r.querySelector('input.fld-num'); const s=r.querySelector('.ts-sfx'); const st=r.querySelector('.ts-steps'); const rs=r.querySelector('.ts-reset'); if(!i) return 'no-input'; return { val:i.value, sfx:s?s.textContent:null, steps:st?st.querySelectorAll('.ts-step').length:0, labels:st?[...st.querySelectorAll('.ts-step')].map(b=>b.getAttribute('aria-label')):[], reset:!!rs } })())`)

// --- 0) boot + project -----------------------------------------------------------
let st = null
for (let i = 0; i < 30 && !st; i++) {
  const r = await ev(`(function(){ const s=window.__palmierStore; if(!s) return 'no-store'; const g=s.getState(); return JSON.stringify({ doc: !!(g.snapshot&&g.snapshot.doc) }) })()`)
  if (r && !String(r).startsWith('EXC') && r !== 'no-store') st = JSON.parse(r)
  else await sleep(1000)
}
if (!st) fail('store never became available')
{
  const opened = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(r=>JSON.stringify(r))`)
  if (String(opened).includes('"ok":false')) fail('project open rejected: ' + opened)
  const got = await until(async () => {
    const r = await ev(`JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const d=s.snapshot&&s.snapshot.doc; if(!d) return false; const tl=d.timelines.find(t=>t.id===s.activeTimelineId)||d.timelines[0]; return tl.tracks.some(tr=>tr.clips.some(c=>c.mediaType!=='audio')) })())`)
    return r === 'true' ? 'yes' : null
  }, 20000)
  if (!got) fail('project did not open')
  await sleep(500)
}
ok('boot: smoke project open')
// Normalize the preview switch: the caption layer (.cap-canvas) only renders while
// captionPreviewEnabled is on, and that flag is session state a prior probe can
// leave OFF. Never depend on another probe's leftovers.
await ev(`(function(){ window.__palmierStore.getState().setCaptionPreviewEnabled(true); return 'ok' })()`)
await sleep(200)

// --- 1) open Captions + Style ----------------------------------------------------
await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
await sleep(400)
await clickSel(`document.querySelector('.mp-tab[title="Captions"]')`)
// Cold app: the Captions tab lazy-loads its panel chunk — poll for the publish.
let cfg = null
for (let i = 0; i < 30 && !cfg; i++) {
  cfg = JSON.parse(await readCfg())
  if (!cfg) await sleep(400)
}
if (!cfg) fail('captions tab did not publish a config')
if (cfg.text !== 'Captions will look like this') fail('default text wrong: ' + cfg.text)
if (cfg.size !== 48) fail('default size wrong: ' + cfg.size)
ok('publish: default config up (' + cfg.font + ' ' + cfg.size + ')')
{
  const head = await ev(`(function(){ const p=document.querySelector('.media-panel'); const s=p?[...p.querySelectorAll('.insp-section')].find(x=>{const h=x.querySelector('button.insp-head'); return h&&h.textContent.indexOf('Style')>=0}):null; if(!s) return 'no-section'; if(s.querySelector('.insp-body')) return 'already'; const h=s.querySelector('button.insp-head'); h.click(); return 'opened' })()`)
  if (head === 'no-section') fail('Style section not found')
  await sleep(300)
}
const rows = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('.media-panel .ts-lbl')].map(x=>x.textContent))`))
for (const need of ['Size', 'Width', 'Height', 'Tracking', 'Line Spacing']) if (!rows.includes(need)) fail('style row missing: ' + need)
ok('style section open: ' + rows.length + ' rows')

// --- 2) pick Arial Black (the user's failing face) -------------------------------
{
  const open = await clickSel(`document.querySelector('.media-panel .ts-font-btn')`)
  if (open !== 'clicked') fail('font button: ' + open)
  await sleep(300)
  const pick = await ev(`(function(){ const it=[...document.querySelectorAll('.media-panel .ts-font-item')].find(x=>x.textContent.indexOf('Arial Black')>=0); if(!it) return 'no-item'; it.click(); return 'picked' })()`)
  if (pick !== 'picked') fail('font pick: ' + pick)
  await sleep(500)
  cfg = JSON.parse(await readCfg())
  if (!cfg || cfg.font !== 'Arial Black') fail('font did not commit: ' + JSON.stringify(cfg))
}
ok('font: Arial Black committed')

// --- 3) wrap: ink stays inside the frame, two lines -------------------------------
let bb = JSON.parse(await bbox())
if (!bb) fail('no cap-canvas for bbox')
console.log('bbox:', JSON.stringify(bb))
const oldCode = bb.l <= 20 || bb.r >= bb.w - 21 || bb.b - bb.t < bb.h * 0.06
if (oldCode) {
  console.log('  --  OLD rasterizeText signature detected — reloading renderer…')
  await ev(`location.reload()`)
  const back = await until(async () => {
    const r = await ev(`(function(){ const s=window.__palmierStore; if(!s) return 'wait'; return 'ready' })()`)
    return r === 'ready' ? 'ready' : null
  }, 20000, 500)
  if (!back) fail('renderer did not come back after reload')
  await sleep(1500)
  await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier')`)
  await sleep(2500)
  await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
  await sleep(400)
  await clickSel(`document.querySelector('.mp-tab[title="Captions"]')`)
  await sleep(700)
  cfg = JSON.parse(await readCfg())
  if (!cfg) fail('config missing after reload')
  await ev(`(function(){ const p=document.querySelector('.media-panel'); const s=p?[...p.querySelectorAll('.insp-section')].find(x=>{const h=x.querySelector('button.insp-head'); return h&&h.textContent.indexOf('Style')>=0}); if(s&&!s.querySelector('.insp-body')) s.querySelector('button.insp-head').click(); return 'ok' })()`)
  await sleep(300)
  const pick = await ev(`(function(){ const b=document.querySelector('.media-panel .ts-font-btn'); if(b) b.click(); return 'open' })()`)
  await sleep(300)
  await ev(`(function(){ const it=[...document.querySelectorAll('.media-panel .ts-font-item')].find(x=>x.textContent.indexOf('Arial Black')>=0); if(it) it.click(); return 'picked' })()`)
  await sleep(600)
  bb = JSON.parse(await bbox())
  if (!bb) fail('no cap-canvas after reload')
  console.log('bbox after reload:', JSON.stringify(bb))
  if (bb.l <= 20 || bb.r >= bb.w - 21 || bb.b - bb.t < bb.h * 0.06) fail('still old-code geometry after reload')
}
{
  if (!(bb.b - bb.t > bb.h * 0.06)) fail('ink height too small for two wrapped lines: ' + (bb.b - bb.t) + '/' + bb.h)
  if (bb.r - bb.l > bb.w * 0.9) fail('ink too wide: ' + (bb.r - bb.l) + '/' + bb.w)
  ok('wrap: ink box ' + (bb.r - bb.l) + 'x' + (bb.b - bb.t) + ' at (' + bb.l + ',' + bb.t + ') inside ' + bb.w + 'x' + bb.h + ' — margins both sides, two lines')
}

// --- 4) Width field: bare number + '%' adornment + steppers -----------------------
let dom = JSON.parse(await widthDom())
if (typeof dom === 'string') fail('width row: ' + dom)
console.log('width dom:', JSON.stringify(dom))
if (dom.sfx !== '%') fail('Width suffix should be .ts-sfx "%" outside the input, got ' + JSON.stringify(dom.sfx))
if (dom.steps !== 2) fail('Width stepper buttons missing: ' + dom.steps)
if (dom.labels[0] !== 'Increase' || dom.labels[1] !== 'Decrease') fail('stepper labels wrong: ' + JSON.stringify(dom.labels))
if (/%/.test(dom.val)) fail('suffix still inside the editable value: ' + dom.val)
ok('width field: "%" is a sibling adornment, two labelled stepper arrows')
// real keystrokes: select-all, type 9, 9 — the value must never grow a "%"
await ev(`(function(){ const r=${rowCtl('Width')}; if(typeof r==='string') return r; const i=r.querySelector('input.fld-num'); i.focus(); i.select(); return 'focused' })()`)
await charKey('9')
await sleep(200)
dom = JSON.parse(await widthDom())
if (dom.val !== '9') fail('after first keystroke value should be "9", got ' + JSON.stringify(dom.val))
await charKey('9')
await sleep(200)
dom = JSON.parse(await widthDom())
if (dom.val !== '99') fail('after second keystroke value should be "99", got ' + JSON.stringify(dom.val))
await ev(`(function(){ const r=${rowCtl('Width')}; const i=r.querySelector('input.fld-num'); i.blur(); return 'blurred' })()`)
await sleep(300)
cfg = JSON.parse(await readCfg())
dom = JSON.parse(await widthDom())
if (!cfg || Math.abs(cfg.width - 0.99) > 1e-9) fail('commit should set widthScale 0.99, got ' + (cfg && cfg.width))
if (dom.val !== '99') fail('committed display should be "99", got ' + JSON.stringify(dom.val))
ok('typing: "99" commits widthScale=0.99, no % ever enters the value')
// steppers: 99 -> 100 -> 99 in display units (Width row digits=0 -> step 1%)
await ev(`(function(){ const r=${rowCtl('Width')}; r.querySelector('.ts-steps .ts-step').click(); return 'up' })()`)
await sleep(250)
cfg = JSON.parse(await readCfg())
dom = JSON.parse(await widthDom())
if (Math.abs(cfg.width - 1) > 1e-9) fail('stepper up should reach widthScale 1, got ' + cfg.width)
if (dom.val !== '100') fail('stepper up display should be "100", got ' + JSON.stringify(dom.val))
await ev(`(function(){ const r=${rowCtl('Width')}; r.querySelectorAll('.ts-steps .ts-step')[1].click(); return 'down' })()`)
await sleep(250)
cfg = JSON.parse(await readCfg())
dom = JSON.parse(await widthDom())
if (Math.abs(cfg.width - 0.99) > 1e-9) fail('stepper down should return to 0.99, got ' + cfg.width)
if (dom.val !== '99') fail('stepper down display should be "99", got ' + JSON.stringify(dom.val))
ok('steppers: 99 -> 100 -> 99 (widthScale 0.99 -> 1 -> 0.99)')
// reset to default + every numeric row carries steppers
await ev(`(function(){ const r=${rowCtl('Width')}; r.querySelector('.ts-reset').click(); return 'reset' })()`)
await sleep(250)
cfg = JSON.parse(await readCfg())
dom = JSON.parse(await widthDom())
if (Math.abs(cfg.width - 1) > 1e-9) fail('reset should restore widthScale 1, got ' + cfg.width)
if (dom.val !== '100') fail('reset display should be "100", got ' + JSON.stringify(dom.val))
const scan = JSON.parse(await ev(`JSON.stringify((()=>{ const p=document.querySelector('.media-panel'); const ins=[...p.querySelectorAll('.ts-row')].filter(r=>r.querySelector('input.fld-num')); const withSteps=ins.filter(r=>r.querySelector('.ts-steps')); return { total:ins.length, steps:withSteps.length, missing:ins.filter(r=>!r.querySelector('.ts-steps')).map(r=>{const l=r.querySelector('.ts-lbl'); return l?l.textContent:'?'}) } })())`))
console.log('stepper scan:', JSON.stringify(scan))
if (scan.total !== scan.steps) fail('rows without steppers: ' + JSON.stringify(scan.missing))
ok('reset: widthScale back to 1; all ' + scan.total + ' numeric style rows carry steppers')

// --- 5) screenshots ----------------------------------------------------------------
{
  const cp = await import('child_process')
  const ps = [
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\' -Name W -Namespace U | Out-Null;',
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try { cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 }) } catch (e) { console.log('window restore skipped: ' + e.message) }
}
await ev(`(()=>{ if (window.__flick) return 'already'; const d=document.createElement('div'); d.style.cssText='position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'; document.body.appendChild(d); let f=0; const tick=()=>{ d.style.background=(f++%2)?'#000':'#010101'; requestAnimationFrame(tick) }; requestAnimationFrame(tick); window.__flick=d; return 'on' })()`)
await sleep(300)
const fs = await import('fs')
let shot = null
for (let attempt = 0; attempt < 6 && !shot; attempt++) {
  try { shot = await call('Page.captureScreenshot', attempt % 2 ? { format: 'png', fromSurface: false } : { format: 'png' }) }
  catch (e) { console.log('capture attempt ' + (attempt + 1) + ' failed: ' + e.message); await sleep(600) }
}
if (!shot) fail('Page.captureScreenshot kept failing')
fs.writeFileSync('tmp/ui-88-nf-fields.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-88-nf-fields.png', fs.statSync('tmp/ui-88-nf-fields.png').size, 'bytes')
const rect = JSON.parse(await ev(`JSON.stringify((()=>{ const c=document.querySelector('.cap-canvas'); if(!c) return null; const r=c.getBoundingClientRect(); return { x:r.left, y:r.top, width:r.width, height:r.height } })())`))
if (rect) {
  const clip = await call('Page.captureScreenshot', { format: 'png', clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 } })
  fs.writeFileSync('tmp/ui-89-cap-wrap.png', Buffer.from(clip.data, 'base64'))
  console.log('wrote tmp/ui-89-cap-wrap.png', fs.statSync('tmp/ui-89-cap-wrap.png').size, 'bytes')
}
await ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)
ok('screenshots ui-88 (fields) + ui-89 (wrapped caption)')

// --- 6) cleanup --------------------------------------------------------------------
await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
await sleep(500)
await ev(`(function(){ const st=window.__palmierStore.getState(); st.setCaptionPreviewEnabled(true); st.setCaptionPreviewCenter({ x: 0.5, y: 0.9 }); return 'reset' })()`)
await sleep(300)
const fin = JSON.parse(await ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); return { cfg: st.captionPreview, preview: st.captionPreviewEnabled, center: st.captionPreviewCenter, playing: st.playing, overlay: !!document.querySelector('vite-error-overlay') } })())`))
console.log('final:', JSON.stringify(fin))
if (fin.cfg !== null) fail('cleanup: config still published')
if (!fin.preview) fail('cleanup: preview switch not back on')
if (fin.center.x !== 0.5 || fin.center.y !== 0.9) fail('cleanup: center not default')
if (fin.playing) fail('cleanup: still playing')
if (fin.overlay) fail('vite error overlay present')
ok('cleanup: config null, switch on, center default, no vite overlay')
console.log('ALL WRAP + NUMFIELD CHECKS PASSED')
ws.close()
process.exit(0)
