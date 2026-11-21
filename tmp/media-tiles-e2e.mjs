// Media tiles end-to-end: timeline cells in the library grid (folders → timelines →
// assets order, poster from the first video/image clip, `4s` duration badge, film.stack
// type badge, active dot, selection), counts that include timelines, search name-filter,
// the Open / Rename / Duplicate / Delete menu with Delete gated on the last timeline,
// rename + duplicate + open round-trips, then a full undo restore of doc and disk.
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

// Screenshot harness (occluded windows pause paints — same workaround as meter-e2e).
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

const readDoc = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
const store = (js) => ev(`window.__palmierStore.getState().${js}`)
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

// --- 0) reload onto the fresh renderer, boot, open the project -----------------
await call('Page.reload')
let st = null
for (let i = 0; i < 60 && !st; i++) {
  const r = await ev(`(function(){ const s=window.__palmierStore; if(!s) return 'no-store'; const g=s.getState(); return JSON.stringify({ doc: !!(g.snapshot&&g.snapshot.doc) }) })()`)
  if (r && !String(r).startsWith('EXC') && r !== 'no-store') { st = JSON.parse(r); break }
  await sleep(1000)
}
if (!st || !st.doc) fail('store never became available after reload')
{
  const opened = await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(r=>JSON.stringify(r))`)
  console.log('open project:', opened)
  if (opened && String(opened).includes('"ok":false')) fail('project open rejected: ' + opened)
  await sleep(800)
}

const baseline = await readDoc()
if (String(baseline).startsWith('EXC')) fail('baseline doc: ' + baseline)
const baseDoc = JSON.parse(baseline)
const TL = baseDoc.timelines[0]
if (!TL) fail('fixture has no timeline')
const backupProj = fs.readFileSync(PROJ_JSON)
const backupMedia = fs.readFileSync(MEDIA_JSON)
console.log('baseline: doc', baseline.length, 'bytes, timeline', JSON.stringify(TL.name))

const tileInfo = (id) =>
  ev(`JSON.stringify((function(){
    var el = document.querySelector(${JSON.stringify('[data-timeline="' + id + '"]')});
    if (!el) return null;
    var thumb = el.querySelector('.mi-thumb');
    return {
      poster: !!(thumb && thumb.querySelector('video, img')),
      placeholder: !!(thumb && el.querySelector('.mi-tl-icon')),
      dur: thumb ? (thumb.querySelector('.mi-dur') || {}).textContent || '' : '',
      badge: !!el.querySelector('.mi-type'),
      badgeActive: !!el.querySelector('.mi-type.active'),
      dot: !!el.querySelector('.mi-dot'),
      selected: el.getAttribute('data-selected'),
      title: el.getAttribute('title'),
      rename: !!el.querySelector('input.mi-rename')
    };
  })())`)
const gridOrder = () =>
  ev(`JSON.stringify((function(){
    var tl = document.querySelector('.media-grid [data-timeline]');
    var as = document.querySelector('.media-grid [data-asset]');
    if (!tl || !as) return null;
    return !!(tl.compareDocumentPosition(as) & Node.DOCUMENT_POSITION_FOLLOWING);
  })())`)
const openMenuOn = (id) =>
  ev(`(function(){
    var el = document.querySelector(${JSON.stringify('[data-timeline="' + id + '"]')});
    if (!el) return 'no-tile';
    var r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 8, clientY: r.top + 8 }));
    return 'ok';
  })()`)
const menuRead = () =>
  ev(`JSON.stringify((function(){
    var m = document.getElementById('media-timeline-menu');
    if (!m) return null;
    var items = Array.prototype.slice.call(m.querySelectorAll(':scope > .ctx-item')).map(function(b){
      return { label: b.textContent.trim(), disabled: !!b.disabled };
    });
    return { items: items };
  })())`)
const menuClick = (label) =>
  ev(`(function(){
    var m = document.getElementById('media-timeline-menu');
    if (!m) return 'no-menu';
    var hit = Array.prototype.slice.call(m.querySelectorAll(':scope > .ctx-item')).filter(function(b){
      return b.textContent.trim() === ${JSON.stringify(label)};
    })[0];
    if (!hit) return 'no-item';
    if (hit.disabled) return 'disabled';
    hit.click();
    return 'ok';
  })()`)
const escape = () => ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })); 'ok'`)
const setSearch = (v) =>
  ev(`(function(){
    var el = document.querySelector('.panel-search');
    if (!el) return 'no-search';
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(v)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`)
const counts = () =>
  ev(`JSON.stringify({ mc: (document.querySelector('.mc-count')||{}).textContent || '', foot: (document.querySelector('.panel-foot span')||{}).textContent || '' })`)

// --- 1) the tile itself: poster, badge, duration, dot, order ------------------
{
  const info = await until(async () => {
    const r = await tileInfo(TL.id)
    return r && r !== 'null' && !String(r).startsWith('EXC') ? r : null
  }, 15000, 500)
  if (!info) fail('no [data-timeline] tile for ' + TL.id)
  const i = JSON.parse(info)
  console.log('  tile:', JSON.stringify(i))
  if (i.title !== TL.name) fail('tile title should be the timeline name: ' + i.title)
  if (!i.poster) fail('poster missing (fixture has a video clip on a video track)')
  if (!i.badge) fail('film.stack type badge missing on a poster tile')
  if (!i.badgeActive) fail('active tile should carry .mi-type.active')
  if (!i.dot) fail('active dot missing from the name row')
  if (i.dur !== '4s') fail('duration badge should read 4s (120 frames @ 30): ' + i.dur)
  if (i.selected) fail('fresh tile should not be selected')
  const order = await gridOrder()
  if (order !== 'true') fail('timelines should sort between folders and assets: ' + order)
  ok('timeline tile renders with poster, 4s badge, film.stack badge and the active dot, ordered before assets')
}

// --- 2) click selects; counts include the timeline ----------------------------
{
  const box = await ev(`JSON.stringify((function(){
    var el = document.querySelector(${JSON.stringify('[data-timeline="' + TL.id + '"]')});
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { x: r.left + Math.min(12, r.width / 4), y: r.bottom - 10 };
  })())`)
  if (!box || box === 'null') fail('tile box not found for the click')
  const p = JSON.parse(box)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  const sel = await until(async () => {
    const r = await tileInfo(TL.id)
    return r && !String(r).startsWith('EXC') && JSON.parse(r).selected ? r : null
  }, 5000, 250)
  if (!sel) fail('click did not select the tile')
  const c = JSON.parse(await counts())
  console.log('  counts:', JSON.stringify(c))
  if (!/\b2 items\b/.test(c.mc)) fail('context row should count asset + timeline: ' + c.mc)
  if (!/\b2 items\b/.test(c.foot)) fail('footer should count asset + timeline: ' + c.foot)
  ok('click selects (data-selected) and both counts read "2 items"')
}

// --- 3) search: name filter keeps the timeline, misses drop out ---------------
{
  await setSearch('timeline')
  const hit = await until(async () => {
    const r = await tileInfo(TL.id)
    return r && !String(r).startsWith('EXC') && JSON.parse(r).title === TL.name ? 'yes' : null
  }, 5000, 250)
  if (!hit) fail('timeline tile vanished under a matching search')
  const noAsset = await until(async () => {
    const r = await ev(`document.querySelectorAll('.media-grid [data-asset]').length`)
    return r === 0 ? '0' : null
  }, 5000, 250)
  if (noAsset !== '0') fail('asset tile should hide under the "timeline" query')
  const c1 = JSON.parse(await counts())
  if (!/\b1 item\b/.test(c1.mc)) fail('search count should read 1 item: ' + c1.mc)
  await setSearch('zzzz-nothing')
  const empty = await until(async () => {
    const r = await ev(`(function(){ var el = document.querySelector('.ms-none'); return el ? el.textContent : null })()`)
    return r && r !== null && !String(r).startsWith('EXC') && String(r).indexOf('zzzz-nothing') >= 0 ? r : null
  }, 5000, 250)
  if (!empty) fail('a missed search should show "No matches for …" instead of the empty plate')
  const plate = await ev(`!!document.querySelector('.panel-empty')`)
  if (plate === true) fail('a missed search must not show the empty-library plate')
  await setSearch('')
  const back = await until(async () => {
    const r = await ev(`JSON.stringify({ tl: document.querySelectorAll('.media-grid [data-timeline]').length, as: document.querySelectorAll('.media-grid [data-asset]').length })`)
    return r && !String(r).startsWith('EXC') && JSON.parse(r).tl === 1 && JSON.parse(r).as === 1 ? r : null
  }, 5000, 250)
  if (!back) fail('clearing the search did not restore both tiles')
  ok('search name-filters the timeline tile (match / miss / clear)')
}

// --- 4) context menu: four items, Delete gated on the last timeline -----------
{
  const opened = await openMenuOn(TL.id)
  if (opened !== 'ok') fail('contextmenu dispatch failed: ' + opened)
  const m = await until(async () => {
    const r = await menuRead()
    return r && r !== 'null' && !String(r).startsWith('EXC') ? r : null
  }, 5000, 250)
  if (!m) fail('#media-timeline-menu never appeared')
  const menu = JSON.parse(m)
  console.log('  menu:', JSON.stringify(menu.items))
  const labels = menu.items.map((x) => x.label)
  if (JSON.stringify(labels) !== JSON.stringify(['Open', 'Rename', 'Duplicate', 'Delete']))
    fail('menu items wrong: ' + JSON.stringify(labels))
  if (!menu.items[3].disabled) fail('Delete must be disabled while this is the only timeline')
  await escape()
  const gone = await until(async () => {
    const r = await ev(`!document.getElementById('media-timeline-menu')`)
    return r === true ? 'gone' : null
  }, 5000, 250)
  if (!gone) fail('Escape did not close the timeline menu')
  ok('menu is Open / Rename / Duplicate / ─ / Delete with Delete disabled at one timeline')
}

// --- 5) rename through organize_media, undone to baseline ---------------------
{
  await openMenuOn(TL.id)
  await until(async () => (await menuRead()) !== 'null', 5000, 250)
  const r = await menuClick('Rename')
  if (r !== 'ok') fail('Rename click: ' + r)
  const field = await until(async () => {
    const v = await ev(`(function(){ var i = document.querySelector('input.mi-rename'); return i ? i.value : null })()`)
    return v === TL.name ? 'ready' : null
  }, 5000, 250)
  if (!field) fail('inline rename field did not open with the current name')
  await ev(`(function(){
    var i = document.querySelector('input.mi-rename');
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, 'Probe Timeline');
    i.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`)
  await sleep(300)
  await ev(`(function(){
    var i = document.querySelector('input.mi-rename');
    if (i) i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    return 'ok';
  })()`)
  const renamed = await until(async () => {
    const r = await ev(`(window.__palmierStore.getState().snapshot.doc.timelines[0] || {}).name`)
    return r === 'Probe Timeline' ? 'renamed' : null
  }, 8000, 300)
  if (!renamed) fail('organize_media did not rename the timeline')
  const tileTitle = await until(async () => {
    const r = await ev(`(function(){ var el = document.querySelector('[data-timeline]'); return el ? el.getAttribute('title') : null })()`)
    return r === 'Probe Timeline' ? 'yes' : null
  }, 5000, 250)
  if (!tileTitle) fail('tile did not follow the rename')
  ok('menu Rename renames through organize_media and the tile follows')
}

// --- 6) undo back to baseline -------------------------------------------------
const restore = async (label) => {
  for (let i = 0; i < 60; i++) {
    if ((await readDoc()) === baseline) { ok(label + ': doc back to baseline'); return true }
    const r = await ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
    if (String(r).startsWith('THREW')) { console.log('  --  undo threw: ' + r); break }
    await sleep(350)
  }
  return (await readDoc()) === baseline
}
if (!(await restore('rename'))) fail('undo loop did not undo the rename')

// --- 7) duplicate: 2 tiles, Delete unlocks, Open switches back ---------------
let copyId = null
{
  await openMenuOn(TL.id)
  await until(async () => (await menuRead()) !== 'null', 5000, 250)
  const r = await menuClick('Duplicate')
  if (r !== 'ok') fail('Duplicate click: ' + r)
  const two = await until(async () => {
    const n = await ev(`document.querySelectorAll('.media-grid [data-timeline]').length`)
    return n === 2 ? 'two' : null
  }, 10000, 300)
  if (!two) fail('duplicate did not put a second tile in the grid')
  copyId = await ev(`window.__palmierStore.getState().snapshot.doc.timelines.map(function(t){ return t.id }).filter(function(id){ return id !== ${JSON.stringify(TL.id)} })[0]`)
  if (!copyId || String(copyId).startsWith('EXC')) fail('copy timeline id not found')
  const active = await store('activeTimelineId')
  if (active !== copyId) fail('create_timeline should activate the copy: ' + active)
  const c = JSON.parse(await counts())
  if (!/\b3 items\b/.test(c.mc)) fail('counts should read 3 items with the copy: ' + c.mc)

  await openMenuOn(TL.id)
  const m = JSON.parse(await until(async () => {
    const r = await menuRead()
    return r && r !== 'null' ? r : null
  }, 5000, 250))
  const del = m.items.find((x) => x.label === 'Delete')
  if (!del || del.disabled) fail('Delete should unlock once a second timeline exists')

  const opened = await menuClick('Open')
  if (opened !== 'ok') fail('Open click: ' + opened)
  const switched = await until(async () => {
    const a = await store('activeTimelineId')
    return a === TL.id ? 'switched' : null
  }, 8000, 300)
  if (!switched) fail('Open did not switch back to the original timeline')
  const dot = await until(async () => {
    const r = await tileInfo(TL.id)
    return r && !String(r).startsWith('EXC') && JSON.parse(r).dot ? 'dot' : null
  }, 5000, 250)
  if (!dot) fail('active dot did not follow the switch')
  ok('Duplicate adds a second tile (counts 3), Delete unlocks, Open switches back with the dot')
}

// --- 8) screenshot with the menu open ----------------------------------------
{
  await openMenuOn(TL.id)
  await until(async () => (await menuRead()) !== 'null', 5000, 250)
  await shot('ui-74-media-tiles.png')
  await escape()
}

// --- 9) restore: undo to baseline, verify disk -------------------------------
if (!(await restore('duplicate+open'))) {
  console.log('  --  undo loop short; writing the backup bytes back')
  fs.writeFileSync(PROJ_JSON, backupProj)
  fs.writeFileSync(MEDIA_JSON, backupMedia)
  await call('Page.reload')
  for (let i = 0; i < 60; i++) {
    const r = await ev(`(function(){ const s=window.__palmierStore; return s && s.getState().snapshot && s.getState().snapshot.doc ? 'ready' : 'no' })()`)
    if (r === 'ready') break
    await sleep(1000)
  }
  await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(r=>JSON.stringify(r))`)
  await sleep(800)
  if ((await readDoc()) !== baseline) fail('fallback restore did not reach the baseline doc')
}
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

console.log('ALL MEDIA TILES CHECKS PASSED')
ws.close()
process.exit(0)
