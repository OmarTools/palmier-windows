// Undo everything the failed clipviz-e2e run left in the Smoke project and put
// the on-disk files back in order (the probe died before its own restore).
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
const readDoc = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
const tool = async (name, args) => {
  const expr =
    'window.palmier.invokeTool(' + JSON.stringify(name) + ', ' + JSON.stringify(args) + ')' +
    '.then(function(r){ return JSON.stringify(r) }).catch(function(e){ return "THREW " + String(e) })'
  const r = await ev(expr)
  if (String(r).startsWith('THREW')) { console.log(name + ' threw: ' + r); return null }
  return JSON.parse(r)
}

// The project is already open with its history intact — reopening would reset it.
const boot = await ev(`JSON.stringify((function(){
  var s = window.__palmierStore;
  if (!s) return { store: false };
  var g = s.getState();
  var d = g.snapshot && g.snapshot.doc;
  return { store: true, doc: !!(d && d.name), name: d && d.name };
})())`)
console.log('boot:', boot)
if (!boot || String(boot).startsWith('EXC') || !JSON.parse(boot).doc) {
  console.log('project not open — opening fresh (history will be empty)')
  const open = await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(r=>JSON.stringify(r))`)
  console.log('open:', open)
}
await sleep(1200)

let steps = 0
for (; steps < 40; steps++) {
  const before = await readDoc()
  const r = await ev(`window.palmier.undo().then(x=>JSON.stringify(x)).catch(e=>'THREW '+String(e))`)
  if (String(r).startsWith('THREW')) { console.log('undo threw:', r); break }
  await sleep(450)
  const after = await readDoc()
  if (after === before) { console.log('undo made no further change (history empty) after', steps, 'steps'); break }
}
await ev(`(window.__palmierStore.getState().setZoom(4), 'ok')`)
await sleep(400)

const info = JSON.parse(await ev(`JSON.stringify((function(){
  var st = window.__palmierStore.getState();
  var d = st.snapshot && st.snapshot.doc;
  var tl = d.timelines.filter(function(x){ return x.id === st.activeTimelineId })[0] || d.timelines[0];
  return { tracks: tl.tracks.map(function(tr){ return { name: tr.name, h: tr.displayHeight, clips: tr.clips.map(function(c){ return c.id + ':' + c.mediaType + ':' + c.mediaRef }) }) };
})())`))
console.log('tracks after undo:', JSON.stringify(info, null, 1))

const media = await tool('get_media', {})
const assets = JSON.parse(media.text).assets || []
const orphans = assets.filter((a) => /cviz-tile|deadair/.test(String(a.path || a.name || '')))
console.log('assets now:', assets.map((a) => a.path || a.name))
if (orphans.length) {
  const del = await tool('organize_media', { deletes: orphans.map((a) => a.id) })
  console.log('orphan delete:', JSON.stringify(del).slice(0, 300))
} else {
  ok('no orphan assets in the library')
}

await sleep(160)
await sleep(1800)
const proj = fs.readFileSync(SMOKE + '/project.json', 'utf8')
const mediaTxt = fs.readFileSync(SMOKE + '/media.json', 'utf8')
const dirty = ['c7fn04vvz', 'c3b2i3lqi', 'aw7vjyls5', 'amnhkfal8', 'cviz-tile', 'deadair'].filter((s) => proj.includes(s))
const dirtyMedia = ['aw7vjyls5', 'amnhkfal8', 'cviz-tile', 'deadair'].filter((s) => mediaTxt.includes(s))
console.log('project.json residue:', JSON.stringify(dirty))
console.log('media.json residue:', JSON.stringify(dirtyMedia))
if (dirty.length || dirtyMedia.length) console.log('NOTE: residue above — needs a manual pass')
else ok('disk files clean')

console.log('RESTORE DONE')
ws.close()
process.exit(0)
