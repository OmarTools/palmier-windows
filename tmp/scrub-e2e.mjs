// Scrub-audio end-to-end: the audible scrub ported from `ScrubAudioEngine.swift` —
//  1) `media:audioWindow` decodes real 48 kHz stereo PCM for an asset (and the EOF
//     case of a window past the file's end),
//  2) dragging the preview scrub strip emits grains: window decode, forward then
//     reverse direction, non-silent peak, output started, `scrubbing` flagged,
//  3) dragging the TIMELINE RULER (the original's `beginPlayheadScrub`, which this
//     slice added to the port) scrubs with grains both ways and releases cleanly,
//  4) the Arrow step keys are audible (`.audibleStep*`: forced direction, pauses
//     playback first),
//  5) a screenshot mid-drag, then a full restore (playhead/playing/scrubbing back,
//     document byte-identical — nothing here writes the doc).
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
const until = async (fn, ms, step = 100) => {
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
const readDoc = () => ev(`JSON.stringify(window.__palmierStore.getState().snapshot.doc)`)
const stats = async () => {
  const s = await ev(`(function(){ const h=window.__palmierScrub; if(!h) return 'no-hook'; return JSON.stringify(h.stats()) })()`)
  if (!s || String(s).startsWith('EXC') || s === 'no-hook') return null
  return JSON.parse(s)
}
const storeState = async (keys) => {
  const s = await ev(`(function(){ const g=window.__palmierStore.getState(); return JSON.stringify({${keys.map((k) => `${k}: g.${k}`).join(',')}}) })()`)
  if (!s || String(s).startsWith('EXC')) return null
  return JSON.parse(s)
}
const boxOf = async (sel) => {
  const b = await ev(`(function(){ const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return 'absent'; const r=el.getBoundingClientRect(); return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height}) })()`)
  if (!b || String(b).startsWith('EXC') || b === 'absent') return null
  return JSON.parse(b)
}
const press = (x, y) => call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
const move = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left' })
const release = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
const step = async (from, to, n) => {
  for (let i = 1; i <= n; i++) {
    await move(from.x + ((to.x - from.x) * i) / n, from.y + ((to.y - from.y) * i) / n)
    await sleep(70)
  }
}
const key = async (name, code, vk) => {
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk })
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk })
}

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
    console.log('open project:', opened)
    if (opened && String(opened).includes('"ok":false')) fail('project open rejected: ' + opened)
    await sleep(800)
  }
  const baselineDoc = await readDoc()
  if (String(baselineDoc).startsWith('EXC')) fail('baseline doc: ' + baselineDoc)
  const base = await storeState(['playhead', 'playing', 'scrubbing', 'markerSel'])
  if (!base) fail('baseline store state unreadable')
  const hook = await until(async () => (await ev(`!!window.__palmierScrub`)) === true ? 'yes' : null, 5000)
  if (!hook) fail('__palmierScrub hook never attached (Preview effect missing?)')
  ok('baseline: playhead ' + base.playhead + ', doc ' + baselineDoc.length + ' bytes')

  // --- 1) media:audioWindow — real PCM out of main -------------------------------
  const ref = await ev(`(function(){ const a=(window.__palmierStore.getState().snapshot.manifest.entries||[]).find(x=>x.hasAudio || x.type==='video' || x.type==='audio'); return a?a.id:'' })()`)
  if (!ref) fail('no audio-bearing asset in the manifest')
  const pcm = await ev(`(function(){ return window.palmier.audioWindow(${JSON.stringify(ref)}, 0.5, 1).then(function(r){ if(!r) return JSON.stringify({ok:false}); if(r.noAudio) return JSON.stringify({noAudio:true}); var pk=0,s=r.samples; for(var i=0;i<s.length;i++){var a=s[i]<0?-s[i]:s[i]; if(a>pk) pk=a;} return JSON.stringify({len:s.length,peak:pk}) }) })()`)
  if (!pcm || String(pcm).startsWith('EXC')) fail('audioWindow threw: ' + pcm)
  const p = JSON.parse(pcm)
  if (p.ok === false) fail('audioWindow returned null (transient failure)')
  if (p.noAudio) fail('audioWindow says noAudio for a video with sound')
  if (p.len < 90_000 || p.len > 102_000) fail('window length ' + p.len + ' not ≈1 s of 48 kHz stereo')
  if (p.peak < 1_000) fail('window peak ' + p.peak + ' — decoded silence')
  ok('audioWindow: ' + p.len + ' samples, peak ' + p.peak)
  const past = await ev(`(function(){ return window.palmier.audioWindow(${JSON.stringify(ref)}, 30, 2).then(function(r){ return JSON.stringify(r ? (r.noAudio ? {noAudio:true} : {len:r.samples.length}) : {ok:false}) }) })()`)
  const pp = JSON.parse(past)
  if (pp.noAudio) fail('past-EOF window misclassified as noAudio')
  if (pp.len !== 0) fail('past-EOF window returned ' + pp.len + ' samples')
  ok('audioWindow past EOF: empty window (renderer derives end-of-file)')

  // --- 2) preview scrub strip drag → grains --------------------------------------
  raiseWindows()
  await sleep(400)
  const bar = await until(() => boxOf('.preview-scrub'), 5000)
  if (!bar || bar.w < 40) fail('.preview-scrub missing or degenerate: ' + JSON.stringify(bar))
  const y = bar.y + bar.h / 2
  await press(bar.x + bar.w * 0.15, y)
  await sleep(60)
  let s1 = await storeState(['scrubbing'])
  if (!s1 || !s1.scrubbing) fail('preview strip press did not set scrubbing')
  await step({ x: bar.x + bar.w * 0.15, y }, { x: bar.x + bar.w * 0.7, y }, 6)
  let g = await until(async () => {
    const s = await stats()
    return s && s.grains >= 1 && s.windows >= 1 ? s : null
  }, 4000)
  if (!g) fail('no grain/window after forward drag: ' + JSON.stringify(await stats()))
  if (g.lastDirection !== 'forward') fail('forward drag direction = ' + g.lastDirection)
  if (!(g.lastPeak > 0)) fail('grain peak ' + g.lastPeak + ' — the grain was silent')
  if (!(g.played >= 1)) fail('no grain reached the AudioContext (played=' + g.played + ')')
  if (!g.contextState) fail('AudioContext never created')
  ok('strip drag forward: grains=' + g.grains + ' windows=' + g.windows + ' peak=' + g.lastPeak.toFixed(3) + ' ctx=' + g.contextState)
  await step({ x: bar.x + bar.w * 0.7, y }, { x: bar.x + bar.w * 0.3, y }, 5)
  g = await until(async () => {
    const s = await stats()
    return s && s.lastDirection === 'reverse' ? s : null
  }, 3000)
  if (!g) fail('reverse drag never produced a reverse grain')
  ok('strip drag reverse: grains=' + g.grains)
  await release(bar.x + bar.w * 0.3, y)
  await sleep(150)
  s1 = await storeState(['scrubbing'])
  if (!s1 || s1.scrubbing) fail('scrubbing did not clear on release')
  g = await stats()
  if (!g || g.state !== 'idle') fail('engine state after release: ' + JSON.stringify(g))
  ok('strip release: scrubbing=false, engine idle')

  // --- 3) timeline ruler drag (beginPlayheadScrub) --------------------------------
  const ruler = await until(() => boxOf('.tl-ruler'), 5000)
  if (!ruler || ruler.w < 40) fail('.tl-ruler missing: ' + JSON.stringify(ruler))
  const rx0 = Math.max(ruler.x, 8)
  const rx1 = Math.min(ruler.x + ruler.w, (await ev('window.innerWidth')) - 8)
  if (rx1 - rx0 < 80) fail('ruler not visible in the viewport (' + rx0 + '..' + rx1 + ')')
  const ry = ruler.y + Math.min(8, ruler.h / 2)
  const pressX = rx0 + (rx1 - rx0) * 0.2
  const farX = rx0 + (rx1 - rx0) * 0.6
  const gBefore = (await stats()).grains
  await press(pressX, ry)
  await sleep(80)
  const afterPress = await storeState(['scrubbing', 'playhead'])
  if (!afterPress || !afterPress.scrubbing) fail('ruler press did not set scrubbing')
  ok('ruler press: scrubbing, playhead ' + afterPress.playhead)
  await step({ x: pressX, y: ry }, { x: farX, y: ry }, 5)
  let g2 = await until(async () => {
    const s = await stats()
    return s && s.grains > gBefore && s.lastDirection === 'forward' ? s : null
  }, 3000)
  if (!g2) fail('ruler drag produced no forward grain: ' + JSON.stringify(await stats()))
  const mid = await storeState(['playhead'])
  if (!(mid.playhead > afterPress.playhead)) fail('ruler drag did not advance the playhead: ' + afterPress.playhead + ' → ' + mid.playhead)
  ok('ruler drag forward: playhead ' + afterPress.playhead + ' → ' + mid.playhead + ', grains=' + g2.grains)
  const nearX = rx0 + (rx1 - rx0) * 0.3
  await step({ x: farX, y: ry }, { x: nearX, y: ry }, 4)
  g2 = await until(async () => {
    const s = await stats()
    return s && s.lastDirection === 'reverse' ? s : null
  }, 3000)
  if (!g2) fail('ruler drag backward never reversed the grain direction')
  ok('ruler drag reverse: grains=' + g2.grains)

  // --- 4) screenshot mid-drag ------------------------------------------------------
  await shot('ui-77-scrub.png')

  await release(nearX, ry)
  await sleep(150)
  const afterRelease = await storeState(['scrubbing', 'markerSel'])
  if (!afterRelease || afterRelease.scrubbing) fail('ruler release did not clear scrubbing')
  ok('ruler release: scrubbing=false, markerSel=' + JSON.stringify(afterRelease.markerSel))

  // --- 5) step keys are audible (.audibleStep*: forced direction, pauses first) ----
  const g0 = (await stats()).grains
  await ev(`window.__palmierStore.setState({ playing: true })`)
  await sleep(250)
  await key('ArrowRight', 'ArrowRight', 39)
  await sleep(120)
  const afterStep = await storeState(['playing'])
  if (!afterStep || afterStep.playing) fail('step key did not pause playback (.audibleStep pauses first)')
  const g3 = await until(async () => {
    const s = await stats()
    return s && s.grains > g0 && s.lastDirection === 'forward' ? s : null
  }, 2000)
  if (!g3) fail('ArrowRight produced no audible grain: ' + JSON.stringify(await stats()))
  ok('ArrowRight: paused playback, forward grain, grains=' + g3.grains)
  const gBeforeLeft = (await stats()).grains
  await key('ArrowLeft', 'ArrowLeft', 40)
  await sleep(120)
  const g4 = await until(async () => {
    const s = await stats()
    return s && s.grains > gBeforeLeft && s.lastDirection === 'reverse' ? s : null
  }, 2000)
  if (!g4) fail('ArrowLeft produced no reverse grain')
  ok('ArrowLeft: reverse grain, grains=' + g4.grains)

  // --- 6) restore -----------------------------------------------------------------
  await ev(`(function(){ const g=window.__palmierStore.getState(); g.setPlaying(false); g.setScrubbing(false); g.setPlayhead(${Math.round(base.playhead)}); })()`)
  await sleep(200)
  const endDoc = await readDoc()
  if (endDoc !== baselineDoc) fail('document changed during the probe (it must not)')
  const endState = await storeState(['playing', 'scrubbing', 'playhead'])
  if (endState.playing || endState.scrubbing) fail('state not restored: ' + JSON.stringify(endState))
  if (endState.playhead !== Math.round(base.playhead)) fail('playhead not restored: ' + endState.playhead)
  const final = await stats()
  ok('restored: playhead ' + endState.playhead + ', doc identical; totals — grains ' + final.grains + ', played ' + final.played + ', decodes ' + final.decodeRequests + ', windows ' + final.windows + ', coalesced ' + final.coalesced)
  console.log('PASS scrub-e2e')
  ws.close()
  process.exit(0)
} catch (e) {
  fail('exception: ' + (e && e.message ? e.message : e))
}
