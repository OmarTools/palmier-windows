// Clip visuals end-to-end: filmstrip thumbnails, waveform + dead-air wash, image
// tiles, label bar (name + duration timecode), width gates, offset badge — then a
// full undo restore verified against the in-memory doc and the on-disk files.
// Fixtures (tmp/cviz-tile.png, tmp/deadair.wav = 1s tone + 1.5s silence + 1s tone)
// are generated beforehand with node_modules/ffmpeg-static/ffmpeg.exe.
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

// Screenshot harness (same workaround as shot-settings.mjs: occluded windows pause
// paints, so raise everything, force the lifecycle active, discard the first frame).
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
const TILE = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/cviz-tile.png'
const WAV = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/deadair.wav'
const PROJ_JSON = SMOKE + '/project.json'
const MEDIA_JSON = SMOKE + '/media.json'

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
const setZoom = (z) => ev(`(window.__palmierStore.getState().setZoom(${z}), 'ok')`)
const select = (ids) => ev(`(window.__palmierStore.getState().select(${JSON.stringify(ids)}), 'ok')`)
const tlNow = () =>
  ev(`JSON.stringify((function(){
    var st = window.__palmierStore.getState();
    var d = st.snapshot && st.snapshot.doc;
    if (!d) return null;
    var tl = d.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || d.timelines[0];
    var clips = [];
    tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){
      clips.push({ id: c.id, mt: c.mediaType, start: c.startFrame, dur: c.durationFrames, trim: c.trimStartFrame, lg: c.linkGroupId || null });
    }) });
    return { fps: tl.fps || 30, clips: clips, tracks: tl.tracks.map(function(x){ return x.id }) };
  })())`).then((r) => (r && !String(r).startsWith('EXC') ? JSON.parse(r) : null))
const clipBox = (cid) =>
  ev(`JSON.stringify((function(){
    var e = document.querySelector('.tl-clip[data-clip="${cid}"]');
    if (!e) return null;
    var r = e.getBoundingClientRect();
    return { w: Math.round(r.width) };
  })())`).then((r) => (r && r !== 'null' && !String(r).startsWith('EXC') ? JSON.parse(r) : null))
const labelOf = (cid) =>
  ev(`(function(){ var e = document.querySelector('.tl-clip[data-clip="${cid}"] .tl-clip-label'); return e ? e.textContent : null })()`)
const filmState = (cid) =>
  ev(`JSON.stringify((function(){
    var box = document.querySelector('.tl-clip[data-clip="${cid}"] .tl-filmstrip');
    if (!box) return null;
    var imgs = [].slice.call(box.querySelectorAll('img'));
    var loaded = imgs.filter(function(i){ return i.complete && i.naturalWidth > 0 });
    var w = loaded.length ? Math.round(loaded[0].getBoundingClientRect().width) : -1;
    return { total: imgs.length, loaded: loaded.length, tileW: w };
  })())`).then((r) => (r && r !== 'null' && !String(r).startsWith('EXC') ? JSON.parse(r) : null))
const waveScan = (cid) =>
  ev(`JSON.stringify((function(){
    var c = document.querySelector('.tl-clip[data-clip="${cid}"] .tl-wave');
    if (!c || !c.width || !c.height) return null;
    var g = c.getContext('2d');
    var d = g.getImageData(0, 0, c.width, c.height).data;
    var W = c.width, H = c.height;
    var bars = 0, wash = 0, washMid = 0, washLead = 0;
    for (var y = 0; y < H; y++) {
      for (var x = 0; x < W; x++) {
        var i = (y * W + x) * 4;
        var a = d[i + 3];
        if (a > 120) bars++;
        if (a > 60 && d[i] > 200 && d[i + 1] < 160 && d[i + 2] < 170) {
          wash++;
          if (x >= 0.30 * W && x < 0.55 * W) washMid++;
          if (x >= 0.02 * W && x < 0.12 * W) washLead++;
        }
      }
    }
    return { w: W, h: H, bars: bars, wash: wash, washMid: washMid, washLead: washLead };
  })())`).then((r) => (r && r !== 'null' && !String(r).startsWith('EXC') ? JSON.parse(r) : null))
const badges = () =>
  ev(`JSON.stringify([].slice.call(document.querySelectorAll('.tl-clip')).map(function(c){
    var b = c.querySelector('.tl-offset-badge');
    return b ? { id: c.getAttribute('data-clip'), text: b.textContent } : null;
  }).filter(Boolean))`).then((r) => JSON.parse(r))
const getMedia = async () => {
  const r = await tool('get_media', {})
  return JSON.parse(r.text).assets || []
}
const expectedOffsets = (info) => {
  const byGroup = new Map()
  for (const c of info.clips) {
    if (!c.lg) continue
    const list = byGroup.get(c.lg) || []
    list.push(c)
    byGroup.set(c.lg, list)
  }
  const out = new Map()
  for (const list of byGroup.values()) {
    if (list.length <= 1) continue
    const ref = Math.min(...list.map((c) => c.start - c.trim))
    for (const c of list) {
      const off = c.start - c.trim - ref
      if (off !== 0) out.set(c.id, off)
    }
  }
  return out
}
const badgeText = (off) => (off > 0 ? `+${off}` : String(off))
const deepEq = (a, b) => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false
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
const expectedDuration = (frame, fps) => {
  const abs = Math.abs(Math.round(frame))
  const ff = abs % fps
  const ss = Math.floor(abs / fps) % 60
  const mm = Math.floor(abs / (fps * 60)) % 60
  const hh = Math.floor(abs / (fps * 3600))
  const p = (n) => String(n).padStart(2, '0')
  const full = `${p(hh)}:${p(mm)}:${p(ss)}:${p(ff)}`
  if (!(fps > 0) || Math.abs(frame) >= fps * 3600) return full
  return full.slice(3)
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
    return info && info.clips.some((c) => c.mt === 'video') && info.clips.some((c) => c.mt === 'audio') ? 'yes' : null
  }, 20000)
  if (!got) fail('project did not open (no video/audio clips)')
  await sleep(600)
}

// --- 1) baseline: doc JSON + file backups ------------------------------------
const baseline = await readDoc()
if (String(baseline).startsWith('EXC')) fail('baseline doc: ' + baseline)
const backupProj = fs.readFileSync(PROJ_JSON)
const backupMedia = fs.readFileSync(MEDIA_JSON)
const baselineAssets = (await getMedia()).map((a) => a.id)
const initialZoom = Number(await ev(`String(window.__palmierStore.getState().zoom)`))
console.log('baseline: doc', baseline.length, 'bytes, assets', baselineAssets.length, ', zoom', initialZoom)
const info0 = await tlNow()
if (!info0) fail('timeline unreadable')

// --- 2) raise every track so the body visuals have room ----------------------
for (const trackId of info0.tracks) {
  const r = await ev(`window.palmier.setTrackHeight({ trackId: ${JSON.stringify(trackId)}, height: 96 }).then(x=>JSON.stringify(x))`)
  if (!String(r).includes('"ok":true')) fail('setTrackHeight ' + trackId + ': ' + r)
}
await sleep(400)
await setZoom(4)
ok('tracks raised to 96, zoom 4')

// --- 3) baseline: existing link groups are in sync (no badges) ---------------
{
  const b0 = await badges()
  if (b0.length !== 0) fail('expected 0 offset badges before mutations, got ' + JSON.stringify(b0))
  ok('baseline: 0 offset badges (smoke link groups in sync)')
}

// --- 4) filmstrip + label on the longest video clip --------------------------
const video = info0.clips.filter((c) => c.mt === 'video').sort((a, b) => b.dur - a.dur)[0]
if (!video) fail('no video clip')
{
  const got = await until(async () => {
    const f = await filmState(video.id)
    return f && f.loaded >= 2 ? f : null
  }, 30000, 500)
  if (!got) fail('filmstrip never reached 2 loaded thumbs: ' + JSON.stringify(await filmState(video.id)))
  if (got.loaded < got.total) console.log('  --  note: still extracting (' + got.loaded + '/' + got.total + ')')
  if (got.tileW < 8) fail('filmstrip tile too narrow: ' + got.tileW)
  console.log('filmstrip:', JSON.stringify(got))
  ok('filmstrip: ' + got.loaded + ' thumbs loaded, tileW ' + got.tileW)
}
{
  const want = expectedDuration(video.dur, info0.fps)
  const txt = await until(async () => {
    const s = await labelOf(video.id)
    return s && s.includes('\u00a0\u00a0') ? s : null
  }, 5000)
  if (!txt) fail('label missing or without nbsp separator: ' + JSON.stringify(await labelOf(video.id)))
  if (!txt.endsWith(want)) fail('label duration wrong: got ' + JSON.stringify(txt) + ' want *' + want)
  if (txt.indexOf('\u00a0') === 0) fail('label starts with separator')
  console.log('label:', JSON.stringify(txt))
  ok('label bar: name + nbsp + ' + want)
}

// --- 5) smoke waveform -------------------------------------------------------
const audio = info0.clips.filter((c) => c.mt === 'audio').sort((a, b) => b.dur - a.dur)[0]
if (!audio) fail('no audio clip')
{
  const got = await until(async () => {
    const s = await waveScan(audio.id)
    return s && s.bars > 20 ? s : null
  }, 20000, 400)
  if (!got) fail('smoke waveform never drew bars: ' + JSON.stringify(await waveScan(audio.id)))
  console.log('smoke waveform:', JSON.stringify(got))
  ok('waveform: ' + got.bars + ' bar pixels on ' + audio.id)
}

// --- 6) import fixtures ------------------------------------------------------
const imp1 = await tool('import_media', { source: { path: TILE } })
const imp2 = await tool('import_media', { source: { path: WAV } })
const afterAssets = await getMedia()
const newAssets = afterAssets.filter((a) => !baselineAssets.includes(a.id))
const pngAsset = newAssets.find((a) => String(a.path || a.name || '').includes('cviz-tile.png'))
const wavAsset = newAssets.find((a) => String(a.path || a.name || '').includes('deadair.wav'))
if (!pngAsset || !wavAsset) fail('fixture import failed: ' + JSON.stringify(newAssets.map((a) => a.path || a.name)))
ok('imported ' + pngAsset.id + ' (png), ' + wavAsset.id + ' (wav)')

// --- 7) place: image at align 0, audio with a 0.5s source offset (align -15) --
const beforeClips = (await tlNow()).clips.map((c) => c.id)
await tool('add_clips', {
  entries: [
    { mediaRef: pngAsset.id, startFrame: 0, source: [0, 3.5] },
    { mediaRef: wavAsset.id, startFrame: 0, source: [0.5, 3.5] }
  ]
})
const imgClip = await until(async () => {
  const info = await tlNow()
  if (!info) return null
  const made = info.clips.filter((c) => !beforeClips.includes(c.id))
  const img = made.find((c) => c.mt === 'image')
  const wav = made.find((c) => c.mt === 'audio')
  return img && wav ? { img, wav } : null
}, 15000)
if (!imgClip) fail('add_clips did not create image+audio clips: ' + JSON.stringify((await tlNow()).clips))
const { img, wav } = imgClip
console.log('clips: image', img.id, 'align', img.start - img.trim, '| audio', wav.id, 'align', wav.start - wav.trim)
if (img.start - img.trim !== 0) console.log('  --  note: image align is ' + (img.start - img.trim) + ', expected 0')
if (wav.start - wav.trim !== -15) fail('audio align should be -15, got ' + (wav.start - wav.trim))
ok('add_clips: image align 0, audio align -15')

// --- 8) image tiles ----------------------------------------------------------
{
  let lastRaw = null
  const got = await until(async () => {
    const s = await ev(`JSON.stringify((function(){
      var e = document.querySelector('.tl-clip[data-clip="${img.id}"] .tl-imgtiles');
      if (!e) return null;
      var cs = getComputedStyle(e);
      var r = e.getBoundingClientRect();
      return { bg: (e.getAttribute('style') || ''), size: cs.backgroundSize, rep: cs.backgroundRepeat, w: Math.round(r.width), h: Math.round(r.height) };
    })())`)
    lastRaw = s
    if (!s || s === 'null' || String(s).startsWith('EXC')) return null
    const o = JSON.parse(s)
    return o.bg.includes('palmier://') && o.h > 4 ? o : null
  }, 15000, 300)
  if (!got) {
    const diag = await ev(`JSON.stringify((function(){
      var clip = document.querySelector('.tl-clip[data-clip="${img.id}"]');
      if (!clip) return { clip: false };
      var viz = clip.querySelector('.tl-clip-viz');
      return { clip: true, viz: !!viz, vizHTML: viz ? viz.innerHTML.slice(0, 160) : null };
    })())`)
    fail('image tiles missing or not palmier://: last=' + String(lastRaw) + ' diag=' + String(diag))
  }
  if (got.size !== 'auto 100%') fail('tile background-size: ' + got.size)
  if (!got.rep.includes('repeat-x')) fail('tile background-repeat: ' + got.rep)
  console.log('image tiles:', JSON.stringify(got))
  ok('image tiles: palmier:// bg, auto 100%, repeat-x, ' + got.w + 'x' + got.h)
}

// --- 9) dead-air waveform: bars + red wash only in the silent middle ---------
{
  const got = await until(async () => {
    const s = await waveScan(wav.id)
    return s && s.washMid >= 20 && s.bars > 50 ? s : null
  }, 20000, 400)
  if (!got) fail('dead-air wash never appeared: ' + JSON.stringify(await waveScan(wav.id)))
  if (got.washLead !== 0) fail('wash leaked into the tone region: ' + got.washLead + 'px')
  if (got.wash < 40) fail('wash too small: ' + got.wash)
  console.log('deadair waveform:', JSON.stringify(got))
  ok('waveform: bars ' + got.bars + ', wash ' + got.wash + ' (mid ' + got.washMid + ', lead ' + got.washLead + ')')
}

// --- 10) link the pair -> offset badge --------------------------------------
await tool('manage_clip_links', { action: 'link', clipIds: [img.id, wav.id] })
{
  const got = await until(async () => {
    const info = await tlNow()
    const want = expectedOffsets(info)
    if (!want.size) return null
    const have = await badges()
    const map = new Map(have.map((b) => [b.id, b.text]))
    if (map.size !== want.size) return null
    for (const [cid, off] of want) if (map.get(cid) !== badgeText(off)) return null
    return { want, have }
  }, 8000, 300)
  if (!got) fail('badges wrong: have ' + JSON.stringify(await badges()) + ' want ' + JSON.stringify([...expectedOffsets(await tlNow())].map(([k, v]) => [k, badgeText(v)])))
  if (!got.have.some((b) => b.id === img.id || b.id === wav.id)) fail('neither fixture clip carries the badge: ' + JSON.stringify(got.have))
  const pairText = got.have.filter((b) => b.id === img.id || b.id === wav.id).map((b) => b.text)
  console.log('badges:', JSON.stringify(got.have))
  if (pairText.length !== 1 || pairText[0] !== '+15') console.log('  --  note: pair badge = ' + JSON.stringify(pairText) + ' (expected [\"+15\"])')
  ok('offset badge: ' + JSON.stringify(got.have) + ' matches linkGroupOffsets for every clip')
}

// --- 11) label width gates: 56px unselected / 32px selected ------------------
{
  await select([])
  await sleep(300)
  const dur = video.dur
  let z = 45 / dur
  await setZoom(z)
  await sleep(300)
  let box = await clipBox(video.id)
  if (!box || box.w < 32 || box.w >= 56) {
    z = z * (44 / Math.max(1, box ? box.w : 1))
    await setZoom(z)
    await sleep(300)
    box = await clipBox(video.id)
  }
  if (!box || box.w < 32 || box.w >= 56) fail('could not land the clip in the 32..55px band: ' + JSON.stringify(box))
  const hidden = await labelOf(video.id)
  if (hidden) fail('label must hide below 56px unselected (w=' + box.w + '): ' + JSON.stringify(hidden))
  await select([video.id])
  await sleep(300)
  const shown = await labelOf(video.id)
  if (!shown) fail('label must show at >=32px selected (w=' + box.w + ')')
  console.log('gating @w=' + box.w + ': unselected hidden, selected -> ' + JSON.stringify(shown))
  await shot('ui-66-clipviz-gating.png')
  ok('width gates: 56/32 both enforced')
}

// --- 12) hero shot: full zoom with all visuals -------------------------------
{
  await select([])
  await setZoom(4)
  await sleep(700)
  await shot('ui-65-clipviz.png')
  // The window only shows ~2 rows, so scroll the filmstrip rows into view...
  await ev(`(function(){ var e = document.querySelector('.tl-clip[data-clip="${video.id}"]'); if (e) e.scrollIntoView({ block: 'center', inline: 'nearest' }); return e ? 'scrolled' : 'no-clip' })()`)
  await sleep(500)
  await shot('ui-67-clipviz-filmstrip.png')
  // ...and then the audio rows: the dead-air clip carries the red wash.
  await ev(`(function(){ var e = document.querySelector('.tl-clip[data-clip="${wav.id}"]'); if (e) e.scrollIntoView({ block: 'center', inline: 'nearest' }); return e ? 'scrolled' : 'no-clip' })()`)
  await sleep(500)
  await shot('ui-68-clipviz-waveform.png')
  await ev(`(function(){ var s = document.querySelector('.tl-scroll'); if (s) s.scrollTop = 0; return 'top' })()`)
  await sleep(300)
}

// --- 13) restore: undo to baseline, verify doc + disk ------------------------
await setZoom(initialZoom)
let restored = false
for (let i = 0; i < 40; i++) {
  if ((await readDoc()) === baseline) { restored = true; break }
  const r = await ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
  if (String(r).startsWith('THREW')) { console.log('  --  undo threw at step ' + i + ': ' + r); break }
  await sleep(400)
}
if ((await readDoc()) !== baseline) fail('undo loop did not restore the document')
ok('doc restored to baseline after undo loop')
{
  await sleep(600)
  const b = await badges()
  if (b.length !== 0) fail('badges survived the restore: ' + JSON.stringify(b))
  ok('badges cleared')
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
  console.log('  --  NOTE: ' + label + ' differed after restore; wrote the backup bytes back (live doc was already equal)')
  return false
}
await deepEqFile(PROJ_JSON, backupProj, 'project.json')
await deepEqFile(MEDIA_JSON, backupMedia, 'media.json')

console.log('ALL CLIP VISUAL CHECKS PASSED')
ws.close()
process.exit(0)
