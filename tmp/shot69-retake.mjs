// Re-take ui-69: dress the Curves + Color Wheels editors, scroll the Curves header
// to the top of the inspector so the canvas and the wheel pads share the frame,
// shoot, then undo back to the baseline doc and verify the disk files.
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
  console.log('setWebLifecycleState unavailable')
}

const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const PROJ_JSON = SMOKE + '/project.json'
const MEDIA_JSON = SMOKE + '/media.json'

const readDoc = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
const boxOf = async (title, sel) => {
  const r = await ev(`JSON.stringify((function(){
    var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
    var head = null;
    for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf(${JSON.stringify(title)}) >= 0) { head = heads[i]; break; }
    if (!head) return null;
    var sec = head.closest('.insp-section');
    if (!sec.querySelector('.chev.open')) head.click();
    var e = sec.querySelector(${JSON.stringify(sel)});
    if (!e) return { found: false };
    e.scrollIntoView({ block: 'center', inline: 'nearest' });
    var b = e.getBoundingClientRect();
    return { found: true, x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height };
  })())`)
  if (!r || r === 'null' || String(r).startsWith('EXC')) return null
  const o = JSON.parse(r)
  return o.found ? o : null
}
const drag = async (x1, y1, x2, y2, steps = 6) => {
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 })
  for (let i = 1; i <= steps; i++) {
    await call('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(x1 + ((x2 - x1) * i) / steps),
      y: Math.round(y1 + ((y2 - y1) * i) / steps),
      button: 'left'
    })
    await sleep(30)
  }
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 })
}
const deepEq = (a, b) => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof a !== typeof b || !a || !b) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!deepEq(a[k], b[k])) return false
  }
  return true
}

// --- baseline ------------------------------------------------------------------
const baseline = await readDoc()
if (String(baseline).startsWith('EXC')) fail('baseline doc: ' + baseline)
const backupProj = fs.readFileSync(PROJ_JSON)
const backupMedia = fs.readFileSync(MEDIA_JSON)
let VID = await ev(`JSON.stringify((function(){
  var st = window.__palmierStore.getState();
  var tl = st.snapshot.doc.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || st.snapshot.doc.timelines[0];
  var best = null;
  tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){
    if (c.mediaType === 'video' && (!best || c.durationFrames > best.durationFrames)) best = c;
  }) });
  return best ? best.id : null;
})())`)
if (!VID || VID === 'null' || String(VID).startsWith('EXC')) fail('no video clip')
VID = JSON.parse(VID)
await ev(`(window.__palmierStore.getState().select([${JSON.stringify(VID)}]), 'ok')`)
await sleep(700)
console.log('baseline', baseline.length, 'bytes, clip', VID)

// --- dress ---------------------------------------------------------------------
{
  const c = await boxOf('Curves', '.curve-wrap canvas')
  if (!c) fail('curves canvas missing')
  await sleep(300)
  await drag(c.x - c.w * 0.3, c.y + c.h * 0.3, c.x - c.w * 0.1, c.y - c.h * 0.15)
  const w = await boxOf('Color Wheels', '.wheel-pad')
  if (!w) fail('wheel pad missing')
  await sleep(300)
  await drag(w.x, w.y, w.x + w.w * 0.3, w.y - w.h * 0.15)
  const ready = await until(async () => {
    const r = await ev(`JSON.stringify((function(){
      var st = window.__palmierStore.getState();
      var tl = st.snapshot.doc.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || st.snapshot.doc.timelines[0];
      var clip = null;
      tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){ if (c.id === ${JSON.stringify(VID)}) clip = c; }) });
      if (!clip) return null;
      var types = (clip.effects || []).map(function(e){ return e.type; });
      return (types.indexOf('color.curves') >= 0 && types.indexOf('color.wheels') >= 0) ? types : null;
    })())`)
    return r && !String(r).startsWith('EXC') ? r : null
  }, 8000, 300)
  if (!ready) fail('dress did not produce color.curves + color.wheels')
  ok('dressed: curve + wheel active')
}

// --- frame + shoot -------------------------------------------------------------
{
  const r = await ev(`(function(){
    var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
    for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('Curves') >= 0) {
      heads[i].scrollIntoView({ block: 'start', inline: 'nearest' });
      return 'scrolled';
    }
    return 'miss';
  })()`)
  if (r !== 'scrolled') fail('could not scroll to Curves: ' + r)
  await sleep(600)
  await shot('ui-69-adjust-curves.png')
}

// --- restore -------------------------------------------------------------------
let restored = false
for (let i = 0; i < 60; i++) {
  if ((await readDoc()) === baseline) { restored = true; break }
  const r = await ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
  if (String(r).startsWith('THREW')) { console.log('  --  undo threw at step ' + i + ': ' + r); break }
  await sleep(350)
}
if ((await readDoc()) !== baseline) fail('undo loop did not restore the document')
ok('doc restored to baseline')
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

console.log('SHOT RETAKE DONE')
ws.close()
process.exit(0)
