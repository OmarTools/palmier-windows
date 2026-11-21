// Manual cleanup of the Smoke project after clipviz-e2e died mid-run (undo
// history is gone — the project was reopened from the mutated disk state).
// Removes the probe's fixture clips, the auto-created tracks, the fixture
// assets, and puts every track height back to the 44 default.
const fs = await import('node:fs')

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
const ok = (m) => console.log('  ok  ' + m)

const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const tool = async (name, args) => {
  const expr =
    'window.palmier.invokeTool(' + JSON.stringify(name) + ', ' + JSON.stringify(args) + ')' +
    '.then(function(r){ return JSON.stringify(r) }).catch(function(e){ return "THREW " + String(e) })'
  const r = await ev(expr)
  if (String(r).startsWith('THREW')) { console.log(name + ' threw: ' + r); return null }
  const o = JSON.parse(r)
  if (o.isError) { console.log(name + ' error: ' + String(r).slice(0, 400)); return null }
  return o
}
// Shape verified working in cviz-debug.mjs (balanced braces matter).
const readState = () =>
  ev(`JSON.stringify((function(){
    var st = window.__palmierStore.getState();
    var d = st.snapshot && st.snapshot.doc;
    if (!d || !d.timelines || !d.timelines.length) return null;
    var tl = d.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || d.timelines[0];
    return { fps: tl.fps || 30, tracks: tl.tracks.map(function(tr){ return {
      id: tr.id, name: tr.name, type: tr.type, h: tr.displayHeight,
      clips: tr.clips.map(function(c){ return { id: c.id, mt: c.mediaType, start: c.startFrame, mediaRef: c.mediaRef } })
    } }) };
  })())`).then((r) => (r && r !== 'null' && !String(r).startsWith('EXC') ? JSON.parse(r) : null))

const state = await readState()
if (!state) { console.error('FAIL: editor has no document'); process.exit(1) }
console.log('before cleanup:', JSON.stringify(state.tracks.map((t) => ({ name: t.name, h: t.h, clips: t.clips.length }))))

const assets = JSON.parse((await tool('get_media', {})).text).assets || []
const fixtureAssets = assets.filter((a) => /cviz-tile|deadair/.test(String(a.path || a.name || '')))
const fixtureIds = new Set(fixtureAssets.map((a) => a.id))
console.log('fixture assets:', fixtureAssets.map((a) => a.id + ' ' + (a.path || a.name)))

// 1) fixture clips out
const badClips = state.tracks.flatMap((t) => t.clips).filter((c) => fixtureIds.has(c.mediaRef) || /cviz-tile|deadair/.test(String(c.mediaRef)))
if (badClips.length) {
  const r = await tool('remove_clips', { clipIds: badClips.map((c) => c.id) })
  console.log('remove_clips:', JSON.stringify(r).slice(0, 200))
  if (!r) process.exit(1)
  ok('removed fixture clips: ' + badClips.map((c) => c.id).join(', '))
} else {
  ok('no fixture clips left')
}
await sleep(500)

// 2) auto-created tracks out (probe added V5 + A3; originals are V1..V4 / A1 / A2)
const KEEP = new Set(['V1', 'V2', 'V3', 'V4', 'A1', 'A2'])
const mid = await readState()
const droppable = mid.tracks.filter((t) => !KEEP.has(t.name) && t.clips.length === 0 && /^[VA]\d+$/.test(t.name))
if (droppable.length) {
  const r = await tool('manage_tracks', { remove: droppable.map((t) => ({ trackId: t.id })) })
  console.log('manage_tracks remove:', JSON.stringify(r).slice(0, 300))
  if (!r) process.exit(1)
  ok('removed auto tracks: ' + droppable.map((t) => t.name).join(', '))
} else {
  ok('no auto tracks to remove (candidates: ' + JSON.stringify(mid.tracks.map((t) => t.name + ':' + t.clips.length)) + ')')
}
await sleep(500)

// 3) heights back to the fresh-project default
const after = await readState()
for (const t of after.tracks) {
  if (t.h !== 44) {
    const r = await ev(`window.palmier.setTrackHeight({ trackId: ${JSON.stringify(t.id)}, height: 44 }).then(x=>JSON.stringify(x))`)
    if (!String(r).includes('"ok":true')) { console.log('setTrackHeight ' + t.name + ' failed: ' + r); process.exit(1) }
    console.log('height ' + t.name + ': ' + t.h + ' -> 44')
  }
}
await sleep(400)

// 4) fixture assets out of the library
if (fixtureAssets.length) {
  const r = await tool('organize_media', { deletes: fixtureAssets.map((a) => a.id) })
  console.log('organize_media delete:', JSON.stringify(r).slice(0, 300))
  if (!r) process.exit(1)
  ok('deleted fixture assets')
}
await ev(`(window.__palmierStore.getState().setZoom(4), 'ok')`)

// 5) verify memory + disk
await sleep(2000)
const fin = await readState()
console.log('after cleanup:', JSON.stringify(fin.tracks.map((t) => ({ name: t.name, h: t.h, clips: t.clips.map((c) => c.id + ':' + c.mt) }))))
const proj = fs.readFileSync(SMOKE + '/project.json', 'utf8')
const mediaTxt = fs.readFileSync(SMOKE + '/media.json', 'utf8')
const residue = ['c7fn04vvz', 'c3b2i3lqi', 'aw7vjyls5', 'amnhkfal8', 'cviz-tile', 'deadair'].filter((s) => proj.includes(s) || mediaTxt.includes(s))
const tall = (proj.match(/"displayHeight"\s*:\s*96/g) || []).length
const hBad = fin.tracks.filter((t) => t.h !== 44).map((t) => t.name + '=' + t.h)
console.log('disk residue:', JSON.stringify(residue), '| displayHeight:96 count on disk:', tall, '| live heights off:', JSON.stringify(hBad))
if (residue.length || tall || hBad.length) { console.log('CLEANUP INCOMPLETE'); process.exit(1) }
ok('project clean: memory + disk')
console.log('CLEANUP DONE')
ws.close()
process.exit(0)
