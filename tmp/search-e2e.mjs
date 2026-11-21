// Flat search end-to-end: the sectioned results view — Spoken / Timelines / Files with
// `momentHeader` rows (chevron only on the collapsible Spoken), the hit row (frame thumb,
// transcript excerpt, `name · timecode`, accent border), "No matches for …" instead of the
// empty plate, the folder-scoped context count, selection that survives the query, the
// segment drag payload, the timeline's segment-aware drop (30-frame clip from source
// [0,1]) — then a full undo restore of doc and disk.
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

// Screenshot harness (occluded windows pause paints — same workaround as the other probes).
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
const FIXTURE = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/search-fixture.srt'

const readDoc = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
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
const smokeId = baseDoc.timelines[0].tracks.flatMap((tr) => tr.clips).find((c) => c.mediaType === 'video')?.mediaRef
if (!smokeId) fail('fixture video clip mediaRef not found')
const backupProj = fs.readFileSync(PROJ_JSON)
const backupMedia = fs.readFileSync(MEDIA_JSON)
console.log('baseline: doc', baseline.length, 'bytes, video mediaRef', JSON.stringify(smokeId))

const setSearch = (v) =>
  ev(`(function(){
    var el = document.querySelector('.panel-search');
    if (!el) return 'no-search';
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(v)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`)
const headers = () =>
  ev(`JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.ms-header')).map(function(h){
    return {
      title: (h.querySelector('.ms-title') || {}).textContent || '',
      count: (h.querySelector('.ms-count') || {}).textContent || '',
      chev: !!h.querySelector('.ms-chev'),
      collapsible: h.classList.contains('collapsible'),
      expanded: h.getAttribute('aria-expanded')
    };
  }))`)
const rows = () =>
  ev(`JSON.stringify(Array.prototype.slice.call(document.querySelectorAll('.ms-row')).map(function(r){
    return {
      text: (r.querySelector('.ms-line') || {}).textContent || '',
      meta: (r.querySelector('.ms-meta') || {}).textContent || '',
      selected: r.getAttribute('data-selected'),
      thumb: !!r.querySelector('video, .ms-thumb')
    };
  }))`)
const mcCount = () => ev(`(document.querySelector('.mc-count') || {}).textContent || ''`)
const footCount = () => ev(`(document.querySelector('.panel-foot span') || {}).textContent || ''`)

// --- 1) import the subtitle fixture (the spoken index's only honest source) ----
let subId = null
{
  const res = await ev(`window.palmier.invokeTool('import_media', { source: { path: ${JSON.stringify(FIXTURE)} } }).then(function(r){ return JSON.stringify(r) })`)
  console.log('import_media:', res && String(res).slice(0, 160))
  if (res && String(res).startsWith('EXC')) fail('import_media threw: ' + res)
  const found = await until(async () => {
    const r = await ev(`JSON.stringify((window.__palmierStore.getState().snapshot.manifest.entries || []).map(function(e){ return { id: e.id, name: e.name, type: e.type } }))`)
    if (!r || String(r).startsWith('EXC')) return null
    const hit = JSON.parse(r).find((e) => e.type === 'subtitle')
    if (hit) subId = hit.id
    return hit ? 'yes' : null
  }, 10000, 300)
  if (!found || !subId) fail('subtitle fixture never appeared in the manifest')
  ok('subtitle fixture imported (' + subId + ')')
}

// --- 2) the Spoken section: header, row, folder-scoped count -------------------
{
  await setSearch('palmier')
  const hs = await until(async () => {
    const r = await headers()
    return r && !String(r).startsWith('EXC') && JSON.parse(r).map((h) => h.title).join(',') === 'Spoken' ? r : null
  }, 8000, 250)
  if (!hs) fail('Spoken header never appeared for "palmier"')
  const list1 = JSON.parse(hs)
  console.log('  headers:', JSON.stringify(list1))
  if (list1.length !== 1 || list1[0].title !== 'Spoken') fail('only the Spoken section should show: ' + hs)
  if (list1[0].count !== '1') fail('Spoken count should read 1: ' + JSON.stringify(list1[0]))
  if (!list1[0].chev || list1[0].collapsible !== true || list1[0].expanded !== 'true')
    fail('Spoken header should be collapsible with a chevron, expanded: ' + JSON.stringify(list1[0]))
  const rr = JSON.parse(await rows())
  console.log('  row:', JSON.stringify(rr))
  if (rr.length !== 1) fail('one spoken row expected: ' + rr.length)
  if (rr[0].text.toLowerCase().indexOf('palmier') < 0) fail('row excerpt should carry the hit: ' + rr[0].text)
  if (rr[0].meta.indexOf('search-fixture') < 0 || rr[0].meta.indexOf('0:00') < 0)
    fail('row meta should read "name · timecode": ' + rr[0].meta)
  if (!rr[0].thumb) fail('row should render a thumbnail plate')
  const mc = await mcCount()
  if (!/\b0 items\b/.test(mc)) fail('context count stays folder-scoped name matches (0): ' + mc)
  const none = await ev(`!!document.querySelector('.ms-none')`)
  if (none === true) fail('a hit must not show the "No matches" note')
  ok('Spoken section renders the hit row (excerpt, name · timecode) with a folder-scoped count of 0')
}

// --- 3) collapse and expand the Spoken section ---------------------------------
{
  await ev(`(function(){ var b = document.querySelector('.ms-header.collapsible'); if (b) b.click(); return 'ok' })()`)
  const collapsed = await until(async () => {
    const r = await ev(`JSON.stringify({ rows: document.querySelectorAll('.ms-row').length, expanded: (document.querySelector('.ms-header.collapsible') || {}).getAttribute ? document.querySelector('.ms-header.collapsible').getAttribute('aria-expanded') : null, heads: document.querySelectorAll('.ms-header').length })`)
    if (!r || String(r).startsWith('EXC')) return null
    const s = JSON.parse(r)
    return s.rows === 0 && s.expanded === 'false' && s.heads === 1 ? 'yes' : null
  }, 5000, 250)
  if (!collapsed) fail('collapse should hide the rows and keep the header')
  await ev(`(function(){ var b = document.querySelector('.ms-header.collapsible'); if (b) b.click(); return 'ok' })()`)
  const reopened = await until(async () => {
    const r = await ev(`document.querySelectorAll('.ms-row').length`)
    return r === 1 ? 'yes' : null
  }, 5000, 250)
  if (!reopened) fail('expand did not bring the rows back')
  ok('the Spoken section collapses (rows hidden, header stays) and expands again')
}

// --- 4) Files section: name match, selection, folder-scoped count --------------
{
  await setSearch('smoke')
  // The original only clears hits on an *empty* query — a stale section survives the
  // 250 ms debounce, so poll for the stable list, not for one member of it.
  const hs = await until(async () => {
    const r = await headers()
    return r && !String(r).startsWith('EXC') && JSON.parse(r).map((h) => h.title).join(',') === 'Files' ? r : null
  }, 8000, 250)
  if (!hs) fail('Files header never appeared for "smoke"')
  const list1 = JSON.parse(hs)
  console.log('  headers:', JSON.stringify(list1))
  if (list1.length !== 1 || list1[0].title !== 'Files') fail('only Files should show for "smoke": ' + hs)
  if (list1[0].count !== '1' || list1[0].chev || list1[0].collapsible)
    fail('Files header should be a plain count of 1: ' + JSON.stringify(list1[0]))
  const tile = await until(async () => {
    const r = await ev(`document.querySelectorAll('.media-grid [data-asset]').length`)
    return r === 1 ? 'one' : null
  }, 5000, 250)
  if (tile !== 'one') fail('the matched file card should sit under Files')
  const mc = await mcCount()
  if (!/\b1 item\b/.test(mc)) fail('context count should read 1 item: ' + mc)
  const box = await ev(`JSON.stringify((function(){
    var el = document.querySelector('.media-grid [data-asset]');
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { x: r.left + Math.min(12, r.width / 4), y: r.bottom - 10 };
  })())`)
  if (!box || box === 'null') fail('file card box not found')
  const p = JSON.parse(box)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 })
  const sel = await until(async () => {
    const r = await ev(`(function(){ var el = document.querySelector('.media-grid [data-asset]'); return el && el.getAttribute('data-selected') ? 'yes' : null })()`)
    return r
  }, 5000, 250)
  if (!sel) fail('clicking a file card in the search results should select it')
  ok('Files section: plain header, one card, folder-scoped "1 item", click selects')
}

// --- 5) Timelines section ------------------------------------------------------
{
  await setSearch('timeline')
  const hs = await until(async () => {
    const r = await headers()
    return r && !String(r).startsWith('EXC') && JSON.parse(r).map((h) => h.title).join(',') === 'Timelines' ? r : null
  }, 8000, 250)
  if (!hs) fail('Timelines header never appeared for "timeline"')
  const list1 = JSON.parse(hs)
  console.log('  headers:', JSON.stringify(list1))
  if (list1.length !== 1 || list1[0].title !== 'Timelines' || list1[0].count !== '1' || list1[0].chev)
    fail('Timelines should be a plain count of 1: ' + hs)
  const tile = await until(async () => {
    const r = await ev(`!!document.querySelector('.media-grid [data-timeline]')`)
    return r === true ? 'yes' : null
  }, 5000, 250)
  if (!tile) fail('the timeline tile should sit under Timelines')
  const mc = await mcCount()
  if (!/\b1 item\b/.test(mc)) fail('context count should read 1 item: ' + mc)
  ok('Timelines section renders the timeline tile with a plain count')
}

// --- 6) a miss says so, and the empty plate stays out --------------------------
{
  await setSearch('zzzz-nothing')
  const none = await until(async () => {
    const r = await ev(`(function(){ var el = document.querySelector('.ms-none'); return el ? el.textContent : null })()`)
    return r && !String(r).startsWith('EXC') && String(r).indexOf('zzzz-nothing') >= 0 ? r : null
  }, 5000, 250)
  if (!none) fail('a missed search should show "No matches for …": ' + none)
  const plate = await ev(`!!document.querySelector('.panel-empty')`)
  if (plate === true) fail('the empty-library plate must not show while the library has files')
  ok('a miss shows "No matches for “…”" and never the empty-library plate')
}

// --- 7) a spoken row drags its segment ----------------------------------------
{
  await setSearch('palmier')
  const ready = await until(async () => {
    const r = await ev(`document.querySelectorAll('.ms-row').length`)
    return r === 1 ? 'yes' : null
  }, 8000, 250)
  if (!ready) fail('spoken row never returned for "palmier"')
  const drag = await ev(`(function(){
    var row = document.querySelector('.ms-row');
    if (!row) return 'no-row';
    var dt = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return JSON.stringify({ media: dt.getData('application/x-palmier-media'), segment: dt.getData('application/x-palmier-media-segment') });
  })()`)
  if (!drag || String(drag).startsWith('EXC')) fail('dragstart dispatch failed: ' + drag)
  const d = JSON.parse(drag)
  console.log('  drag payload:', JSON.stringify(d))
  if (d.media !== subId) fail('row should drag the asset id: ' + JSON.stringify(d))
  let seg = null
  try { seg = JSON.parse(d.segment) } catch { /* reported below */ }
  if (!seg || seg.id !== subId || !Array.isArray(seg.source) || seg.source[0] !== 0 || seg.source[1] !== 2)
    fail('row should drag its matched segment [0, 2]: ' + d.segment)
  ok('the spoken row drags both the plain id and its [0, 2] source segment')
}

// --- 8) the timeline consumes the segment (30-frame clip from [0, 1]) ----------
{
  const dropped = await ev(`(function(){
    var lane = document.querySelector('.tl-lane');
    if (!lane) return 'no-lane';
    var r = lane.getBoundingClientRect();
    var dt = new DataTransfer();
    dt.setData('application/x-palmier-media', ${JSON.stringify(smokeId)});
    dt.setData('application/x-palmier-media-segment', JSON.stringify({ id: ${JSON.stringify(smokeId)}, source: [0, 1] }));
    lane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: r.left + 3, clientY: r.top + 8, dataTransfer: dt }));
    return 'ok';
  })()`)
  if (dropped !== 'ok') fail('synthetic drop failed: ' + dropped)
  const got = await until(async () => {
    const r = await ev(`JSON.stringify((function(){
      var out = [];
      var tl = window.__palmierStore.getState().snapshot.doc.timelines[0];
      for (var i = 0; i < tl.tracks.length; i++) {
        var tr = tl.tracks[i];
        for (var j = 0; j < tr.clips.length; j++) {
          var c = tr.clips[j];
          if (c.mediaRef === ${JSON.stringify(smokeId)}) out.push({ d: c.durationFrames, start: c.startFrame });
        }
      }
      return out;
    })())`)
    if (!r || String(r).startsWith('EXC')) return null
    return JSON.parse(r).some((c) => c.d === 30) ? r : null
  }, 10000, 300)
  if (!got) fail('segment drop should place a 30-frame clip (source [0,1] @ 30fps): ' + got)
  console.log('  video clips:', got)
  ok('the drop placed exactly the segment: a 30-frame clip from source [0, 1]')
}

// --- 9) screenshot: one query showing all three sections -----------------------
{
  await setSearch('e')
  const all = await until(async () => {
    const r = await headers()
    if (!r || String(r).startsWith('EXC')) return null
    const titles = JSON.parse(r).map((h) => h.title)
    return titles.join(',') === 'Spoken,Timelines,Files' ? 'yes' : null
  }, 8000, 250)
  if (!all) fail('query "e" should show Spoken, Timelines and Files in order: ' + (await headers()))
  const foot = await footCount()
  if (!/^3 items?$/.test(foot)) fail('footer should count the three deduped cells: ' + foot)
  await shot('ui-75-search.png')
  ok('all three sections render in order with a footer of 3')
}

// --- 10) restore: undo to baseline, verify disk -------------------------------
{
  await setSearch('')
  for (let i = 0; i < 60; i++) {
    if ((await readDoc()) === baseline) break
    const r = ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
    const rr = await r
    if (String(rr).startsWith('THREW')) { console.log('  --  undo threw: ' + rr); break }
    await sleep(350)
  }
  if ((await readDoc()) !== baseline) {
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
  }
  if ((await readDoc()) !== baseline) fail('restore did not reach the baseline doc')
  ok('doc back to baseline')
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

console.log('ALL SEARCH CHECKS PASSED')
ws.close()
process.exit(0)
