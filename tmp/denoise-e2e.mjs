// Voice-denoise end-to-end: `denoise_audio` depth ported from `AudioEnhancer.swift` +
// `EditorViewModel+AudioEnhance.swift` + `AudioTab.denoiseRow` + the export blend —
//  1) import an audible sine WAV, place it as an audio clip, select it,
//  2) the Inspector's Denoise row: toggle on → effect @ the registry default 0.6,
//     NumField Strength commit (30%), reset removes (the port's documented
//     remove-not-bypass semantics),
//  3) the bake: `media:denoiseBake` runs ffmpeg, the wet m4a lands under
//     EnhancedAudio, a second call is a cache hit with the same path,
//  4) the tool's Strength-less enable preserves the current amount (setDenoise parity),
//  5) playback: the wet twin element plays lockstep at `amount` (`insertDenoisedTwin`),
//  6) scrub: grains fire with `wet:` windows in the cache (the blended grain),
//  7) screenshot, then a real video export — ffmpeg must parse the dry/wet
//     asplit/afftdn/amix graph and produce audible audio,
//  8) ALWAYS: undo until doc + manifest are byte-identical and temp files are
//     removed, even when an assertion fails (re-runnable probe).
const cp = await import('node:child_process')
const fs = await import('node:fs')
const path = await import('node:path')

const ROOT = 'C:/Users/aottw/Documents/Default Project/palmier-windows'
const WAV = ROOT + '/tmp/denoise-e2e-tone.wav'
const EXPORT_OUT = ROOT + '/tmp/denoise-e2e-out.mp4'
const BAKE_DIR = 'C:/Users/aottw/Documents/Palmier Pro/EnhancedAudio'
const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'

// --- a 2.0 s stereo 440 Hz sine (audible, unlike the dead-air fixture) ----------
function writeToneWav(file, seconds, hz) {
  const n = Math.round(seconds * hz)
  const data = Buffer.alloc(n * 4)
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / hz) * 20000)
    data.writeInt16LE(v, i * 4)
    data.writeInt16LE(-v, i * 4 + 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(hz, 24)
  header.writeUInt32LE(hz * 4, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, data]))
}
writeToneWav(WAV, 2.0, 48000)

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
const fail = (msg) => { throw new Error(msg) }
const ok = (msg) => console.log('  ok  ' + msg)
const until = async (fn, ms, step = 150) => {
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
    "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);' -Name W -Namespace U | Out-Null;",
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
  fs.writeFileSync(ROOT + '/tmp/' + name, Buffer.from(s.data, 'base64'))
  ok('wrote tmp/' + name)
}
try {
  await call('Page.setWebLifecycleState', { state: 'active' })
} catch {
  console.log('setWebLifecycleState unavailable; relying on window raises')
}

// --- store helpers --------------------------------------------------------------
const readDoc = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
const readManifest = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.manifest)`)
const run = async (tool, args) => {
  const expr = `(function(){ return window.__palmierStore.getState().run(${JSON.stringify(tool)}, ${JSON.stringify(args)}).then(function(r){ return JSON.stringify(r) }) })()`
  const s = await ev(expr)
  if (!s || String(s).startsWith('EXC')) fail('run ' + tool + ' → ' + s)
  return JSON.parse(s)
}
const denoiseFxOf = async (clipId) => {
  const s = await ev(`(function(){ const d=window.__palmierStore.getState().snapshot.doc
    for (const tl of d.timelines) for (const tr of tl.tracks) for (const c of tr.clips) if (c.id===${JSON.stringify(clipId)}) {
      const f=(c.effects||[]).find(function(e){return e.type==='audio.denoise'})
      return JSON.stringify(f||null)
    } return 'null' })()`)
  if (!s || String(s).startsWith('EXC')) return 'ERR'
  return JSON.parse(s)
}
const denoiseHook = async () => {
  const s = await ev(`(function(){ const h=window.__palmierDenoise; if(!h) return 'no-hook'; return JSON.stringify({state:h.state(), wets:h.wets()}) })()`)
  if (!s || String(s).startsWith('EXC') || s === 'no-hook') return null
  return JSON.parse(s)
}
const scrubStats = async () => {
  const s = await ev(`(function(){ const h=window.__palmierScrub; if(!h) return 'no-hook'; return JSON.stringify(h.stats()) })()`)
  if (!s || String(s).startsWith('EXC') || s === 'no-hook') return null
  return JSON.parse(s)
}
const boxOf = async (sel) => {
  const b = await ev(`(function(){ const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return 'absent'; const r=el.getBoundingClientRect(); return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height}) })()`)
  if (!b || String(b).startsWith('EXC') || b === 'absent') return null
  return JSON.parse(b)
}
const denoiseRow = async () => {
  const s = await ev(`(function(){
    const rows=[...document.querySelectorAll('.ts-row')]
    const r=rows.find(function(x){ const l=x.querySelector('.ts-lbl'); return l && l.textContent.trim()==='Denoise' })
    if(!r) return 'absent'
    const cb=r.querySelector('input[type=checkbox]')
    const nf=r.querySelector('.ts-num input')
    const rst=r.querySelector('.ts-reset')
    const rb=r.getBoundingClientRect()
    return JSON.stringify({ checked: cb?cb.checked:null, strength: nf?nf.value:null, hasReset: !!rst,
      box: {x:rb.x,y:rb.y,w:rb.width,h:rb.height} })
  })()`)
  if (!s || String(s).startsWith('EXC') || s === 'absent') return null
  return JSON.parse(s)
}
/** `manage_exports` rows come back as pretty JSON *inside* `text` — parse, never substring-match. */
const exportRows = (res) => {
  const sc = res.structuredContent
  if (sc && Array.isArray(sc.exports)) return sc.exports
  try {
    const inner = JSON.parse(res.text)
    if (Array.isArray(inner.exports)) return inner.exports
  } catch { /* not JSON */ }
  return null
}
const press = (x, y) => call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
const move = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left' })
const release = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
const stepDrag = async (from, to, n) => {
  for (let i = 1; i <= n; i++) {
    await move(from.x + ((to.x - from.x) * i) / n, from.y + ((to.y - from.y) * i) / n)
    await sleep(70)
  }
}

// Everything after the baseline is asserted, then ALWAYS restored/cleaned.
let baselineDoc = null
let baselineManifest = null
let baseState = null
let assetId = ''
let failure = null

try {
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
    if (opened && String(opened).includes('"ok":false')) fail('project open rejected: ' + opened)
    await sleep(800)
  }
  baselineDoc = await readDoc()
  baselineManifest = await readManifest()
  if (String(baselineDoc).startsWith('EXC') || String(baselineManifest).startsWith('EXC')) fail('baseline unreadable')
  baseState = JSON.parse(await ev(`JSON.stringify({playhead: window.__palmierStore.getState().playhead, selection: window.__palmierStore.getState().selection})`))
  const hook = await until(async () => (await ev(`!!window.__palmierDenoise && !!window.__palmierScrub`)) === true ? 'yes' : null, 8000)
  if (!hook) fail('denoise/scrub hooks never attached (Preview effect missing?)')
  // a fresh start for the bake cache — it is disposable by design
  try { for (const f of fs.readdirSync(BAKE_DIR)) fs.unlinkSync(path.join(BAKE_DIR, f)) } catch { /* no dir yet */ }
  ok('baseline: doc ' + baselineDoc.length + ' bytes, manifest ' + baselineManifest.length + ' bytes')

  // --- 1) import the tone + place it as an audio clip ----------------------------
  const imp = await run('import_media', { source: { path: WAV } })
  if (imp.isError) fail('import_media: ' + JSON.stringify(imp))
  assetId = await ev(`(function(){ const a=(window.__palmierStore.getState().snapshot.manifest.entries||[]).find(function(x){ return x.name==='denoise-e2e-tone' }); return a?a.id:'' })()`)
  if (!assetId) fail('imported asset not found in the manifest')
  ok('imported asset ' + assetId)
  const added = await run('add_clips', { entries: [{ mediaRef: assetId, startFrame: 0 }] })
  if (added.isError) fail('add_clips: ' + JSON.stringify(added))
  const clipId = await ev(`(function(){ const d=window.__palmierStore.getState().snapshot.doc
    for (const tl of d.timelines) for (const tr of tl.tracks) for (const c of tr.clips) if (c.mediaRef===${JSON.stringify(assetId)}) return c.id
    return '' })()`)
  if (!clipId) fail('audio clip not placed on the timeline')
  await ev(`window.__palmierStore.getState().select([${JSON.stringify(clipId)}])`)
  await sleep(300)
  ok('audio clip ' + clipId + ' placed and selected')

  // --- 2) the Inspector's Denoise row --------------------------------------------
  const row0 = await until(() => denoiseRow(), 4000)
  if (!row0) fail('Denoise row not rendered for an audio selection')
  if (row0.checked !== false) fail('row checkbox starts checked: ' + JSON.stringify(row0))
  if (row0.strength !== null) fail('Strength field shows before the effect exists: ' + row0.strength)
  if (row0.hasReset) fail('reset button shows before the effect exists')
  ok('row present: unchecked, no Strength field, no reset')

  const toggle = await ev(`(function(){
    const rows=[...document.querySelectorAll('.ts-row')]
    const r=rows.find(function(x){ const l=x.querySelector('.ts-lbl'); return l && l.textContent.trim()==='Denoise' })
    const cb=r.querySelector('input[type=checkbox]'); cb.click(); return 'clicked'
  })()`)
  if (String(toggle).startsWith('EXC')) fail('checkbox click: ' + toggle)
  const fx = await until(async () => {
    const f = await denoiseFxOf(clipId)
    return f && f !== 'ERR' && f ? f : null
  }, 4000)
  if (!fx) fail('denoise_audio effect never landed in the document')
  const amt0 = fx.params && fx.params.amount ? fx.params.amount.value : undefined
  if (amt0 !== 0.6) fail('initial Strength ' + amt0 + ' ≠ 0.6 (Clip.defaultDenoiseAmount)')
  ok('toggle on → audio.denoise @ ' + amt0)
  const row1 = await until(async () => {
    const r = await denoiseRow()
    return r && r.checked === true && r.strength ? r : null
  }, 3000)
  if (!row1) fail('row did not reflect the enabled effect: ' + JSON.stringify(await denoiseRow()))
  if (!String(row1.strength).startsWith('60')) fail('Strength field shows ' + row1.strength + ', expected 60%')
  if (!row1.hasReset) fail('reset button missing while the effect is on')
  ok('row checked, Strength ' + row1.strength + ', reset shown')

  // --- 3) the bake (media:denoiseBake → EnhancedAudio wet file) -------------------
  const baked = await until(async () => {
    const h = await denoiseHook()
    return h && h.state.baked.includes(assetId) ? h : null
  }, 30000)
  if (!baked) fail('bake never completed: ' + JSON.stringify(await denoiseHook()))
  ok('baked: ' + JSON.stringify(baked.state))
  const b1 = JSON.parse(await ev(`window.palmier.denoiseBake(${JSON.stringify(assetId)}).then(r=>JSON.stringify(r))`))
  const b2 = JSON.parse(await ev(`window.palmier.denoiseBake(${JSON.stringify(assetId)}).then(r=>JSON.stringify(r))`))
  if (!b1 || !b2) fail('denoiseBake IPC returned null after a successful bake')
  if (!b1.cached || !b2.cached) fail('second bake call was not a cache hit')
  if (b1.path !== b2.path) fail('cache paths differ: ' + b1.path + ' vs ' + b2.path)
  if (!b1.path.includes(assetId + '_') || !b1.path.includes('_wet.m4a')) fail('unexpected wet path ' + b1.path)
  if (!fs.existsSync(b1.path)) fail('wet file missing on disk: ' + b1.path)
  ok('cache hit ×2: ' + path.basename(b1.path) + ' (' + fs.statSync(b1.path).size + ' bytes)')

  // --- 4) NumField Strength commit (30%) ------------------------------------------
  await ev(`(function(){
    const rows=[...document.querySelectorAll('.ts-row')]
    const r=rows.find(function(x){ const l=x.querySelector('.ts-lbl'); return l && l.textContent.trim()==='Denoise' })
    const inp=r.querySelector('.ts-num input'); inp.focus()
    const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set
    setter.call(inp,'30'); inp.dispatchEvent(new Event('input',{bubbles:true})); return 'set'
  })()`)
  await sleep(120)
  await ev(`(function(){
    const rows=[...document.querySelectorAll('.ts-row')]
    const r=rows.find(function(x){ const l=x.querySelector('.ts-lbl'); return l && l.textContent.trim()==='Denoise' })
    const inp=r.querySelector('.ts-num input'); inp.dispatchEvent(new FocusEvent('focusout',{bubbles:true})); return 'out'
  })()`)
  const fx30 = await until(async () => {
    const f = await denoiseFxOf(clipId)
    return f && f.params && f.params.amount && f.params.amount.value === 0.3 ? f : null
  }, 4000)
  if (!fx30) fail('Strength 30% never committed (doc amount: ' + JSON.stringify(await denoiseFxOf(clipId)) + ')')
  ok('NumField commit: amount 0.3')

  // --- 5) Strength-less enable preserves the amount (setDenoise parity) -----------
  const set35 = await run('denoise_audio', { clipIds: [clipId], enabled: true, strength: 0.35 })
  if (set35.isError) fail('denoise_audio strength 0.35: ' + JSON.stringify(set35))
  {
    const f = await until(async () => {
      const g = await denoiseFxOf(clipId)
      return g && g.params && g.params.amount && g.params.amount.value === 0.35 ? g : null
    }, 3000)
    if (!f) fail('strength 0.35 never landed')
  }
  const keep = await run('denoise_audio', { clipIds: [clipId], enabled: true })
  if (keep.isError) fail('denoise_audio re-enable: ' + JSON.stringify(keep))
  {
    const f = await until(async () => {
      const g = await denoiseFxOf(clipId)
      return g && g.params && g.params.amount && g.params.amount.value === 0.35 ? g : null
    }, 3000)
    if (!f) fail('Strength-less enable reset the amount: ' + JSON.stringify(await denoiseFxOf(clipId)))
  }
  ok('Strength-less enable kept 0.35 (setDenoise amount-preservation)')

  // --- 6) playback: the wet twin plays lockstep at `amount` ------------------------
  await ev(`(function(){ const g=window.__palmierStore.getState(); g.setPlayhead(30); g.setPlaying(true) })()`)
  const wet = await until(async () => {
    const h = await denoiseHook()
    if (!h) return null
    const w = h.wets.find((x) => x.ref === assetId)
    return w && !w.paused && w.readyState >= 1 ? w : null
  }, 6000)
  if (!wet) fail('wet twin never started playing: ' + JSON.stringify((await denoiseHook()) || {}))
  if (Math.abs(wet.volume - 0.35) > 0.02) fail('wet volume ' + wet.volume + ' ≠ 0.35 (insertDenoisedTwin gain)')
  const t1 = wet.currentTime
  await sleep(400)
  const wet2 = (await denoiseHook()).wets.find((x) => x.ref === assetId)
  if (!(wet2.currentTime > t1)) fail('wet twin not advancing: ' + t1 + ' → ' + wet2.currentTime)
  ok('wet twin playing: volume ' + wet.volume.toFixed(3) + ', ' + t1.toFixed(2) + 's → ' + wet2.currentTime.toFixed(2) + 's')
  await ev(`window.__palmierStore.getState().setPlaying(false)`)
  await sleep(300)
  const wet3 = (await denoiseHook()).wets.find((x) => x.ref === assetId)
  if (wet3 && !wet3.paused) fail('wet twin kept playing after pause')
  ok('pause stops the twin')

  // --- 7) scrub: grains carry `wet:` windows --------------------------------------
  raiseWindows()
  await sleep(300)
  const bar = await until(() => boxOf('.preview-scrub'), 5000)
  if (!bar || bar.w < 40) fail('.preview-scrub missing: ' + JSON.stringify(bar))
  const y = bar.y + bar.h / 2
  const x0 = bar.x + bar.w * 0.12 // frame ~14 — inside the audio clip [0, 60)
  const x1 = bar.x + bar.w * 0.35 // frame ~42
  const gBefore = (await scrubStats()).grains
  await press(x0, y)
  await sleep(80)
  await stepDrag({ x: x0, y }, { x: x1, y }, 6)
  const g = await until(async () => {
    const s = await scrubStats()
    return s && s.grains > gBefore && s.wetWindows >= 1 ? s : null
  }, 6000)
  if (!g) fail('no wet window during scrub: ' + JSON.stringify(await scrubStats()))
  if (!(g.lastPeak > 0)) fail('denoised grain silent (peak ' + g.lastPeak + ')')
  ok('scrub grains with wet lane: grains=' + g.grains + ' windows=' + g.windows + ' wet=' + g.wetWindows + ' peak=' + g.lastPeak.toFixed(3))
  await release(x1, y)
  await sleep(200)
  const afterDrag = JSON.parse(await ev(`JSON.stringify({scrubbing: window.__palmierStore.getState().scrubbing})`))
  if (afterDrag.scrubbing) fail('scrubbing stuck after release')

  // --- 8) screenshot ---------------------------------------------------------------
  await shot('ui-78-denoise.png')

  // --- 9) real export: ffmpeg must parse the dry/wet blend graph -------------------
  const exp = await run('export_project', { mode: 'video', outputPath: EXPORT_OUT, overwrite: true })
  if (exp.isError) fail('export_project: ' + JSON.stringify(exp))
  ok('export queued')
  let row = null
  for (let i = 0; i < 120; i++) {
    const listed = await run('manage_exports', { action: 'list' })
    if (listed.isError) fail('manage_exports: ' + JSON.stringify(listed))
    const rows = exportRows(listed)
    if (!rows) fail('manage_exports returned unparsable rows: ' + JSON.stringify(listed).slice(0, 400))
    row = rows.find((r) => r.filename === 'denoise-e2e-out.mp4') || null
    if (row && (row.status === 'completed' || row.status === 'failed' || row.status === 'canceled')) break
    row = null
    await sleep(1000)
  }
  if (!row) fail('export never reached a terminal state')
  if (row.status !== 'completed') fail('export ' + row.status + ': ' + (row.error || '') + ' ' + JSON.stringify(row.warnings || []))
  const expSize = fs.existsSync(EXPORT_OUT) ? fs.statSync(EXPORT_OUT).size : 0
  if (expSize < 10_000) fail('export output missing/too small: ' + expSize)
  if (!(row.warnings || []).some((w) => w.includes('dry/wet'))) fail('expected the dry/wet blend warning, got: ' + JSON.stringify(row.warnings))
  // decode the exported audio: the blend graph produced audible sound
  const ff = ROOT + '/node_modules/ffmpeg-static/ffmpeg.exe'
  const dec = cp.spawnSync(ff, ['-hide_banner', '-v', 'error', '-i', EXPORT_OUT, '-f', 's16le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 128 * 1024 * 1024 })
  const pcm = dec.stdout || Buffer.alloc(0)
  let peak = 0
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = Math.abs(pcm.readInt16LE(i))
    if (v > peak) peak = v
  }
  if (pcm.length < 48_000) fail('exported audio decoded to ' + pcm.length + ' bytes — no audible stream')
  if (peak < 1_000) fail('exported audio peak ' + peak + ' — the blend decoded to near-silence')
  ok('export ' + expSize + ' bytes, audio ' + (pcm.length / 2 / 48000).toFixed(2) + ' s, peak ' + peak + ' (blend warning present)')

  // --- 10) reset removes the effect (the port's documented semantics) -------------
  const rst = await ev(`(function(){
    const rows=[...document.querySelectorAll('.ts-row')]
    const r=rows.find(function(x){ const l=x.querySelector('.ts-lbl'); return l && l.textContent.trim()==='Denoise' })
    const b=r.querySelector('.ts-reset'); if(!b) return 'absent'; b.click(); return 'clicked'
  })()`)
  if (rst === 'absent') fail('row reset button missing')
  const gone = await until(async () => {
    const f = await denoiseFxOf(clipId)
    return f === null ? true : null
  }, 4000)
  if (!gone) fail('reset did not remove the effect')
  ok('reset removed the effect')
} catch (e) {
  failure = e
}

// --- ALWAYS: restore the document, then clean temp files -------------------------
try {
  if (baselineDoc) {
    let undoCount = 0
    let restored = false
    for (; undoCount < 14; undoCount++) {
      const d = await readDoc()
      const m = await readManifest()
      if (d === baselineDoc && m === baselineManifest) { restored = true; break }
      const u = await ev(`(function(){ return Promise.resolve(window.palmier.undo()).then(function(){ return 'done' }) })()`)
      if (String(u).startsWith('EXC')) { console.error('undo threw: ' + u); break }
      await sleep(250)
    }
    if (!restored) {
      const err = new Error('document/manifest NOT restored after ' + undoCount + ' undos')
      failure = failure || err
      console.error('FAIL: ' + err.message)
    } else {
      await ev(`(function(){ const g=window.__palmierStore.getState(); g.select(${JSON.stringify(baseState.selection)}); g.setPlayhead(${Math.round(baseState.playhead)}); g.setPlaying(false) })()`)
      console.log('  ok  restored after ' + undoCount + ' undos: doc + manifest byte-identical')
    }
  }
} catch (e) {
  failure = failure || e
  console.error('FAIL: restore threw: ' + (e && e.message ? e.message : e))
}
try { fs.unlinkSync(WAV) } catch { /* absent */ }
try { fs.unlinkSync(EXPORT_OUT) } catch { /* absent */ }
try {
  for (const f of fs.readdirSync(BAKE_DIR)) fs.unlinkSync(path.join(BAKE_DIR, f))
} catch { /* no dir */ }

if (failure) {
  console.error('FAIL: ' + (failure && failure.message ? failure.message : failure))
  ws.close()
  process.exit(1)
}
console.log('PASS denoise-e2e')
ws.close()
process.exit(0)
