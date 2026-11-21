// Caption animation verification for the word-position fix + the 8 new presets.
//
// (1) PARITY: a settled per-word animation must rasterize (near-)identically to the
//     static line — same ink bbox, same raster size, same ink — for centre/left/right
//     alignment and for widthScale != 1. Before the runAnchor/px fixes, each word was
//     drawn half its own width to the left (gaps/overlaps, first word out of frame)
//     and the fit grew the raster to contain the mess (~2x the static width).
// (2) ENVELOPES: the travel/scale/rotate presets must GROW the raster to hold their
//     worst frame (the dy/scale/rotate envelopes in text.ts) and stay bounded.
// (3) GALLERY: 16 cells end to end — click a new preset, the config commits, the
//     preview animates; Off goes static.
// (4) Screenshot tmp/ui-90-anim-words.png, then leave the app on the Media tab.
// Synthetic rasters only — the document is never mutated.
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
const clickHead = (label) => ev(`(function(){ const p=document.querySelector('.media-panel'); if(!p) return 'no-panel'; const b=[...p.querySelectorAll('button.insp-head')].find(x=>x.textContent.indexOf('${label}')>=0); if(!b) return 'no-head'; b.click(); return 'clicked' })()`)
const readS = () => ev(`JSON.stringify((()=>{ const st=window.__palmierStore.getState(); const c=st.captionPreview; return { cfg: c?{ preset:c.preset }:null, preview: st.captionPreviewEnabled, center: st.captionPreviewCenter } })())`)

// --- 0) boot + base clip ---------------------------------------------------------
let ready = null
for (let i = 0; i < 30 && !ready; i++) {
  ready = await ev(`!!window.__palmierText`)
  if (ready !== true) { ready = null; await sleep(1000) }
}
if (!ready) fail('__palmierText hook never appeared — is the dev app running?')
const opened = await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(r=>JSON.stringify(r))`)
if (opened && String(opened).includes('"ok":false')) fail('project open rejected: ' + opened)
const clipJson = await until(() => ev(`(function () {
  var st = window.__palmierStore && window.__palmierStore.getState()
  var doc = st && st.snapshot && st.snapshot.doc
  if (!doc) return null
  for (var i = 0; i < doc.timelines.length; i++) {
    var tl = doc.timelines[i]
    for (var j = 0; j < tl.tracks.length; j++) {
      var cs = tl.tracks[j].clips
      for (var k = 0; k < cs.length; k++) if (cs[k].id === 'c4mntupze') return JSON.stringify(cs[k])
    }
  }
  return null
})()`), 15000)
if (typeof clipJson !== 'string' || clipJson.length < 10) fail('smoke text clip not found')
const baseClip = JSON.parse(clipJson)

const LONG = 'The quick brown fox jumps over the lazy dog again and again and again'
const STYLE = { fontSize: 160, fontName: 'Arial Black', isBold: true, alignment: 'center' }
const mkClip = (mut) => {
  const c = JSON.parse(JSON.stringify(baseClip))
  c.textContent = LONG
  c.textStyle = { ...c.textStyle, ...STYLE, ...(mut.style || {}) }
  c.textAnimation = mut.anim || undefined
  c.wordTimings = undefined
  return c
}
const STATIC = mkClip({})
const ANIM = (preset, per) => mkClip({ anim: { preset, perWordFrames: per || 6 } })

// Rasterize two clips in one page evaluation; report ink bbox, size and a coarse
// grid of each, so parity/animation claims are checked against actual pixels.
const pair = async (a, relA, b, relB) => {
  const expr = `(function () {
    function run(clip, rel) {
      var r = window.__palmierText.rasterize(clip, 1920, 1080, { relFrame: rel })
      if (!r) return null
      var ctx = r.canvas.getContext('2d')
      var d = ctx.getImageData(0, 0, r.w, r.h).data
      var x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, n = 0
      for (var y = 0; y < r.h; y++) for (var x = 0; x < r.w; x++) {
        if (d[(y * r.w + x) * 4 + 3] > 8) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
      }
      var sx = Math.max(1, Math.floor(r.w / 48)), sy = Math.max(1, Math.floor(r.h / 27)), grid = []
      for (var gy = 0; gy < r.h; gy += sy) for (var gx = 0; gx < r.w; gx += sx) {
        var i = (gy * r.w + gx) * 4; grid.push(d[i + 3])
      }
      return { x0: x0, y0: y0, x1: x1, y1: y1, n: n, w: r.w, h: r.h, grid: grid }
    }
    var A = run(${JSON.stringify(a)}, ${relA})
    var B = run(${JSON.stringify(b)}, ${relB})
    return JSON.stringify({ A: A, B: B })
  })()`
  const raw = await ev(expr)
  if (typeof raw !== 'string' || raw.startsWith('EXC')) fail('rasterize pair: ' + String(raw).slice(0, 300))
  return JSON.parse(raw)
}
const gridDiff = (a, b) => {
  if (!a || !b || a.grid.length !== b.grid.length) return -1
  let s = 0
  for (let i = 0; i < a.grid.length; i++) s += Math.abs(a.grid[i] - b.grid[i])
  return +(s / a.grid.length).toFixed(2)
}
let failures = 0
const assert = (c, m) => { if (c) ok(m); else { failures++; console.log('FAIL  ' + m) } }

// --- 1) parity: settled wordReveal == static line --------------------------------
const ALIGN_CASES = [
  { name: 'centre', style: {} },
  { name: 'left', style: { alignment: 'left' } },
  { name: 'right', style: { alignment: 'right' } },
  { name: 'centre widthScale 1.5', style: { widthScale: 1.5 } },
  { name: 'left widthScale 0.8', style: { alignment: 'left', widthScale: 0.8 } }
]
for (const c of ALIGN_CASES) {
  const s = mkClip({ style: c.style })
  const a = mkClip({ style: c.style, anim: { preset: 'wordReveal', perWordFrames: 6 } })
  // rel well past wordCount * perWordFrames: LONG wraps to ~4 lines (~15 words), so
  // the stagger (i * 6) needs rel ≥ ~90 before every word sits at alpha 1.
  const r = await pair(s, 0, a, 999)
  const { A, B } = r
  if (!A || !B || A.n < 500) fail(c.name + ': no ink? ' + JSON.stringify(r).slice(0, 200))
  const box = Math.max(6, Math.round(A.w * 0.004))
  assert(Math.abs(A.x0 - B.x0) <= box && Math.abs(A.x1 - B.x1) <= box && Math.abs(A.y0 - B.y0) <= box && Math.abs(A.y1 - B.y1) <= box,
    `parity ${c.name}: ink bbox static [${A.x0},${A.y0}..${A.x1},${A.y1}] vs settled [${B.x0},${B.y0}..${B.x1},${B.y1}] (≤${box}px)`)
  assert(Math.abs(A.w - B.w) <= 64 && Math.abs(A.h - B.h) <= 64,
    `parity ${c.name}: raster size ${A.w}x${A.h} vs ${B.w}x${B.h} (≤64px)`)
  const ratio = B.n / A.n
  assert(ratio >= 0.9 && ratio <= 1.1, `parity ${c.name}: ink ${B.n}/${A.n} = ${ratio.toFixed(3)} in [0.9,1.1]`)
}

// --- 2) envelopes: travel/scale/rotate grow the raster, bounded -------------------
const s0 = await pair(STATIC, 0, STATIC, 0)
const SW = s0.A.w, SH = s0.A.h
const ENVELOPE_CASES = [
  { name: 'wordSlide mid-travel', clip: ANIM('wordSlide'), rel: 15, minDh: 150, minDw: -20 },
  { name: 'wordRise travel', clip: ANIM('wordRise'), rel: 3, minDh: 150, minDw: -20 },
  { name: 'wordBounce travel', clip: ANIM('wordBounce'), rel: 5, minDh: 200, minDw: -20 },
  { name: 'wordWave ripple', clip: ANIM('wordWave'), rel: 10, minDh: 50, minDw: -20 },
  { name: 'wordPop scale', clip: ANIM('wordPop'), rel: 6, minDh: -20, minDw: 20 },
  { name: 'zoomIn scale', clip: ANIM('zoomIn', 3), rel: 3, minDh: -20, minDw: 10 },
  { name: 'wordSpin rotation', clip: ANIM('wordSpin'), rel: 6, minDh: 100, minDw: -20 },
  { name: 'fadeIn travel', clip: ANIM('fadeIn'), rel: 3, minDh: 50, minDw: -20 },
  { name: 'wordFade visible', clip: ANIM('wordFade'), rel: 10, minDh: -20, minDw: -20 }
]
for (const c of ENVELOPE_CASES) {
  const r = await pair(STATIC, 0, c.clip, c.rel)
  const { A, B } = r
  if (!B || B.n < 300) fail(c.name + ': no ink at rel ' + c.rel)
  const dw = B.w - A.w, dh = B.h - A.h
  assert(dw >= c.minDw && dh >= c.minDh, `envelope ${c.name}: ${B.w}x${B.h} vs static ${SW}x${SH} (Δw ${dw}, Δh ${dh} ≥ ${c.minDw}/${c.minDh})`)
  assert(B.w <= SW + 700 && B.h <= SH + 700, `envelope ${c.name}: bounded (${B.w}x${B.h})`)
  assert(B.x0 >= 0 && B.y0 >= 0 && B.x1 <= B.w - 1 && B.y1 <= B.h - 1, `envelope ${c.name}: ink inside the raster`)
}
// The wave actually animates: same clip, two frames, different pixels.
{
  const r = await pair(ANIM('wordWave'), 5, ANIM('wordWave'), 11)
  assert(r.A && r.B && gridDiff(r.A, r.B) > 1, `wordWave animates across frames (grid diff ${r.A && r.B ? gridDiff(r.A, r.B) : 'n/a'})`)
}
// typewriter/wordReveal old favourites still behave (settled ink present, bounded)
{
  const r = await pair(STATIC, 0, ANIM('typewriter'), 60)
  assert(r.B && r.B.n > 500 && r.B.w <= SW + 40, `typewriter rel60 settled: ${r.B && r.B.n} ink, w ${r.B && r.B.w} ≤ static+40`)
}

// --- 3) gallery: 16 cells, new preset commits, preview animates --------------------
await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
await sleep(400)
await clickSel(`document.querySelector('.mp-tab[title="Captions"]')`)
await sleep(700)
if (await clickHead('Animation') !== 'clicked') fail('Animation header not found')
await sleep(400)
const gallery = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('.cap-preset')].map(x=>x.title))`))
console.log('gallery:', JSON.stringify(gallery))
const EXPECTED = ['Off', 'Pop In', 'Slide Up', 'Typewriter', 'Fade In', 'Zoom In',
  'Word Reveal', 'Word Slide', 'Highlight', 'Highlight Block',
  'Word Fade', 'Word Pop', 'Word Rise', 'Word Bounce', 'Word Wave', 'Word Spin']
assert(gallery.join('|') === EXPECTED.join('|'), 'gallery carries all 16 presets in order')
await clickSel(`document.querySelector('.cap-preset[title="Word Pop"]')`)
await sleep(400)
let s = JSON.parse(await readS())
assert(s.cfg && s.cfg.preset === 'wordPop', 'click Word Pop commits config.preset (got ' + (s.cfg && s.cfg.preset) + ')')
// An always-animating preset must paint different frames over time.
await clickSel(`document.querySelector('.cap-preset[title="Word Wave"]')`)
await sleep(500)
const grid = () => ev(`JSON.stringify((()=>{ const c=document.querySelector('.cap-canvas'); if(!c) return null; const g=c.getContext('2d'); const d=g.getImageData(0,0,c.width,c.height).data; const out=[]; const sx=Math.max(1,Math.floor(c.width/64)), sy=Math.max(1,Math.floor(c.height/36)); for(let y=0;y<c.height;y+=sy){ for(let x=0;x<c.width;x+=sx){ const i=(y*c.width+x)*4; out.push(d[i],d[i+1],d[i+2],d[i+3]) } } return out })())`)
{
  const grids = []
  for (let i = 0; i < 4; i++) { grids.push(JSON.parse(await grid())); await sleep(220) }
  const distinct = new Set(grids.map((g) => JSON.stringify(g))).size
  assert(distinct >= 3, 'preview animates live for Word Wave (distinct frames: ' + distinct + '/4)')
}
await clickSel(`document.querySelector('.cap-preset[title="Off"]')`)
await sleep(300)
s = JSON.parse(await readS())
assert(s.cfg && s.cfg.preset === 'none', 'Off resets config.preset')

// --- 4) screenshot ui-90 ------------------------------------------------------------
await clickSel(`document.querySelector('.cap-preset[title="Word Reveal"]')`)
await sleep(320) // mid-entrance: partially revealed words at their true positions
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
fs.writeFileSync('tmp/ui-90-anim-words.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-90-anim-words.png', fs.statSync('tmp/ui-90-anim-words.png').size, 'bytes')
await ev(`window.__flick && (window.__flick.remove(), window.__flick=null, 'off')`)

// --- 5) cleanup: back to a clean Media-tab state ------------------------------------
await clickSel(`document.querySelector('.mp-tab[title="Media"]')`)
await sleep(400)
s = JSON.parse(await readS())
assert(s.cfg === null, 'unmount: config cleared on the Media tab')
assert(s.preview === true, 'preview switch kept on')

console.log(failures ? `RESULT: ${failures} FAILURE(S)` : 'RESULT: all checks passed')
ws.close()
process.exit(failures ? 1 : 0)
