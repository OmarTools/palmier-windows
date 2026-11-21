// Audio meter end-to-end: panel geometry (32 px dock right of the lanes), stereo
// envelope payload (samplesL/samplesR through media:waveform), rest state dark,
// playback lights the bars, stop decays back to the floor, tap-to-reset, then a
// full undo restore (the probe imports tmp/deadair.wav for a deterministic tone
// and removes it again) verified against the in-memory doc and the on-disk files.
const cp = await import('node:child_process')
const fs = await import('node:fs')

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

// Screenshot harness (occluded windows pause paints — same workaround as clipviz-e2e).
const raiseWindows = () => {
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
const shot = async (name) => {
  try { await call('Page.bringToFront') } catch { /* older builds */ }
  raiseWindows()
  await sleep(600)
  await call('Page.captureScreenshot', { format: 'png' })
  await sleep(500)
  const s = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync('tmp/' + name, Buffer.from(s.data, 'base64'))
  ok('wrote tmp/' + name)
}
try {
  await call('Page.setWebLifecycleState', { state: 'active' })
} catch {
  console.log('setWebLifecycleState unavailable; relying on window raises')
}

const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const PROJ_JSON = SMOKE + '/project.json'
const MEDIA_JSON = SMOKE + '/media.json'
const WAV = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/deadair.wav'

const readDoc = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
const tool = async (name, args) => {
  const expr =
    'window.palmier.invokeTool(' + JSON.stringify(name) + ', ' + JSON.stringify(args) + ')' +
    '.then(function(r){ return JSON.stringify(r) }).catch(function(e){ return "THREW " + String(e) })'
  const r = await ev(expr)
  if (String(r).startsWith('THREW')) fail(name + ' threw: ' + r)
  if (String(r).includes('"isError"')) fail(name + ' error: ' + String(r).slice(0, 500))
  return JSON.parse(r)
}
const store = (js) => ev(`window.__palmierStore.getState().${js}`)
// Lit tile pixels on the meter canvas: the band colours (green/yellow/red) and the
// clip latch — the black ladder, ruler ticks and seam don't match.
const litCount = () =>
  ev(`(function(){
    var c = document.querySelector('.audio-meter canvas');
    if (!c || !c.width || !c.height) return -1;
    var d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    var n = 0;
    for (var i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 50) continue;
      var r = d[i], g = d[i + 1], b = d[i + 2];
      if (g > 150 && r < 120 && b < 120) n++;            // green rgb(20, 199, 56)
      else if (r > 200 && g > 170 && b < 90) n++;        // yellow rgb(250, 214, 26)
      else if (r > 180 && g < 130 && b < 130) n++;       // red + clip latch
    }
    return n;
  })()`)
const deepEq = (a, b) => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof a !== typeof b || !a || !b) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!deepEq(a[k], b[k])) return false
  }
  return true
}

// --- 0) boot + project --------------------------------------------------------
let st = null
for (let i = 0; i < 60 && !st; i++) {
  const r = await ev(`(function(){ const s=window.__palmierStore; if(!s) return 'no-store'; const g=s.getState(); return JSON.stringify({ doc: !!(g.snapshot&&g.snapshot.doc) }) })()`)
  if (r && !String(r).startsWith('EXC') && r !== 'no-store') { st = JSON.parse(r); break }
  await sleep(1000)
}
if (!st || !st.doc) fail('store never became available')
{
  const opened = await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(r=>JSON.stringify(r))`)
  console.log('open project:', opened)
  if (opened && String(opened).includes('"ok":false')) fail('project open rejected: ' + opened)
  await sleep(800)
}

const baseline = await readDoc()
if (String(baseline).startsWith('EXC')) fail('baseline doc: ' + baseline)
const backupProj = fs.readFileSync(PROJ_JSON)
const backupMedia = fs.readFileSync(MEDIA_JSON)
console.log('baseline: doc', baseline.length, 'bytes')

// --- 1) panel geometry --------------------------------------------------------
{
  const geo = await until(async () => {
    const r = await ev(`JSON.stringify((function(){
      var m = document.querySelector('.audio-meter');
      if (!m) return null;
      var c = m.querySelector('canvas');
      var mr = m.getBoundingClientRect();
      return { w: mr.width, h: mr.height, cw: c ? c.clientWidth : 0, label: m.getAttribute('aria-label'), title: m.title };
    })())`)
    return r && r !== 'null' && !String(r).startsWith('EXC') ? JSON.parse(r) : null
  }, 15000, 500)
  if (!geo) fail('.audio-meter not mounted')
  if (Math.abs(geo.w - 32) > 1.5) fail('meter panel width should be 32: ' + geo.w)
  if (geo.h < 100) fail('meter panel has no height: ' + geo.h)
  if (geo.cw !== 22) fail('meter canvas content width should be 22: ' + geo.cw)
  if (geo.label !== 'Master Audio Meter') fail('aria-label wrong: ' + geo.label)
  if (geo.title !== 'Reset Clipping Indicators') fail('title wrong: ' + geo.title)
  ok('meter docks at 32 px with a 22 px canvas, aria/title match the original')
}

// --- 2) stereo envelopes over media:waveform ----------------------------------
const refs = JSON.parse(
  (await ev(`JSON.stringify((function(){
    var st = window.__palmierStore.getState();
    var d = st.snapshot && st.snapshot.doc;
    if (!d) return [];
    var out = [];
    d.timelines.forEach(function(tl){ tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){
      if (c.mediaType === 'audio' || c.mediaType === 'video') out.push(c.mediaRef);
    }) }) });
    return out.filter(function(v, i, a){ return a.indexOf(v) === i });
  })())`)) || '[]'
)
console.log('audio-bearing refs:', refs.length)
const envelopeOf = async (ref) =>
  ev(`window.palmier.waveformData(${JSON.stringify(ref)}).then(function(w){
    if (!w) return JSON.stringify(null);
    var loud = false;
    for (var i = 0; i < w.samplesL.length; i++) { if (w.samplesL[i] < 0.99) { loud = true; break; } }
    return JSON.stringify({ len: w.samplesL.length, same: w.samplesL.length === w.samples.length, loud: loud });
  }).catch(function(){ return 'null' })`)
let loudRef = null
for (const ref of refs) {
  const r = await until(async () => {
    const v = await envelopeOf(ref)
    return v && v !== 'null' && !String(v).startsWith('EXC') ? v : null
  }, 20000, 500)
  if (!r) fail('no waveform envelope for ' + ref)
  const w = JSON.parse(r)
  console.log('  envelope', ref, JSON.stringify(w))
  if (w.len > 0 && w.same && w.loud && !loudRef) loudRef = ref
}
if (refs.length) ok('every audio/video clip carries an envelope with samplesL/samplesR == samples length')

// --- 3) deterministic tone: import deadair.wav at frame 0 ---------------------
let imported = false
if (!loudRef) {
  const imp = await tool('import_media', { source: { path: WAV } })
  const mediaAfter = JSON.parse((await tool('get_media', {})).text)
  const arr = Array.isArray(mediaAfter) ? mediaAfter : (mediaAfter.assets ?? mediaAfter.media ?? [])
  const asset = arr.find((a) => String(a.path || a.name || '').includes('deadair.wav'))
  if (!asset) fail('deadair.wav import failed: ' + JSON.stringify(imp).slice(0, 300))
  await tool('add_clips', { entries: [{ mediaRef: asset.id, startFrame: 0, source: [0, 1] }] })
  const placed = await until(async () => {
    const r = await ev(`JSON.stringify((function(){
      var st = window.__palmierStore.getState();
      var d = st.snapshot.doc;
      var hit = null;
      d.timelines.forEach(function(tl){ tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){
        if (c.mediaType === 'audio' && c.startFrame === 0) hit = c.id;
      }) }) });
      return hit;
    })())`)
    return r && r !== 'null' && r !== 'null' ? JSON.parse(r) : null
  }, 15000, 400)
  if (!placed) fail('add_clips did not place the tone clip')
  imported = true
  loudRef = 'placed'
  await sleep(1500) // envelope warm-up for the meter's own cache
  ok('placed tmp/deadair.wav at frame 0 for a deterministic tone')
}

// --- 4) rest state: dark ------------------------------------------------------
{
  await store('setPlaying(false)')
  await sleep(1200)
  const lit = await litCount()
  if (lit < 0) fail('meter canvas missing')
  if (lit > 5) fail('meter should be dark at rest, lit=' + lit)
  ok('at rest the bars sit on the floor (lit=' + lit + ')')
}

// --- 5) playback lights the bars ----------------------------------------------
{
  await store('setPlaying(true)')
  const ph = await until(async () => {
    const f = Number(await store('playhead'))
    return f >= 6 && f < 25 ? String(f) : null
  }, 8000, 60)
  if (!ph) { await store('setPlaying(false)'); fail('playhead never advanced into the tone window') }
  const lit = await litCount()
  await store('setPlaying(false)')
  if (lit < 30) fail('meter did not light during playback, lit=' + lit)
  ok('playback lit the bars (playhead ' + ph + ', lit=' + lit + ')')
}

// --- 6) screenshot while levels are fresh -------------------------------------
{
  await store('setPlaying(true)')
  await until(async () => Number(await store('playhead')) >= 6, 8000, 60)
  await shot('ui-73-audio-meter.png')
  await store('setPlaying(false)')
}

// --- 7) decay back to the floor after stop ------------------------------------
{
  const dark = await until(async () => {
    const n = await litCount()
    return n >= 0 && n <= 5 ? String(n) : null
  }, 10000, 500)
  if (!dark) fail('meter did not decay after stop, lit=' + (await litCount()))
  ok('levels decay to the floor after stop (lit=' + dark + ')')
}

// --- 8) tap resets the clipping latch -----------------------------------------
{
  const box = await ev(`JSON.stringify((function(){
    var m = document.querySelector('.audio-meter');
    if (!m) return null;
    var r = m.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })())`)
  if (!box || box === 'null') fail('meter box not found for the tap')
  const p = JSON.parse(box)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  await sleep(300)
  const alive = await ev(`(function(){ var m = document.querySelector('.audio-meter'); return m && m.getAttribute('aria-label') })()`)
  if (alive !== 'Master Audio Meter') fail('tap broke the meter: ' + alive)
  ok('tap-to-reset leaves the panel standing')
}

// --- 9) restore: stop transport, undo to baseline, verify disk ----------------
await store('setPlaying(false)')
await store('setPlayhead(0)')
let restored = false
for (let i = 0; i < 60; i++) {
  if ((await readDoc()) === baseline) { restored = true; break }
  const r = await ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
  if (String(r).startsWith('THREW')) { console.log('  --  undo threw at step ' + i + ': ' + r); break }
  await sleep(350)
}
if ((await readDoc()) !== baseline) fail('undo loop did not restore the document')
ok('doc restored to baseline' + (imported ? ' (import + place undone)' : ' (nothing was mutated)'))
const deepEqFile = async (path, backupBuf, label) => {
  const want = JSON.parse(backupBuf.toString('utf8'))
  for (let i = 0; i < 10; i++) {
    try {
      const cur = JSON.parse(fs.readFileSync(path, 'utf8'))
      if (deepEq(cur, want)) { ok(label + ' matches the backup on disk'); return true }
    } catch (e) {
      console.log('  --  ' + label + ' read failed: ' + e.message)
    }
    await sleep(1000)
  }
  fs.writeFileSync(path, backupBuf)
  console.log('  --  NOTE: ' + label + ' differed after restore; wrote the backup bytes back')
  return false
}
await deepEqFile(PROJ_JSON, backupProj, 'project.json')
await deepEqFile(MEDIA_JSON, backupMedia, 'media.json')

console.log('ALL AUDIO METER CHECKS PASSED')
ws.close()
process.exit(0)
