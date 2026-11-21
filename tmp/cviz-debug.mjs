// Debug: why is .tl-imgtiles missing on the image clip?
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

const doc = JSON.parse(await ev(`JSON.stringify((function(){
  var st = window.__palmierStore.getState();
  var d = st.snapshot && st.snapshot.doc;
  if (!d) return null;
  var tl = d.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || d.timelines[0];
  return { fps: tl.fps || 30, tracks: tl.tracks.map(function(tr){ return {
    id: tr.id, name: tr.name, type: tr.type, h: tr.displayHeight,
    clips: tr.clips.map(function(c){ return { id: c.id, mt: c.mediaType, start: c.startFrame, dur: c.durationFrames, mediaRef: c.mediaRef } })
  } }) };
})())`))
console.log('tracks:', JSON.stringify(doc, null, 1).slice(0, 2500))

const img = doc.tracks.flatMap((t) => t.clips).find((c) => c.mt === 'image')
if (!img) { console.log('no image clip in doc'); process.exit(1) }
console.log('image clip:', img.id, img)

const dom = await ev(`JSON.stringify((function(){
  var cid = ${JSON.stringify(img.id)};
  var clip = document.querySelector('.tl-clip[data-clip="' + cid + '"]');
  if (!clip) return { clip: false };
  var viz = clip.querySelector('.tl-clip-viz');
  var tiles = clip.querySelector('.tl-imgtiles');
  var cs = viz ? getComputedStyle(viz) : null;
  var r = clip.getBoundingClientRect();
  var vr = viz ? viz.getBoundingClientRect() : null;
  return {
    clip: true,
    clipBox: { w: Math.round(r.width), h: Math.round(r.height) },
    viz: !!viz,
    vizBox: vr ? { w: Math.round(vr.width), h: Math.round(vr.height) } : null,
    vizStyle: cs ? { top: cs.top, bottom: cs.bottom, position: cs.position, display: cs.display } : null,
    vizHTML: viz ? viz.innerHTML.slice(0, 200) : null,
    tiles: !!tiles,
    tilesStyle: tiles ? (tiles.getAttribute('style') || '').slice(0, 300) : null
  };
})())`)
console.log('dom:', dom)

const mediaUrl = await ev(`window.palmier.mediaUrl ? window.palmier.mediaUrl(${JSON.stringify(img.mediaRef)}).then(r=>JSON.stringify(r)).catch(e=>'ERR '+String(e)) : 'no mediaUrl api'`)
console.log('mediaUrl:', mediaUrl)

const urlViaStore = await ev(`(function(){
  var el = document.querySelector('.tl-clip[data-clip="${img.id}"] .tl-clip-viz');
  return el ? 'viz present' : 'viz absent';
})()`)
console.log('recheck:', urlViaStore)

ws.close()
process.exit(0)
