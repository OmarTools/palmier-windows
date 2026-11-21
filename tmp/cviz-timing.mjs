// Timing probe: add the image+audio pair and watch, stage by stage, when the
// clip DOM, .tl-clip-viz, .tl-imgtiles and its palmer:// URL actually appear —
// plus when the dead-air wash paints. Finds the race that failed clipviz-e2e.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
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
const fail = (m) => { console.error('FAIL: ' + m); ws.close(); process.exit(1) }

const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const TILE = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/cviz-tile.png'
const WAV = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/deadair.wav'

const tool = async (name, args) => {
  const expr =
    'window.palmier.invokeTool(' + JSON.stringify(name) + ', ' + JSON.stringify(args) + ')' +
    '.then(function(r){ return JSON.stringify(r) }).catch(function(e){ return "THREW " + String(e) })'
  const r = await ev(expr)
  if (String(r).startsWith('THREW')) fail(name + ' threw: ' + r)
  if (String(r).includes('"isError"')) fail(name + ' error: ' + String(r).slice(0, 500))
  return JSON.parse(r)
}
const boot = await ev(`JSON.stringify((function(){
  var s = window.__palmierStore;
  if (!s) return { store: false };
  var d = s.getState().snapshot && s.getState().snapshot.doc;
  return { store: true, open: !!(d && d.timelines && d.timelines.length) };
})())`)
console.log('boot:', boot)
if (!boot || String(boot).startsWith('EXC') || !JSON.parse(boot).open) fail('project not open')

const beforeClips = await ev(`JSON.stringify((function(){
  var st = window.__palmierStore.getState();
  var d = st.snapshot.doc;
  var tl = d.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || d.timelines[0];
  return tl.tracks.reduce(function(n, tr){ return n + tr.clips.length }, 0);
})())`)

await tool('import_media', { source: { path: TILE } })
await tool('import_media', { source: { path: WAV } })
const assets = JSON.parse((await tool('get_media', {})).text).assets
const png = assets.find((a) => /cviz-tile\.png$/.test(String(a.path || '')))
const wavA = assets.find((a) => /deadair\.wav$/.test(String(a.path || '')))
if (!png || !wavA) fail('imports missing')

const T0 = Date.now()
const el = () => String(Date.now() - T0).padStart(6) + 'ms'
await tool('add_clips', {
  entries: [
    { mediaRef: png.id, startFrame: 0, source: [0, 3.5] },
    { mediaRef: wavA.id, startFrame: 0, source: [0.5, 3.5] }
  ]
})
console.log(el(), 'add_clips returned')

// find the new clip ids from the doc
let ids = null
for (let i = 0; i < 40 && !ids; i++) {
  const found = await ev(`JSON.stringify((function(){
    var st = window.__palmierStore.getState();
    var d = st.snapshot && st.snapshot.doc;
    if (!d) return null;
    var tl = d.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || d.timelines[0];
    var out = {};
    tl.tracks.forEach(function(tr){ tr.clips.forEach(function(c){
      if (c.mediaRef === ${JSON.stringify(png.id)}) out.img = c.id;
      if (c.mediaRef === ${JSON.stringify(wavA.id)}) out.wav = c.id;
    }) });
    return out.img && out.wav ? out : null;
  })())`)
  if (found && found !== 'null' && !String(found).startsWith('EXC')) ids = JSON.parse(found)
  else await sleep(250)
}
if (!ids) fail('new clips never appeared in the doc')
console.log(el(), 'clips in doc:', JSON.stringify(ids))

const stage = async () => {
  const s = await ev(`JSON.stringify((function(){
    var imgSel = '.tl-clip[data-clip="${ids.img}"]';
    var clip = document.querySelector(imgSel);
    if (!clip) return { clip: false };
    var viz = clip.querySelector('.tl-clip-viz');
    var tiles = clip.querySelector('.tl-imgtiles');
    var wclip = document.querySelector('.tl-clip[data-clip="${ids.wav}"]');
    return {
      clip: true,
      viz: !!viz,
      vizH: viz ? Math.round(viz.getBoundingClientRect().height) : -1,
      tiles: !!tiles,
      bg: tiles ? (tiles.getAttribute('style') || '').slice(0, 60) : null,
      wavClip: !!wclip,
      wave: wclip ? !!wclip.querySelector('.tl-wave') : false
    };
  })())`)
  if (!s || String(s).startsWith('EXC')) return { err: String(s).slice(0, 120) }
  return JSON.parse(s)
}

const marks = { clip: 0, viz: 0, tiles: 0, bg: 0, wave: 0, wash: 0 }
let washScan = null
for (let i = 0; i < 120; i++) {
  const st = await stage()
  const now = Date.now() - T0
  if (st.clip && !marks.clip) { marks.clip = now; console.log(el(), 'stage: .tl-clip present', JSON.stringify(st)) }
  if (st.viz && !marks.viz) { marks.viz = now; console.log(el(), 'stage: .tl-clip-viz present') }
  if (st.tiles && !marks.tiles) { marks.tiles = now; console.log(el(), 'stage: .tl-imgtiles present') }
  if (st.bg && st.bg.includes('palmer://') && !marks.bg) { marks.bg = now; console.log(el(), 'stage: palmer:// URL inline') }
  if (st.wave && !marks.wave) { marks.wave = now; console.log(el(), 'stage: .tl-wave present') }
  if (!marks.wash) {
    const w = await ev(`JSON.stringify((function(){
      var c = document.querySelector('.tl-clip[data-clip="${ids.wav}"] .tl-wave');
      if (!c || !c.width || !c.height) return null;
      var d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      var W = c.width, H = c.height, bars = 0, washMid = 0;
      for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
        var i = (y * W + x) * 4;
        if (d[i + 3] > 120) bars++;
        if (d[i + 3] > 60 && d[i] > 200 && d[i + 1] < 160 && d[i + 2] < 170 && x >= 0.3 * W && x < 0.55 * W) washMid++;
      }
      return { bars: bars, washMid: washMid };
    })())`)
    if (w && w !== 'null' && !String(w).startsWith('EXC')) {
      washScan = JSON.parse(w)
      if (washScan.bars > 50 && washScan.washMid >= 20) { marks.wash = now; console.log(el(), 'stage: waveform+wash painted', JSON.stringify(washScan)) }
    }
  }
  if (marks.clip && marks.viz && marks.tiles && marks.bg && marks.wave && marks.wash) break
  await sleep(300)
}
console.log('marks (ms):', JSON.stringify(marks))
console.log('clip count before:', beforeClips)

// timing of the mediaUrl IPC itself
const t1 = Date.now()
const u = await ev(`window.palmier.mediaUrl(${JSON.stringify(png.id)}).then(x=>String(x).slice(0, 60))`)
console.log('mediaUrl direct:', u, 'in', Date.now() - t1, 'ms')

console.log('TIMING PROBE DONE — run tmp/cviz-clean.mjs to remove the fixtures again')
ws.close()
process.exit(0)
