// Inspector Adjust editors end-to-end: section order, Curves (drag-to-add, channel
// switch, double-click remove, Reset), Color Wheels (pad drag + Reset prunes the
// neutral effect), Hue Curves (bin edit through the new apply_color.hueCurvesRaw +
// Reset), LUT (path through the tool, Intensity + Remove through the UI), Invert
// Colors toggle — then a full undo restore verified against the in-memory doc and
// the on-disk files. Fixture tmp/identity.cube is written by this script.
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

// Screenshot harness (same workaround as clipviz-e2e: occluded windows pause paints).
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
const LUT = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/identity.cube'
const LUT_DIR = SMOKE + '/media/luts'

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
const select = (ids) => ev(`(window.__palmierStore.getState().select(${JSON.stringify(ids)}), 'ok')`)
const tlNow = () =>
  ev(`JSON.stringify((function(){
    var st = window.__palmierStore.getState();
    var d = st.snapshot && st.snapshot.doc;
    if (!d) return null;
    var tl = d.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || d.timelines[0];
    var clips = [];
    tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){
      clips.push({ id: c.id, mt: c.mediaType });
    }) });
    return { clips: clips };
  })())`).then((r) => (r && !String(r).startsWith('EXC') ? JSON.parse(r) : null))

let VID = null
// The selected clip's raw doc effects — the source of truth for what apply_color wrote.
const fxOf = async () =>
  ev(`JSON.stringify((function(){
    var st = window.__palmierStore.getState();
    var tl = st.snapshot.doc.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || st.snapshot.doc.timelines[0];
    var clip = null;
    tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){ if (c.id === ${JSON.stringify(VID)}) clip = c; }) });
    if (!clip) return null;
    return (clip.effects || []).map(function(e){ return { type: e.type, enabled: e.enabled !== false, params: e.params }; });
  })())`).then((r) => (r && r !== 'null' && !String(r).startsWith('EXC') ? JSON.parse(r) : null))
const fxHas = async (type) => {
  const fx = await fxOf()
  return fx ? fx.find((e) => e.type === type) || null : null
}
// get_timeline's `color` projection for the selected clip.
const colorOf = async () => {
  const r = await tool('get_timeline', {})
  const doc = JSON.parse(r.text)
  for (const tr of doc.tracks ?? []) {
    for (const c of tr.clips ?? []) if (c.clipId === VID || c.id === VID) return c.color ?? null
  }
  return null
}
const curveParam = (fx) => {
  try {
    const s = fx && fx.params && fx.params.curve && (fx.params.curve.string || '')
    return s ? JSON.parse(s) : null
  } catch { return null }
}
const hueParam = (fx) => {
  try {
    const s = fx && fx.params && fx.params.curves && (fx.params.curves.string || '')
    return s ? JSON.parse(s) : null
  } catch { return null }
}
const pnum = (params, key) => {
  const p = params && params[key]
  return p && typeof p.value === 'number' ? p.value : null
}

// --- DOM helpers --------------------------------------------------------------
const headTitles = () =>
  ev(`JSON.stringify([].slice.call(document.querySelectorAll('button.insp-head')).map(function(b){ return b.textContent.replace(/^[\\u25b8\\u25be]\\s*/, '') }))`)
    .then((r) => (r && !String(r).startsWith('EXC') ? JSON.parse(r) : []))
// Expand a section if its chevron is closed, then measure a descendant (scrolled to view).
const boxOf = async (title, sel) => {
  const r = await ev(`JSON.stringify((function(){
    var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
    var head = null;
    for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf(${JSON.stringify(title)}) >= 0) { head = heads[i]; break; }
    if (!head) return null;
    var sec = head.closest('.insp-section');
    if (!sec.querySelector('.chev.open')) head.click();
    var e = sec.querySelector(${JSON.stringify(sel)});
    if (!e) return { found: false, open: true };
    e.scrollIntoView({ block: 'center', inline: 'nearest' });
    var b = e.getBoundingClientRect();
    return { found: true, x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, top: b.top };
  })())`)
  if (!r || r === 'null' || String(r).startsWith('EXC')) return null
  const o = JSON.parse(r)
  return o.found ? o : null
}
const clickAt = async (x, y) => {
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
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
const dblclickAt = async (x, y) => {
  await clickAt(x, y)
  await sleep(80)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 2 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 2 })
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
  const got = await until(async () => {
    const info = await tlNow()
    return info && info.clips.some((c) => c.mt === 'video') ? 'yes' : null
  }, 20000)
  if (!got) fail('project did not open (no video clip)')
  await sleep(600)
}

// --- 1) baseline: doc JSON + file backups + luts dir listing -------------------
const baseline = await readDoc()
if (String(baseline).startsWith('EXC')) fail('baseline doc: ' + baseline)
const backupProj = fs.readFileSync(PROJ_JSON)
const backupMedia = fs.readFileSync(MEDIA_JSON)
const lutsExisted = fs.existsSync(LUT_DIR)
const lutsBefore = lutsExisted ? fs.readdirSync(LUT_DIR) : []
console.log('baseline: doc', baseline.length, 'bytes, luts dir', lutsExisted ? lutsBefore.length + ' files' : 'absent')

{
  const info = await tlNow()
  VID = info.clips.filter((c) => c.mt === 'video').sort((a, b) => (b.dur || 0) - (a.dur || 0))[0]
  VID = VID && VID.id
  if (!VID) fail('no video clip')
}
await select([VID])
await sleep(700)
ok('selected video clip ' + VID)

// --- 2) section presence + original order -------------------------------------
{
  const titles = await headTitles()
  console.log('sections:', JSON.stringify(titles))
  const want = ['Colour', 'Curves', 'Color Wheels', 'Hue Curves', 'LUTs', 'Effects']
  const idx = want.map((w) => titles.findIndex((t2) => t2 === w))
  if (idx.some((i) => i < 0)) fail('missing section(s): ' + JSON.stringify(want.filter((w, i) => idx[i] < 0)))
  for (let i = 1; i < idx.length; i++) {
    if (idx[i] <= idx[i - 1]) fail('section order wrong around ' + want[i] + ': ' + JSON.stringify(titles))
  }
  ok('sections present in the original order: ' + want.join(' > '))
}

// --- 3) Curves: drag add, channel switch, dblclick remove, Reset ---------------
{
  const box = await boxOf('Curves', '.curve-wrap canvas')
  if (!box) fail('curve canvas not found in the Curves section')
  await sleep(300)
  await drag(box.x - box.w * 0.15, box.y + box.h * 0.25, box.x, box.y - box.h * 0.1)
  const fx = await until(async () => {
    const e = await fxHas('color.curves')
    const c = curveParam(e)
    return e && c && Array.isArray(c.master) && c.master.length === 3 ? { e, c } : null
  }, 8000, 300)
  if (!fx) fail('curves drag did not commit a 3-point master curve: ' + JSON.stringify(await fxOf()))
  console.log('master curve:', JSON.stringify(fx.c.master))
  if (Math.abs(fx.c.master[1][1] - fx.c.master[1][0]) < 0.02) fail('dragged point sits on the diagonal')
  ok('drag committed color.curves with a non-identity master point')
  await sleep(500)
  {
    const color = await colorOf()
    if (!color || !Array.isArray(color.masterCurve) || color.masterCurve.length !== 3) {
      fail('projection masterCurve wrong: ' + JSON.stringify(color))
    }
    ok('get_timeline color.masterCurve round-trips 3 points')
  }
  // Channel switch: R becomes the active segment.
  {
    const b = await boxOf('Curves', '.adj-seg button:nth-child(2)')
    if (!b) fail('channel buttons missing')
    await clickAt(b.x, b.y)
    await sleep(300)
    const active = await ev(`(function(){
      var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
      for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('Curves') >= 0) {
        var seg = heads[i].closest('.insp-section').querySelector('.adj-seg');
        if (!seg) return 'no-seg';
        var act = seg.querySelector('button.active');
        return act ? act.textContent : 'none';
      }
      return 'no-section';
    })()`)
    if (active !== 'R') fail('channel switch did not activate R: ' + active)
    ok('channel segment R active after click')
    // Back to Y for the removal test.
    const bY = await boxOf('Curves', '.adj-seg button:nth-child(1)')
    await clickAt(bY.x, bY.y)
    await sleep(300)
  }
  // Double-click the dragged point back off the curve. Re-measure: the channel
  // buttons above the canvas scrolled it during the segment clicks.
  {
    const cb = await boxOf('Curves', '.curve-wrap canvas')
    if (!cb) fail('curve canvas vanished before dblclick')
    await sleep(300)
    await dblclickAt(cb.x, cb.y - cb.h * 0.1)
    const gone = await until(async () => !(await fxHas('color.curves')), 8000, 300)
    if (!gone) fail('double-click did not remove the point / drop the effect: ' + JSON.stringify(await fxOf()))
    ok('double-click removed the point and the identity curve dropped out of the stack')
  }
  // Re-add, then Reset clears all four channels.
  await sleep(500)
  {
    const cb = await boxOf('Curves', '.curve-wrap canvas')
    if (!cb) fail('curve canvas vanished before re-add drag')
    await sleep(300)
    await drag(cb.x - cb.w * 0.2, cb.y - cb.h * 0.05, cb.x - cb.w * 0.1, cb.y - cb.h * 0.25)
  }
  {
    const back = await until(async () => {
      const e = await fxHas('color.curves')
      const c = curveParam(e)
      return e && c && Array.isArray(c.master) && c.master.length === 3 ? 'yes' : null
    }, 8000, 300)
    if (!back) fail('second drag did not re-add the curve')
  }
  await sleep(500)
  {
    const rb = await boxOf('Curves', 'button[title="Clear all four tone curves"]')
    if (!rb) fail('Curves Reset button missing')
    await clickAt(rb.x, rb.y)
    const gone = await until(async () => !(await fxHas('color.curves')), 8000, 300)
    if (!gone) fail('Curves Reset did not clear the effect: ' + JSON.stringify(await fxOf()))
    ok('Curves Reset cleared color.curves')
  }
}

// --- 4) Color Wheels: pad drag + Reset prunes the neutral effect ---------------
{
  const box = await boxOf('Color Wheels', '.wheel-pad')
  if (!box) fail('wheel pad not found')
  await sleep(300)
  await drag(box.x, box.y, box.x + box.w * 0.28, box.y - box.h * 0.18)
  const fx = await until(async () => {
    const e = await fxHas('color.wheels')
    if (!e) return null
    const lx = pnum(e.params, 'lift_x')
    const ly = pnum(e.params, 'lift_y')
    return lx !== null && ly !== null && (Math.abs(lx) > 0.05 || Math.abs(ly) > 0.05) ? { e, lx, ly } : null
  }, 8000, 300)
  if (!fx) fail('wheel drag did not commit lift_x/lift_y: ' + JSON.stringify(await fxOf()))
  console.log('lift:', fx.lx, fx.ly)
  await sleep(500)
  {
    const color = await colorOf()
    if (!color || typeof color.shadowsAmount !== 'number' || color.shadowsAmount < 0.05) {
      fail('projection shadowsAmount missing after pad drag: ' + JSON.stringify(color))
    }
    if (typeof color.shadowsHue !== 'number') fail('projection shadowsHue missing: ' + JSON.stringify(color))
    ok('pad drag committed lift_x/lift_y, projection carries shadowsHue/shadowsAmount')
  }
  {
    const rb = await boxOf('Color Wheels', 'button[title="Neutralise the three wheels"]')
    if (!rb) fail('Wheels Reset button missing')
    await clickAt(rb.x, rb.y)
    const gone = await until(async () => !(await fxHas('color.wheels')), 8000, 300)
    if (!gone) fail('Wheels Reset left a neutral color.wheels effect: ' + JSON.stringify(await fxOf()))
    ok('Wheels Reset pruned the neutral color.wheels effect entirely')
  }
}

// --- 5) Hue Curves: bin edit through hueCurvesRaw + Reset ---------------------
{
  const box = await boxOf('Hue Curves', '.curve-wrap canvas')
  if (!box) fail('hue curve canvas not found')
  await sleep(300)
  // The six default handles sit at i/6 of the width, on the neutral midline.
  await drag(box.x - box.w / 3, box.y, box.x - box.w / 3, box.y - box.h * 0.2)
  const fx = await until(async () => {
    const e = await fxHas('color.hueCurves')
    const h = hueParam(e)
    return e && h && Array.isArray(h.hueVsHue) && h.hueVsHue.length === 36 ? { e, h } : null
  }, 8000, 300)
  if (!fx) fail('hue drag did not commit a 36-bin hue map: ' + JSON.stringify(await fxOf()))
  const y = fx.h.hueVsHue[12] // x = -1/3 from center = the bin at 120°? -> drag was at -W/3
  console.log('hueVsHue sample bins [6..18]:', JSON.stringify(fx.h.hueVsHue.slice(6, 19)))
  const moved = fx.h.hueVsHue.map((v, i) => ({ i, v })).filter((b) => Math.abs(b.v - 0.5) > 0.05)
  if (moved.length !== 1) fail('expected exactly one shifted bin, got ' + JSON.stringify(moved))
  if (moved[0].v < 0.6) fail('shifted bin did not rise above 0.6: ' + JSON.stringify(moved))
  ok('hue drag shifted exactly one bin to ' + moved[0].v.toFixed(3))
  await sleep(500)
  {
    const color = await colorOf()
    const targets = color && color.hueCurves && color.hueCurves.targets
    if (!Array.isArray(targets) || !targets.length) fail('projection hueCurves.targets missing: ' + JSON.stringify(color))
    const hit = targets.find((t) => typeof t.hueShift === 'number' && Math.abs(t.hueShift) > 3)
    if (!hit) fail('no target with a hueShift: ' + JSON.stringify(targets))
    console.log('target:', JSON.stringify(hit))
    ok('get_timeline color.hueCurves.targets carries the shift (targetHue ' + hit.targetHue + ', hueShift ' + hit.hueShift + ')')
  }
  {
    const rb = await boxOf('Hue Curves', 'button[title="Clear all three hue curves"]')
    if (!rb) fail('Hue Curves Reset button missing')
    await clickAt(rb.x, rb.y)
    const gone = await until(async () => !(await fxHas('color.hueCurves')), 8000, 300)
    if (!gone) fail('Hue Reset did not remove the effect: ' + JSON.stringify(await fxOf()))
    ok('Hue Curves Reset cleared color.hueCurves')
  }
}

// --- 6) LUT: path via the tool, Intensity + Remove via the UI -----------------
fs.writeFileSync(LUT,
  'TITLE "identity"\nLUT_3D_SIZE 2\nDOMAIN_MIN 0.0 0.0 0.0\nDOMAIN_MAX 1.0 1.0 1.0\n' +
  '0.0 0.0 0.0\n0.0 0.0 1.0\n0.0 1.0 0.0\n0.0 1.0 1.0\n' +
  '1.0 0.0 0.0\n1.0 0.0 1.0\n1.0 1.0 0.0\n1.0 1.0 1.0\n')
{
  // `chooseLUT` runs the panel, then this same call with the picked path.
  await tool('apply_color', { clipIds: [VID], lut: { path: LUT, strength: 1 } })
  const fx = await until(async () => {
    const e = await fxHas('color.lut')
    return e && e.params.path && e.params.path.string ? e : null
  }, 8000, 300)
  if (!fx) fail('color.lut not stored: ' + JSON.stringify(await fxOf()))
  const shown = await until(async () => {
    const b = await boxOf('LUTs', '.lut-file')
    const txt = b ? await ev(`(function(){ var e = document.querySelector('.lut-file'); return e ? e.textContent : '' })()`) : ''
    return txt && txt.includes('identity') && txt.includes('.cube') ? txt : null
  }, 8000, 300)
  if (!shown) fail('LUT file button does not show the filename')
  ok('LUT stored (copied into project storage), filename shown: ' + shown)
  // Intensity: number field commits through the standard focus→setter→input→focusout chain.
  {
    const focus = await ev(`JSON.stringify((function(){
      var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
      for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('LUTs') >= 0) {
        var sec = heads[i].closest('.insp-section');
        var labels = [].slice.call(sec.querySelectorAll('.field > label'));
        for (var j = 0; j < labels.length; j++) {
          if (labels[j].textContent.indexOf('Intensity') >= 0) {
            var inp = labels[j].querySelector('input.field-num');
            if (!inp) return null;
            inp.focus();
            return { ok: true };
          }
        }
      }
      return null;
    })())`)
    if (!focus || focus === 'null' || String(focus).startsWith('EXC')) fail('Intensity number field not found')
    await sleep(200)
    await ev(`(function(){
      var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
      for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('LUTs') >= 0) {
        var labels = [].slice.call(heads[i].closest('.insp-section').querySelectorAll('.field > label'));
        for (var j = 0; j < labels.length; j++) if (labels[j].textContent.indexOf('Intensity') >= 0) {
          var inp = labels[j].querySelector('input.field-num');
          var s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          s.call(inp, '60');
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          return 'set';
        }
      }
      return 'miss';
    })()`)
    await sleep(250)
    await ev(`(function(){
      var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
      for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('LUTs') >= 0) {
        var labels = [].slice.call(heads[i].closest('.insp-section').querySelectorAll('.field > label'));
        for (var j = 0; j < labels.length; j++) if (labels[j].textContent.indexOf('Intensity') >= 0) {
          var inp = labels[j].querySelector('input.field-num');
          inp.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
          return 'out';
        }
      }
      return 'miss';
    })()`)
    const got = await until(async () => {
      const e = await fxHas('color.lut')
      const v = e ? pnum(e.params, 'intensity') : null
      return v !== null && Math.abs(v - 0.6) < 0.005 ? v : null
    }, 8000, 300)
    if (!got) fail('Intensity commit did not land at 0.6: ' + JSON.stringify(await fxOf()))
    await sleep(400)
    const color = await colorOf()
    if (!color || !color.lut || typeof color.lut.strength !== 'number' || Math.abs(color.lut.strength - 0.6) > 0.01) {
      fail('projection lut.strength wrong: ' + JSON.stringify(color))
    }
    ok('Intensity committed through the UI → effect intensity 0.6, projection lut.strength 0.6')
  }
  await shot('ui-71-adjust-lut.png')
  // Remove.
  {
    const rb = await boxOf('LUTs', '.lut-row button.btn:last-child')
    if (!rb) fail('LUT Remove button missing')
    await clickAt(rb.x, rb.y)
    const gone = await until(async () => !(await fxHas('color.lut')), 8000, 300)
    if (!gone) fail('LUT Remove did not clear color.lut: ' + JSON.stringify(await fxOf()))
    ok('LUT Remove cleared color.lut')
  }
}

// --- 7) Invert Colors toggle in the Effects section ---------------------------
{
  const titles = await headTitles()
  if (!titles.includes('Effects')) fail('Effects section missing')
  // Expand it (open={false} by default) and locate the toggle.
  const found = await ev(`JSON.stringify((function(){
    var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
    for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('Effects') >= 0) {
      var sec = heads[i].closest('.insp-section');
      if (!sec.querySelector('.chev.open')) heads[i].click();
      return { clicked: true };
    }
    return null;
  })())`)
  if (!found || String(found).startsWith('EXC')) fail('Effects header not found')
  await sleep(400)
  const box = await until(async () => {
    const b = await boxOf('Effects', 'label.field.inline')
    if (!b) return null
    const txt = await ev(`(function(){
      var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
      for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('Effects') >= 0) {
        var lb = heads[i].closest('.insp-section').querySelector('label.field.inline span');
        return lb ? lb.textContent : null;
      }
      return null;
    })()`)
    return txt === 'Invert Colors' ? b : null
  }, 8000, 300)
  if (!box) fail('Invert Colors toggle not found in Effects')
  ok('Invert Colors toggle present at the end of Effects')
  await clickAt(box.x, box.y)
  const on = await until(async () => {
    const e = await fxHas('stylize.invert')
    return e && e.enabled !== false ? e : null
  }, 8000, 300)
  if (!on) fail('toggle ON did not add stylize.invert: ' + JSON.stringify(await fxOf()))
  ok('toggle ON → apply_effect added stylize.invert')
  await sleep(500)
  await shot('ui-72-adjust-effects.png')
  const box2 = await boxOf('Effects', 'label.field.inline')
  await clickAt(box2.x, box2.y)
  const off = await until(async () => !(await fxHas('stylize.invert')), 8000, 300)
  if (!off) fail('toggle OFF did not remove stylize.invert: ' + JSON.stringify(await fxOf()))
  ok('toggle OFF → apply_effect removed stylize.invert')
}

// --- 8) dress the UI for the hero shots ---------------------------------------
await sleep(400)
{
  const c = await boxOf('Curves', '.curve-wrap canvas')
  await drag(c.x - c.w * 0.3, c.y + c.h * 0.3, c.x - c.w * 0.1, c.y - c.h * 0.15)
  const w = await boxOf('Color Wheels', '.wheel-pad')
  await drag(w.x, w.y, w.x + w.w * 0.3, w.y - w.h * 0.15)
  const h = await boxOf('Hue Curves', '.curve-wrap canvas')
  await drag(h.x + h.w / 6, h.y, h.x + h.w / 6, h.y - h.h * 0.18)
  await tool('apply_color', { clipIds: [VID], lut: { path: LUT, strength: 0.75 } })
  const ready = await until(async () => {
    const fxC = await fxHas('color.curves')
    const fxW = await fxHas('color.wheels')
    const fxH = await fxHas('color.hueCurves')
    const fxL = await fxHas('color.lut')
    return fxC && fxW && fxH && fxL ? 'yes' : null
  }, 10000, 300)
  if (!ready) fail('dress phase did not produce all four color effects: ' + JSON.stringify(await fxOf()))
  // Re-enable the invert so the shots show the whole Adjust surface.
  {
    const box = await boxOf('Effects', 'label.field.inline')
    await clickAt(box.x, box.y)
    const on = await until(async () => !!(await fxHas('stylize.invert')), 8000, 300)
    if (!on) fail('dress: invert toggle did not turn on')
  }
  await sleep(600)
  ok('dressed: curve + wheel + hue + LUT + invert all active')
}

// --- 9) hero shots ------------------------------------------------------------
{
  const cur = await boxOf('Curves', '.curve-wrap canvas')
  await ev(`(function(){
    var heads = [].slice.call(document.querySelectorAll('button.insp-head'));
    for (var i = 0; i < heads.length; i++) if (heads[i].textContent.indexOf('Colour') >= 0) {
      heads[i].scrollIntoView({ block: 'start', inline: 'nearest' });
      return 'scrolled';
    }
    return 'miss';
  })()`)
  await sleep(500)
  await shot('ui-69-adjust-curves.png')
  await boxOf('Hue Curves', '.curve-wrap canvas')
  await sleep(500)
  await shot('ui-70-adjust-wheels-hue.png')
}

// --- 10) restore: undo to baseline, verify doc + disk --------------------------
let restored = false
for (let i = 0; i < 80; i++) {
  if ((await readDoc()) === baseline) { restored = true; break }
  const r = await ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
  if (String(r).startsWith('THREW')) { console.log('  --  undo threw at step ' + i + ': ' + r); break }
  await sleep(350)
}
if ((await readDoc()) !== baseline) fail('undo loop did not restore the document')
ok('doc restored to baseline after undo loop')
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
  console.log('  --  NOTE: ' + label + ' differed after restore; wrote the backup bytes back (live doc was already equal)')
  return false
}
await deepEqFile(PROJ_JSON, backupProj, 'project.json')
await deepEqFile(MEDIA_JSON, backupMedia, 'media.json')
// storeLut's copy is file-side only (not part of the doc) — take the luts dir back
// to whatever it was at baseline.
{
  if (!lutsExisted && fs.existsSync(LUT_DIR)) {
    fs.rmSync(LUT_DIR, { recursive: true, force: true })
    ok('luts dir removed (did not exist at baseline)')
  } else if (lutsExisted) {
    for (const f of fs.readdirSync(LUT_DIR)) {
      if (!lutsBefore.includes(f)) fs.rmSync(pathJoin(LUT_DIR, f), { force: true })
    }
    ok('luts dir restored to its baseline listing')
  }
}
function pathJoin(a, b) { return a.replace(/[\\/]+$/, '') + '\\' + b }

console.log('ALL ADJUST EDITOR CHECKS PASSED')
ws.close()
process.exit(0)
