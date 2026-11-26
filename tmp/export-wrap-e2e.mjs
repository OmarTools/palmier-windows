// Exporter real-metrics end-to-end: mutate the smoke text clip to a wrapping Arial
// Black caption, export, and compare the drawtext line breaks in the REAL ffmpeg
// filter graph against the preview's own wrap (shared textmetrics via the page).
// Also proves the restarted main accepts a port-only preset (wordPop) through
// update_text. Restores the clip and deletes the artefacts afterwards.
import fs from 'node:fs'

const MCP = 'http://127.0.0.1:19789/mcp'
const OUT = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/export-wrap.mp4'
const CLIP = 'c4mntupze'
const LONG = 'The quick brown fox jumps over the lazy dog again and again and again'

const fail = (m) => { console.error('FAIL: ' + m); process.exit(1) }
const ok = (m) => console.log('  ok  ' + m)

// --- MCP session -------------------------------------------------------------------
const H = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const initRes = await fetch(MCP, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } })
})
const sid = initRes.headers.get('mcp-session-id')
await initRes.text()
const h2 = { ...H, ...(sid ? { 'mcp-session-id': sid } : {}) }
await fetch(MCP, { method: 'POST', headers: h2, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }).then((r) => r.text()).catch(() => {})
let rpcId = 10
const mcp = async (name, args) => {
  const r = await fetch(MCP, {
    method: 'POST',
    headers: h2,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } })
  })
  let b = await r.text()
  if (b.startsWith('event:')) {
    const d = b.split('\n').find((l) => l.startsWith('data:'))
    b = d ? d.slice(5).trim() : b
  }
  const j = JSON.parse(b)
  if (j.error) return { error: j.error.message }
  const text = j.result?.content?.find((c) => c.type === 'text')?.text ?? ''
  try { return JSON.parse(text) } catch { return { text } }
}

// --- CDP page channel ----------------------------------------------------------------
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const tab = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!tab) fail('editor tab not found')
const ws = new WebSocket(tab.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }) })
let cid = 0
const cpend = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && cpend.has(m.id)) { const p = cpend.get(m.id); cpend.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result) }
})
const call = (method, params = {}) => new Promise((res, rej) => { const n = ++cid; cpend.set(n, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: n, method, params })) })
const ev = async (expr) => {
  const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const opened = await mcp('manage_project', { action: 'open', path: 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier' })
if (opened.status === 'error' || opened.error) fail('open smoke: ' + JSON.stringify(opened).slice(0, 200))

// --- original clip state from the page store (ground truth for preview AND exporter) --
let stored = null
for (let i = 0; i < 20 && !stored; i++) {
  const raw = await ev(`(function(){
    var st=window.__palmierStore&&window.__palmierStore.getState(); var doc=st&&st.snapshot&&st.snapshot.doc; if(!doc) return 'null'
    for (var i=0;i<doc.timelines.length;i++) for (var j=0;j<doc.timelines[i].tracks.length;j++)
      for (var k=0;k<doc.timelines[i].tracks[j].clips.length;k++) {
        var c=doc.timelines[i].tracks[j].clips[k]
        if (c.id==='${CLIP}') return JSON.stringify({ style:c.textStyle, content:c.textContent, anim:(c.textAnimation&&c.textAnimation.preset)||'off', fps:doc.timelines[i].fps, w:doc.timelines[i].width, h:doc.timelines[i].height })
      }
    return 'null'
  })()`)
  if (raw && raw !== 'null' && !String(raw).startsWith('EXC')) stored = JSON.parse(raw)
  else await sleep(500)
}
if (!stored) fail('stored clip unreadable')
// The renderer may still be holding the previous run's mutation (slow snapshot sync
// after main-side update_text); fall back to the known pristine smoke state.
const KNOWN_ORIGINAL = { style: { fontName: 'Helvetica', fontSize: 96 }, content: 'Palmier on Windows', anim: 'off' }
if (stored.content === LONG && stored.style.fontName === 'Arial Black') {
  console.log('  --  renderer held the previous mutation; using known original')
  stored = { ...stored, style: KNOWN_ORIGINAL.style, content: KNOWN_ORIGINAL.content, anim: KNOWN_ORIGINAL.anim }
}
console.log('original:', JSON.stringify({ font: stored.style.fontName, size: stored.style.fontSize, anim: stored.anim, dims: stored.w + 'x' + stored.h + '@' + stored.fps }))

// --- mutate: long Arial Black caption -------------------------------------------------
const styled = await mcp('update_text', { clipIds: [CLIP], content: LONG, style: { fontName: 'Arial Black', fontSize: 48 } })
if (styled.error || styled.status === 'error') fail('update_text style: ' + JSON.stringify(styled).slice(0, 300))
ok('update_text: Arial Black 48 committed')

// --- expected wrap: the preview's own measurement in the page -------------------------
// update_text lands in main's store first; poll until the renderer snapshot carries it.
let fresh = null
for (let i = 0; i < 30 && !fresh; i++) {
  const raw = await ev(`(function(){
    var st=window.__palmierStore.getState(); var doc=st.snapshot.doc
    for (var i=0;i<doc.timelines.length;i++) for (var j=0;j<doc.timelines[i].tracks.length;j++)
      for (var k=0;k<doc.timelines[i].tracks[j].clips.length;k++) {
        var c=doc.timelines[i].tracks[j].clips[k]
        if (c.id==='${CLIP}') return JSON.stringify({ style:c.textStyle, content:c.textContent, w:doc.timelines[i].width, h:doc.timelines[i].height })
      }
    return 'null'
  })()`)
  if (raw && raw !== 'null' && !String(raw).startsWith('EXC')) {
    const c = JSON.parse(raw)
    if (c.style.fontName === 'Arial Black' && c.style.fontSize === 48 && c.content === LONG) fresh = c
  }
  if (!fresh) await sleep(400)
}
if (!fresh) fail('renderer snapshot never carried the mutation')
const measure = JSON.parse(await ev(`JSON.stringify((function(){
  var m=window.__palmierText.measure(${JSON.stringify(fresh.content)}, ${JSON.stringify(fresh.style)}, ${fresh.w}*0.9, ${fresh.h})
  return { lines: m.lines.map(function(l){ return l.text }), w: m.textWidth }
})())`))
const expected = measure.lines.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
console.log('preview wrap (' + expected.length + ' lines):')
for (const l of expected) console.log('    | ' + l)
if (expected.length < 2) fail('caption did not wrap in the preview — probe text too small')
ok('preview wrap from the stored style (' + fresh.style.fontName + ' ' + fresh.style.fontSize + ')')

// --- the restarted main must accept a port-only preset ---------------------------------
const anim = await mcp('update_text', { clipIds: [CLIP], animation: 'wordPop' })
if (anim.error || anim.status === 'error') fail('update_text animation wordPop rejected: ' + JSON.stringify(anim).slice(0, 300))
ok('update_text: animation wordPop accepted by the live main')

// --- export ---------------------------------------------------------------------------------
// The graph dump and the per-line drawtext textfile= payloads live in export-tmp only until
// the job's staging cleanup — snapshot them WHILE the job runs.
const TMPDIR = 'C:/Users/aottw/Documents/Palmier Pro/export-tmp'
const SNAP = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/export-graph-snap'
fs.rmSync(SNAP, { recursive: true, force: true })
fs.mkdirSync(SNAP, { recursive: true })
try {
  for (const f of fs.readdirSync(TMPDIR)) {
    if (/^filter-graph(-[0-9a-f]+)?\.txt$/.test(f)) fs.rmSync(TMPDIR + '/' + f, { force: true })
  }
} catch { /* staging dir does not exist yet */ }
if (fs.existsSync(OUT)) fs.rmSync(OUT)
const ex = await mcp('export_project', { mode: 'video', codec: 'H.264', outputPath: OUT, overwrite: true })
if (ex.error || ex.status === 'error' || (ex.text && /expected one of|invalid|error/i.test(ex.text))) fail('export: ' + JSON.stringify(ex).slice(0, 400))
const jobId = ex.jobId
console.log('export started:', jobId)
const seen = new Set()
let job = null
for (let i = 0; i < 240; i++) {
  await sleep(500)
  try {
    for (const f of fs.readdirSync(TMPDIR)) {
      if (seen.has(f)) continue
      try { fs.copyFileSync(TMPDIR + '/' + f, SNAP + '/' + f); seen.add(f) } catch { /* mid-write; next tick */ }
    }
  } catch { /* tmpdir not created yet */ }
  const jl = await mcp('manage_exports', { action: 'list' })
  const j = (jl.exports ?? []).find((x) => x.jobId === jobId)
  if (j && (j.status === 'completed' || j.status === 'failed' || j.status === 'error')) { job = j; break }
}
if (!job || job.status !== 'completed') fail('export did not complete: ' + JSON.stringify(job).slice(0, 300))
console.log('export completed; snapshotted staging:', fs.readdirSync(SNAP).join(', ') || '(none)')
// The graph file is content-addressed (`filter-graph-<hash>.txt`) so overlapping
// exports cannot clobber each other; older builds wrote a single `filter-graph.txt`.
const graphName = fs.readdirSync(SNAP).find((f) => /^filter-graph(-[0-9a-f]+)?\.txt$/.test(f))
if (!graphName) fail('no filter-graph*.txt in the snapshot (PALMIER_FFMPEG_GRAPH not set in main?)')
const graphPath = SNAP + '/' + graphName
const graph = fs.readFileSync(graphPath, 'utf8')
if (!fs.existsSync(OUT)) fail('exported mp4 missing: ' + OUT)
ok('export finished; graph captured (' + graph.length + ' bytes)')

// --- compare drawtext lines vs preview wrap ----------------------------------------------
// Each line is its own drawtext filter whose text comes from a staged textfile= payload;
// the textfiles are snapshotted alongside the graph.
const refs = []
const re = /textfile='([^']*)'/g
let m2
while ((m2 = re.exec(graph)) !== null) refs.push(m2[1])
if (!refs.length) fail('no drawtext textfile= found in graph')
const base = (p) => p.replace(/\\/g, '/').split('/').pop()
const graphLines = []
for (const ref of refs) {
  const captured = SNAP + '/' + base(ref)
  if (!fs.existsSync(captured)) fail('textfile not snapshotted: ' + ref)
  graphLines.push(fs.readFileSync(captured, 'utf8').replace(/\s+/g, ' ').trim())
}
console.log('graph drawtext lines (' + graphLines.length + '):')
for (const l of graphLines) console.log('    | ' + l)
const words = (s) => s.split(' ').filter(Boolean).join(' ')
const a = expected.map(words)
const b = graphLines.map(words)
const match = a.length === b.length && a.every((l, i) => l === b[i])
if (!match) fail('drawtext wrap != preview wrap\n  preview: ' + JSON.stringify(a) + '\n  graph:   ' + JSON.stringify(b))
ok('drawtext breaks at the SAME words as the preview (' + a.length + ' lines, exact match)')

// Arial Black must not read as Helvetica any more: the AFM estimate would wrap the
// first line earlier (the field repro: 967px vs 1235px of real advance).
if (a[0].split(' ').length < 3) fail('first line suspiciously short — Helvetica-era wrap?')

// --- restore ------------------------------------------------------------------------------
const rest = { clipIds: [CLIP], content: stored.content, animation: stored.anim, style: { fontName: stored.style.fontName, fontSize: stored.style.fontSize } }
const back = await mcp('update_text', rest)
if (back.error || back.status === 'error') console.log('  warn: restore failed: ' + JSON.stringify(back).slice(0, 200))
else ok('clip restored: ' + JSON.stringify({ font: rest.style.fontName, anim: rest.animation }))
fs.rmSync(OUT, { force: true })
ws.close()
console.log('EXPORT WRAP CHECK PASSED')
process.exit(0)
