/**
 * Live verification for the remaining Swift-parity gaps:
 *   Ctrl+scroll pan, Alt-drag duplicate, Inspector tabs, ripple trim,
 *   Ctrl+drop ripple insert, FCPXML version picker, HEVC 10-bit HDR export.
 *
 * Runs against the dev app on CDP 9333 / MCP 19789. Creates its own scratch project
 * (and fixtures), mutates only that project, and undoes every edit it makes. Cleanup:
 * closes + deletes the scratch package, reopens the user's Smoke project, and removes
 * fixtures and temporary exports.
 */
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const MCP = 'http://127.0.0.1:19789/mcp'
const USER_PROJECT = 'Smoke 1791374140185'
const FFMPEG = path.join(ROOT, 'node_modules', 'ffmpeg-static', 'ffmpeg.exe')
const OUT = path.join(ROOT, 'tmp', 'gaps-out')
const FIXTURES = path.join(ROOT, 'tmp', 'gaps-fixtures')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let sid = null
let seq = 0
let failures = 0

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${String(detail).slice(0, 400)}]` : ''}`)
  if (!ok) failures++
  return ok
}

async function rpc(method, params, { notification = false } = {}) {
  const body = { jsonrpc: '2.0', method, params }
  if (!notification) body.id = ++seq
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(MCP, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id')
  if (s) sid = s
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  const head = text.trimStart()
  if (head.startsWith('data:') || head.startsWith('event:')) {
    const payload = head.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

async function call(name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args })
  const out = res?.result
  const text = out?.content?.[0]?.text ?? ''
  let payload = null
  try { payload = JSON.parse(text) } catch { /* text */ }
  return { isError: out?.isError === true, text, payload }
}

async function callOk(name, args = {}) {
  const res = await call(name, args)
  if (res.isError) throw new Error(`${name}: ${res.text.slice(0, 600)}`)
  return res
}

async function timeline() {
  const res = await call('get_timeline')
  if (res.isError) throw new Error('get_timeline: ' + res.text.slice(0, 400))
  return res.payload
}

function flatten(tl) {
  return tl.tracks.flatMap((t) =>
    t.clips.map((c) => ({
      clipId: c.clipId, name: c.name, type: c.type, track: t.index, start: c.startFrame,
      end: c.endFrame, dur: c.durationFrames, trimStart: c.trimStartFrame ?? 0,
      trimEnd: c.trimEndFrame ?? 0, link: c.linkGroupId ?? null, mediaRef: c.mediaRef
    }))
  )
}

function summary(tl) {
  return flatten(tl)
    .map((c) => `${c.name ?? c.clipId}@${c.track}:${c.start}+${c.dur}${c.link ? '*' : ''}`)
    .join(', ')
}

function clipNamed(tl, name) {
  return flatten(tl).find((c) => c.name === name)
}

function markerNamed(tl, name) {
  return (tl.markers ?? []).find((m) => m.name === name)
}

async function waitState(label, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await timeline()
    if (predicate(last)) return last
    await sleep(180)
  }
  throw new Error(`timeout waiting for ${label}; last=${summary(last)}`)
}

async function connectEditor() {
  const deadline = Date.now() + 30000
  let target = null
  while (Date.now() < deadline) {
    const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json()
    target = targets.find((t) => t.type === 'page' && !/win=home/.test(t.url))
    if (target) break
    await sleep(400)
  }
  if (!target) throw new Error('editor page not found')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
    }
  })
  const callCdp = (method, params = {}, timeoutMs = 20000) =>
    new Promise((resolve, reject) => {
      const n = ++id
      const timer = setTimeout(() => { pending.delete(n); reject(new Error(`timeout ${method}`)) }, timeoutMs)
      pending.set(n, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) }
      })
      ws.send(JSON.stringify({ id: n, method, params }))
    })
  await callCdp('Runtime.enable')
  return {
    async eval(expression) {
      const out = await callCdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (out?.exceptionDetails) {
        throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text ?? 'evaluate failed')
      }
      return out?.result?.value
    },
    close() { ws.close() }
  }
}

// ------------------------------------------------------------------ UI helpers

async function select(ids) {
  await ed.eval(`window.__palmierStore.getState().select(${JSON.stringify(ids)})`)
  await sleep(300)
}

async function inspector() {
  return ed.eval(`(() => {
    const root = document.querySelector('.inspector')
    const tabs = [...document.querySelectorAll('.insp-tab')].map((b) => ({
      label: b.textContent.trim(), on: b.classList.contains('on')
    }))
    const text = root?.innerText ?? ''
    return {
      tabs,
      hasTransform: text.includes('Transform'),
      hasColour: text.includes('Colour') || text.includes('Color'),
      hasAnimation: text.includes('Animation'),
      hasText: text.includes('Text'),
      crop: window.__palmierStore.getState().cropEditing
    }
  })()`)
}

async function clickTab(label) {
  const ok = await ed.eval(`(() => {
    const b = [...document.querySelectorAll('.insp-tab')].find((x) => x.textContent.trim() === ${JSON.stringify(label)})
    if (!b) return false
    b.click()
    return true
  })()`)
  await sleep(350)
  return ok
}

async function mouseDrag({ clipId, dxFrames, handle = false, shiftKey = false, altKey = false }) {
  const expr = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const clip = document.querySelector('[data-clip="${clipId}"]')
    if (!clip) return { error: 'clip not found' }
    const zoom = window.__palmierStore.getState().zoom
    const target = ${handle ? "clip.querySelector('.tl-handle.right')" : 'clip'}
    if (!target) return { error: 'target not found' }
    const rect = target.getBoundingClientRect()
    const x = ${handle ? 'rect.right - 2' : 'rect.left + rect.width / 2'}
    const y = rect.top + rect.height / 2
    const opts = {
      bubbles: true, cancelable: true, view: window, button: 0, buttons: 1,
      clientX: x, clientY: y, shiftKey: ${shiftKey}, altKey: ${altKey}
    }
    target.dispatchEvent(new MouseEvent('mousedown', opts))
    await sleep(90)
    const scroll = document.querySelector('.tl-scroll')
    const nx = x + ${dxFrames} * zoom
    scroll.dispatchEvent(new MouseEvent('mousemove', { ...opts, buttons: 1, clientX: nx, clientY: y }))
    await sleep(90)
    const ghost = !!document.querySelector('.tl-clone-ghost')
    const marked = !!document.querySelector('.tl-clip.is-duplicate-source')
    scroll.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0, clientX: nx, clientY: y }))
    await sleep(1100)
    return { ghost, marked, zoom }
  })()`
  return ed.eval(expr)
}

async function wheelProbe() {
  return ed.eval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const sc = document.querySelector('.tl-scroll')
    // The fixture timeline is narrower than the viewport at 4 px/frame, so zoom in
    // first: the pan branch only has somewhere to go once the lanes overflow.
    const zoom0 = window.__palmierStore.getState().zoom
    window.__palmierStore.getState().setZoom(8)
    await sleep(300)
    const rect = sc.getBoundingClientRect()
    const before = { left: sc.scrollLeft, zoom: window.__palmierStore.getState().zoom, width: sc.scrollWidth, client: sc.clientWidth }
    sc.scrollLeft = 0
    const wheel = (dy) => new WheelEvent('wheel', {
      bubbles: true, cancelable: true, ctrlKey: true, deltaY: dy, deltaMode: 0,
      clientX: rect.left + 400, clientY: rect.top + 200
    })
    sc.dispatchEvent(wheel(-100))
    const afterPan = { left: sc.scrollLeft, zoom: window.__palmierStore.getState().zoom }
    sc.dispatchEvent(wheel(100))
    const afterBack = { left: sc.scrollLeft, zoom: window.__palmierStore.getState().zoom }
    sc.dispatchEvent(wheel(-10))
    const afterPinch = { left: sc.scrollLeft, zoom: window.__palmierStore.getState().zoom }
    window.__palmierStore.getState().setZoom(zoom0)
    await sleep(250)
    sc.scrollLeft = 0
    return { before, afterPan, afterBack, afterPinch, restored: window.__palmierStore.getState().zoom, zoom0 }
  })()`)
}

async function dropOnLane({ trackIndex, frame, mediaId = null, filePath = null }) {
  const fileSetup = filePath
    ? `const f = new File([new Uint8Array(8)], ${JSON.stringify(path.basename(filePath))}, { type: 'video/mp4' })
       Object.defineProperty(f, 'path', { value: ${JSON.stringify(filePath)} })
       dt.items.add(f)`
    : `dt.setData('application/x-palmier-media', ${JSON.stringify(mediaId)})`
  const expr = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const lane = document.querySelectorAll('.tl-lane')[${trackIndex}]
    if (!lane) return { error: 'lane not found' }
    const rect = lane.getBoundingClientRect()
    const zoom = window.__palmierStore.getState().zoom
    const x = rect.left + ${frame} * zoom
    const y = rect.top + rect.height / 2
    const dt = new DataTransfer()
    ${fileSetup}
    const types = [...dt.types]
    lane.dispatchEvent(new DragEvent('dragover', {
      bubbles: true, cancelable: true, clientX: x, clientY: y, ctrlKey: true, dataTransfer: dt
    }))
    await sleep(180)
    const badge = document.querySelector('.tl-ripple-badge')?.textContent ?? null
    lane.dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, clientX: x, clientY: y, ctrlKey: true, dataTransfer: dt
    }))
    await sleep(1800)
    return { badge, types }
  })()`
  return ed.eval(expr)
}

async function exportDialogProbe() {
  await ed.eval(`window.__palmierStore.getState().setExportOpen(true)`)
  await sleep(500)
  const base = await ed.eval(`(() => {
    const root = document.querySelector('.export-dialog')
    if (!root) return null
    const selects = [...root.querySelectorAll('select')]
    return {
      dest: [...root.querySelectorAll('.ex-dest-btn')].map((b) => ({
        label: b.textContent.trim(), on: b.classList.contains('on')
      })),
      codecs: selects[0] ? [...selects[0].options].map((o) => o.value) : []
    }
  })()`)
  await ed.eval(`(() => {
    const b = [...document.querySelectorAll('.ex-dest-btn')].find((x) => x.textContent.trim() === 'Timeline')
    b?.click()
  })()`)
  await sleep(400)
  const versions = await ed.eval(`(() => {
    const box = document.querySelector('.ex-fcpxml')
    if (!box) return null
    const selects = [...box.querySelectorAll('select')]
    return {
      selects: selects.map((s) => ({ value: s.value, options: [...s.options].map((o) => o.value) })),
      note: box.querySelector('.ex-fcpxml-note')?.textContent ?? null
    }
  })()`)
  const changed = await ed.eval(`(() => {
    const box = document.querySelector('.ex-fcpxml')
    const s = box ? [...box.querySelectorAll('select')][1] : null
    if (!s) return null
    s.value = '1.14'
    s.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await sleep(300)
  const note14 = await ed.eval(`document.querySelector('.ex-fcpxml-note')?.textContent ?? null`)
  await ed.eval(`window.__palmierStore.getState().setExportOpen(false)`)
  await sleep(250)
  return { base, versions, changed, note14 }
}

function ffmpeg(args, timeoutMs = 120000) {
  return spawnSync(FFMPEG, ['-hide_banner', ...args], { encoding: 'utf8', timeout: timeoutMs })
}

// ------------------------------------------------------------------ main

const projectName = `Gaps Live ${Date.now()}`
let ed = null
let projectPath = null
let cleanupDone = false
const exported = []

function makeFixtures() {
  fs.mkdirSync(FIXTURES, { recursive: true })
  const files = {
    av: path.join(FIXTURES, 'video_av.mp4'),
    silent: path.join(FIXTURES, 'video_silent.mp4'),
    tone: path.join(FIXTURES, 'audio.wav')
  }
  for (const f of Object.values(files)) fs.rmSync(f, { force: true })
  const run = (args) => {
    const r = spawnSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { stdio: 'pipe' })
    if (r.status !== 0) throw new Error('ffmpeg failed: ' + (r.stderr?.toString() ?? '').slice(0, 500))
  }
  run(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', files.av])
  run(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', files.silent])
  run(['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=4',
    '-c:a', 'pcm_s16le', files.tone])
  return files
}

async function cleanup() {
  if (cleanupDone) return
  cleanupDone = true
  console.log('\n- 9. cleanup -')
  if (projectPath) {
    const closed = await call('manage_project', { action: 'close', name: projectName })
    check('scratch project closed', !closed.isError, closed.text.slice(0, 300))
    try { fs.rmSync(projectPath, { recursive: true, force: true }) } catch (e) { check('scratch package deleted', false, e.message) }
    check('scratch package deleted', !fs.existsSync(projectPath), projectPath)
  }
  for (const p of exported) fs.rmSync(p, { force: true })
  fs.rmSync(OUT, { recursive: true, force: true })
  check('temporary exports removed', !fs.existsSync(OUT))
  fs.rmSync(FIXTURES, { recursive: true, force: true })
  check('fixtures deleted', !fs.existsSync(FIXTURES))
  const back = await call('manage_project', { action: 'open', name: USER_PROJECT })
  check(`reopened ${USER_PROJECT}`, !back.isError && back.payload?.openCount === 1, back.text.slice(0, 300))
}

try {
  await rpc('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gaps-live', version: '1' }
  })
  await rpc('notifications/initialized', {}, { notification: true })

  console.log('\n- 0. scratch project and fixtures -')
  const tools = await rpc('tools/list', {})
  check('MCP surface is still 50 tools', tools?.result?.tools?.length === 50, tools?.result?.tools?.length)

  const fixtures = makeFixtures()
  check('fixtures generated', Object.values(fixtures).every((f) => fs.existsSync(f) && fs.statSync(f).size > 0))
  const created = await callOk('manage_project', {
    action: 'create', name: projectName, fps: 30, aspectRatio: '16:9', quality: '720p'
  })
  projectPath = created.payload?.path
  check('scratch project created', typeof projectPath === 'string' && fs.existsSync(projectPath), projectPath)
  await callOk('set_project_settings', { width: 640, height: 360 })

  const avImport = await callOk('import_media', { source: { path: fixtures.av }, name: 'AV Clip' })
  const silentImport = await callOk('import_media', { source: { path: fixtures.silent }, name: 'Silent Clip' })
  const toneImport = await callOk('import_media', { source: { path: fixtures.tone }, name: 'Tone' })
  const avId = avImport.payload.mediaRef
  const silentId = silentImport.payload.mediaRef
  const toneId = toneImport.payload.mediaRef

  // Omitted trackIndex puts the AV pair behind the project's empty default video track
  // (the original's placement), leaving that top lane for the silent follower.
  await callOk('add_clips', { entries: [{ mediaRef: avId, startFrame: 0, source: [0, 3] }] })
  const mid = await timeline()
  const videoIdx = mid.tracks.findIndex((t) => t.type !== 'audio')
  const audioIdx = mid.tracks.map((t, i) => ({ t, i })).filter(({ t }) => t.type === 'audio').at(-1)?.i
  check('setup exposed a top video lane and an audio lane', videoIdx >= 0 && audioIdx >= 0, `video=${videoIdx} audio=${audioIdx}`)
  await callOk('add_clips', { entries: [{ mediaRef: silentId, startFrame: 90, trackIndex: videoIdx, source: [0, 3] }] })
  await callOk('add_clips', { entries: [{ mediaRef: toneId, startFrame: 90, trackIndex: audioIdx, source: [0, 4] }] })
  await callOk('manage_markers', { action: 'create', name: 'Cut Point', startFrame: 90, durationFrames: 0 })
  await callOk('manage_markers', { action: 'create', name: 'Beat Range', startFrame: 60, durationFrames: 60 })

  ed = await connectEditor()
  const switchedBy = Date.now() + 20000
  let liveName = null
  while (Date.now() < switchedBy) {
    try { liveName = await ed.eval(`window.__palmierStore?.getState?.().snapshot?.projectName ?? null`) } catch { /* reloading */ }
    if (liveName === projectName) break
    await sleep(300)
  }
  check('editor switched to the scratch project', liveName === projectName, liveName)
  let domClips = 0
  const renderedBy = Date.now() + 10000
  while (Date.now() < renderedBy) {
    domClips = await ed.eval(`document.querySelectorAll('.tl-clip').length`)
    if (domClips === 4) break
    await sleep(200)
  }
  check('timeline rendered with the four fixture clips', domClips === 4, domClips)
  fs.mkdirSync(OUT, { recursive: true })

  const tl0 = await timeline()
  const base = flatten(tl0)
  const av = base.find((c) => c.name === 'AV Clip' && c.type === 'video')
  const avAudio = base.find((c) => c.name === 'AV Clip' && c.type === 'audio')
  const silent = base.find((c) => c.name === 'Silent Clip')
  const tone = base.find((c) => c.name === 'Tone')
  check('baseline has the four fixture clips', [av, avAudio, silent, tone].every(Boolean), summary(tl0))
  check('AV video and audio are linked', !!av?.link && av.link === avAudio?.link)
  const laneOf = (c) => c.track
  const baseline = {
    tracks: tl0.tracks.length,
    clips: base.length,
    avStart: av.start, avDur: av.dur, avTrimStart: av.trimStart, avTrimEnd: av.trimEnd,
    silentStart: silent.start, toneStart: tone.start
  }
  const baselineOk = (tl) => {
    const f = flatten(tl)
    const a = f.find((c) => c.clipId === av.clipId)
    const s = f.find((c) => c.clipId === silent.clipId)
    const t = f.find((c) => c.clipId === tone.clipId)
    return tl.tracks.length === baseline.tracks && f.length === baseline.clips &&
      a?.start === baseline.avStart && a?.dur === baseline.avDur && a?.trimEnd === baseline.avTrimEnd &&
      s?.start === baseline.silentStart && t?.start === baseline.toneStart
  }
  const undo = async () => {
    await callOk('undo')
    await sleep(500)
  }

  // ---------------------------------------------------------------- 1. wheel
  console.log('\n- 1. Ctrl+scroll pans, small ctrl+wheel keeps zooming -')
  const wheel = await wheelProbe()
  check('physical ctrl+wheel scrolls horizontally (~50px per 100px notch)',
    wheel.afterPan.left >= 40 && wheel.afterPan.left <= 60 && wheel.afterPan.zoom === wheel.before.zoom,
    JSON.stringify(wheel.afterPan))
  check('opposite notch scrolls back to 0', wheel.afterBack.left === 0, JSON.stringify(wheel.afterBack))
  check('small pixel delta (pinch) stays on the zoom path',
    wheel.afterPinch.zoom > wheel.afterPan.zoom * 1.02, JSON.stringify(wheel.afterPinch))
  const wheelReset = await ed.eval(`window.__palmierStore.getState().zoom`)
  check('zoom restored after probe', Math.abs(wheelReset - wheel.zoom0) < 1e-9, wheelReset)

  // ------------------------------------------------------------ 2. Inspector
  console.log('\n- 2. Inspector tabs -')
  await select([av.clipId])
  let insp = await inspector()
  check('video selection offers Video + Adjust',
    JSON.stringify(insp.tabs.map((t) => t.label)) === JSON.stringify(['Video', 'Adjust']),
    JSON.stringify(insp.tabs))
  check('Video is the default tab', insp.tabs.find((t) => t.on)?.label === 'Video', JSON.stringify(insp.tabs))
  check('Video tab shows Transform', insp.hasTransform)
  await clickTab('Adjust')
  insp = await inspector()
  check('Adjust tab activates', insp.tabs.find((t) => t.on)?.label === 'Adjust', JSON.stringify(insp.tabs))
  check('Adjust tab shows colour controls and hides Transform', insp.hasColour && !insp.hasTransform)
  await clickTab('Video')
  insp = await inspector()
  check('back on Video restores Transform', insp.hasTransform && insp.tabs.find((t) => t.on)?.label === 'Video')
  await ed.eval(`window.__palmierStore.getState().setCropEditing(true)`)
  await sleep(150)
  check('crop mode on before tab switch', (await inspector()).crop === true)
  await clickTab('Adjust')
  insp = await inspector()
  check('leaving Video exits crop mode', insp.crop === false)

  const textAdd = await callOk('add_texts', {
    entries: [{ startFrame: 0, endFrame: 30, content: 'Tabs probe' }]
  })
  const tlText = await waitState('text clip added', (tl) => flatten(tl).some((c) => c.type === 'text'))
  const textClip = flatten(tlText).find((c) => c.type === 'text')
  check('text clip added for tab check', !!textClip, JSON.stringify(textAdd.payload).slice(0, 300))
  await select([textClip.clipId])
  insp = await inspector()
  check('single text clip offers Content + Animate',
    JSON.stringify(insp.tabs.map((t) => t.label)) === JSON.stringify(['Content', 'Animate']),
    JSON.stringify(insp.tabs))
  check('single text clip opens Content', insp.tabs.find((t) => t.on)?.label === 'Content', JSON.stringify(insp.tabs))
  await clickTab('Animate')
  insp = await inspector()
  check('Animate tab shows the Animation section', insp.hasAnimation && !insp.hasText, JSON.stringify(insp.tabs))
  await clickTab('Content')
  insp = await inspector()
  check('Content tab restores text controls', insp.hasText, JSON.stringify(insp.tabs))
  await select([av.clipId])
  insp = await inspector()
  check('leaving the text selection resolves back to Video',
    insp.tabs.find((t) => t.on)?.label === 'Video', JSON.stringify(insp.tabs))
  await undo()
  const afterTextUndo = await timeline()
  check('one undo removes the probe text clip', baselineOk(afterTextUndo) && !flatten(afterTextUndo).some((c) => c.type === 'text'), summary(afterTextUndo))

  // --------------------------------------------------------- 3. Alt duplicate
  console.log('\n- 3. Alt+drag duplicates the lead clip -')
  const dup = await mouseDrag({ clipId: av.clipId, dxFrames: 240, altKey: true })
  check('duplicate ghost follows the drag', dup.ghost === true, JSON.stringify(dup))
  check('source stays drawn while the clone flies', dup.marked === true, JSON.stringify(dup))
  const tlDup = await waitState('duplicate committed', (tl) => flatten(tl).filter((c) => c.name === 'AV Clip' && c.type === 'video').length === 2)
  const clones = flatten(tlDup).filter((c) => c.name === 'AV Clip' && c.type === 'video')
  const clone = clones.find((c) => c.start === 240)
  check('clone lands at frame 240 with the same 90-frame span', !!clone && clone.dur === 90, summary(tlDup))
  check('original stays at frame 0', clones.some((c) => c.start === 0), summary(tlDup))
  check('clone is not linked to the original audio partner', clone && !clone.link, JSON.stringify(clone))
  check('audio partner was not duplicated', flatten(tlDup).filter((c) => c.name === 'AV Clip' && c.type === 'audio').length === 1, summary(tlDup))
  const selectedNow = await ed.eval(`window.__palmierStore.getState().selection`)
  check('clone becomes the selection', selectedNow.length === 1 && selectedNow[0] === clone.clipId, JSON.stringify(selectedNow))
  await undo()
  const afterDupUndo = await waitState('duplicate undone', (tl) => flatten(tl).filter((c) => c.name === 'AV Clip' && c.type === 'video').length === 1)
  check('one undo removes the duplicate and keeps the original', baselineOk(afterDupUndo), summary(afterDupUndo))

  // ------------------------------------------------------------ 4. ripple trim
  console.log('\n- 4. Shift+drag right edge ripple-trims -')
  const dragRight = async (frames) => {
    await select([])
    const res = await mouseDrag({ clipId: av.clipId, dxFrames: frames, handle: true, shiftKey: true })
    return res
  }
  await dragRight(15)
  let tlGrow = await waitState('ripple growth', (tl) => flatten(tl).find((c) => c.clipId === av.clipId)?.dur === 105)
  let fGrow = flatten(tlGrow)
  check('lead grows to 105 frames', fGrow.find((c) => c.clipId === av.clipId)?.dur === 105, summary(tlGrow))
  check('linked audio partner grows with it', fGrow.find((c) => c.clipId === avAudio.clipId)?.dur === 105, summary(tlGrow))
  check('follower on the top video track shifts to 105',
    fGrow.find((c) => c.clipId === silent.clipId)?.start === 105, summary(tlGrow))
  check('audio follower shifts to 105', fGrow.find((c) => c.clipId === tone.clipId)?.start === 105, summary(tlGrow))
  check('growth consumes 15 frames of source tail', fGrow.find((c) => c.clipId === av.clipId)?.trimEnd === 15, JSON.stringify(fGrow.find((c) => c.clipId === av.clipId)))
  check('point marker ripples to 105', markerNamed(tlGrow, 'Cut Point')?.startFrame === 105, JSON.stringify(markerNamed(tlGrow, 'Cut Point')))
  check('range marker opens to 60..135',
    markerNamed(tlGrow, 'Beat Range')?.startFrame === 60 && markerNamed(tlGrow, 'Beat Range')?.durationFrames === 75,
    JSON.stringify(markerNamed(tlGrow, 'Beat Range')))
  check('undo is one "Ripple Trim" step', tlGrow.undo?.lastAction === 'Ripple Trim', JSON.stringify(tlGrow.undo))

  await dragRight(-20)
  let tlShrink = await waitState('ripple shrink', (tl) => flatten(tl).find((c) => c.clipId === av.clipId)?.dur === 85)
  let fShrink = flatten(tlShrink)
  check('lead shrinks to 85 frames', fShrink.find((c) => c.clipId === av.clipId)?.dur === 85, summary(tlShrink))
  check('linked partner shrinks too', fShrink.find((c) => c.clipId === avAudio.clipId)?.dur === 85, summary(tlShrink))
  check('followers pull back to 85',
    fShrink.find((c) => c.clipId === silent.clipId)?.start === 85 &&
    fShrink.find((c) => c.clipId === tone.clipId)?.start === 85, summary(tlShrink))
  check('point marker closes to 85', markerNamed(tlShrink, 'Cut Point')?.startFrame === 85, JSON.stringify(markerNamed(tlShrink, 'Cut Point')))
  check('range marker closes to 60..115',
    markerNamed(tlShrink, 'Beat Range')?.startFrame === 60 && markerNamed(tlShrink, 'Beat Range')?.durationFrames === 55,
    JSON.stringify(markerNamed(tlShrink, 'Beat Range')))
  await undo()
  let tlBack = await waitState('shrink undone', (tl) => flatten(tl).find((c) => c.clipId === av.clipId)?.dur === 105)
  check('one undo restores the grown state', tlBack.undo?.lastAction === 'Ripple Trim', JSON.stringify(tlBack.undo))

  // Shrink far past the clip length: duration clamps at 1 (duration - 1 headroom).
  await dragRight(-1000)
  let tlClamp = await waitState('clamp shrink', (tl) => flatten(tl).find((c) => c.clipId === av.clipId)?.dur === 1)
  check('overshrink clamps at one frame', flatten(tlClamp).find((c) => c.clipId === av.clipId)?.dur === 1, summary(tlClamp))
  check('linked partner clamps with the lead', flatten(tlClamp).find((c) => c.clipId === avAudio.clipId)?.dur === 1, summary(tlClamp))
  await undo()
  await waitState('clamp undone', (tl) => flatten(tl).find((c) => c.clipId === av.clipId)?.dur === 105)
  await undo()
  const tlTrimBase = await waitState('ripple trim fully undone', baselineOk)
  check('two undos return the baseline', baselineOk(tlTrimBase), summary(tlTrimBase))

  // --------------------------------------------------------- 5. ripple insert
  console.log('\n- 5. Ctrl+drop ripples media inserts -')
  const media = await callOk('get_media')
  const avAsset = media.payload.assets.find((a) => a.name === 'AV Clip' && a.type === 'video')
  check('AV asset available for the media-tile drop', !!avAsset, JSON.stringify(media.payload.assets.map((a) => `${a.name}:${a.type}:${a.id}`)))
  const drop = await dropOnLane({ trackIndex: laneOf(av), frame: 45, mediaId: avAsset.id })
  check('ripple badge shows on Ctrl+drag over the lane', drop.badge === 'Ripple Insert', JSON.stringify(drop))
  let tlIns = await waitState('ripple insert', (tl) => flatten(tl).some((c) => c.track === laneOf(av) && c.start === 45 && c.dur === 120))
  const fIns = flatten(tlIns)
  const inserted = fIns.find((c) => c.track === laneOf(av) && c.start === 45 && c.dur === 120)
  check('whole asset inserted at 45 (120 frames)', !!inserted, summary(tlIns))
  check('AV clip split into 0..45 and 165..210',
    fIns.some((c) => c.track === laneOf(av) && c.start === 0 && c.dur === 45) &&
    fIns.some((c) => c.track === laneOf(av) && c.start === 165 && c.dur === 45), summary(tlIns))
  check('silent follower pushed to 210', fIns.find((c) => c.clipId === silent.clipId)?.start === 210, summary(tlIns))
  check('audio follower pushed to 210', fIns.find((c) => c.clipId === tone.clipId)?.start === 210, summary(tlIns))
  check('point marker pushed to 210', markerNamed(tlIns, 'Cut Point')?.startFrame === 210, JSON.stringify(markerNamed(tlIns, 'Cut Point')))
  check('insert is one undo step', /Insert/.test(tlIns.undo?.lastAction ?? ''), JSON.stringify(tlIns.undo))
  await undo()
  const tlInsUndo = await waitState('insert undone', baselineOk)
  check('one undo closes the gap', baselineOk(tlInsUndo), summary(tlInsUndo))

  // Explorer-file drop with the same Ctrl behaviour. The File carries a `path` so the
  // renderer's Explorer branch runs without the OS drag payload.
  const beforeAssets = (await callOk('get_media')).payload.assets.length
  const filePath = path.join(FIXTURES, 'video_av.mp4')
  const fileDrop = await dropOnLane({ trackIndex: laneOf(av), frame: 45, filePath })
  check('ripple badge shows for a file drop', fileDrop.badge === 'Ripple Insert', JSON.stringify(fileDrop))
  const dropMedia = await waitState('file dropped and inserted', (tl) => flatten(tl).some((c) => c.track === laneOf(av) && c.start === 45 && c.dur === 120))
  const dropAssets = (await callOk('get_media')).payload.assets
  check('Explorer file imported once', dropAssets.length === beforeAssets + 1, `${beforeAssets} -> ${dropAssets.length}`)
  check('file drop split the same way',
    flatten(dropMedia).some((c) => c.track === laneOf(av) && c.start === 0 && c.dur === 45) &&
    flatten(dropMedia).some((c) => c.track === laneOf(av) && c.start === 165 && c.dur === 45), summary(dropMedia))
  await undo()
  await waitState('file insert undone', baselineOk)
  const imported = dropAssets.find((a) => !media.payload.assets.some((b) => b.id === a.id))
  if (imported) {
    await callOk('organize_media', { deletes: [imported.id] })
    const cleaned = (await callOk('get_media')).payload.assets.length
    check('imported drop asset cleaned up', cleaned === beforeAssets, cleaned)
  }

  // ------------------------------------------------------------------ 6. HDR
  console.log('\n- 6. HEVC 10-bit HDR export -')
  const matte = await callOk('import_media', { source: { matte: { hex: '#FFFFFF' } }, name: 'HDR White' })
  const matteId = matte.payload.mediaRef
  await callOk('add_clips', { entries: [{ mediaRef: matteId, startFrame: 0, endFrame: 15, trackIndex: 0 }] })
  let tlWhite = await waitState('white matte placed', (tl) => flatten(tl).some((c) => c.mediaRef === matteId))
  const white = flatten(tlWhite).find((c) => c.mediaRef === matteId)

  const hdrPath = path.join(OUT, 'hdr-white.mov')
  fs.rmSync(hdrPath, { force: true })
  const hdr = await call('export_project', {
    mode: 'video', codec: 'HEVC 10-bit HDR', resolution: '720p',
    outputPath: hdrPath, range: { startFrame: 0, endFrame: 15 }, wait: true, timeoutMs: 180000
  })
  check('HDR export completes', !hdr.isError && hdr.payload?.status === 'completed', hdr.text.slice(0, 700))
  check('HDR export writes QuickTime .mov', hdr.payload?.path === hdrPath && fs.existsSync(hdrPath), hdr.payload?.path)
  if (fs.existsSync(hdrPath)) exported.push(hdrPath)

  const probe = ffmpeg(['-i', hdrPath])
  const probeText = `${probe.stdout}\n${probe.stderr}`
  check('stream is HEVC Main 10', /Video: hevc.*Main 10/i.test(probeText), probeText.split('\n').find((l) => l.includes('Video:')) ?? probeText.slice(0, 300))
  check('pixels are 10-bit yuv420p10le', /yuv420p10le/.test(probeText), probeText.split('\n').find((l) => l.includes('Video:')) ?? '')
  check('colour tags are BT.2020 HLG', /bt2020nc\/bt2020\/arib-std-b67/.test(probeText), probeText.split('\n').find((l) => l.includes('Video:')) ?? '')
  check('720p output is 1280x720', /1280x720/.test(probeText), probeText.split('\n').find((l) => l.includes('Video:')) ?? '')

  const stats = ffmpeg(['-ss', '0.2', '-i', hdrPath, '-frames:v', '1', '-vf', 'signalstats,metadata=print', '-f', 'null', '-'])
  const statsText = `${stats.stdout}\n${stats.stderr}`
  const yavg = Number((statsText.match(/lavfi\.signalstats\.YAVG=([\d.]+)/) ?? [])[1])
  const ymin = Number((statsText.match(/lavfi\.signalstats\.YMIN=([\d.]+)/) ?? [])[1])
  check('SDR white maps to HLG ~0.63 signal (not left at SDR 940)',
    Number.isFinite(yavg) && yavg > 520 && yavg < 750, `YAVG=${yavg} YMIN=${ymin}`)
  check('white frame stays flat after conversion', Number.isFinite(ymin) && Math.abs(yavg - ymin) < 40, `YAVG=${yavg} YMIN=${ymin}`)

  const badExt = await call('export_project', {
    mode: 'video', codec: 'HEVC 10-bit HDR', outputPath: path.join(OUT, 'hdr.mp4'),
    range: { startFrame: 0, endFrame: 15 }, wait: true
  })
  check('HDR refuses MPEG-4 extension', badExt.isError && /mov|QuickTime/i.test(badExt.text) && /HEVC|HDR/i.test(badExt.text), badExt.text.slice(0, 400))
  check('no .mp4 file written', !fs.existsSync(path.join(OUT, 'hdr.mp4')))

  await callOk('remove_clips', { clipIds: [white.clipId] })
  await callOk('organize_media', { deletes: [matteId] })
  const tlHdrUndo = await waitState('HDR fixture removed', baselineOk)
  check('timeline back to baseline after HDR probe', baselineOk(tlHdrUndo), summary(tlHdrUndo))

  // --------------------------------------------------------------- 7. FCPXML
  console.log('\n- 7. FCPXML version picker -')
  const readHead = (p) => fs.readFileSync(p, 'utf8').slice(0, 800)
  const f110 = path.join(OUT, 'probe-110.fcpxml')
  const f114 = path.join(OUT, 'probe-114.fcpxml')
  const fDefault = path.join(OUT, 'probe-default.fcpxml')
  for (const p of [f110, f114, fDefault]) fs.rmSync(p, { force: true })
  const e110 = await call('export_project', { mode: 'fcpxml', fcpxmlVersion: '1.10', outputPath: f110, wait: true })
  const e114 = await call('export_project', { mode: 'fcpxml', fcpxmlVersion: '1.14', outputPath: f114, wait: true })
  const eDefault = await call('export_project', { mode: 'fcpxml', outputPath: fDefault, wait: true })
  check('1.10 export completes', !e110.isError && e110.payload?.status === 'completed', e110.text.slice(0, 400))
  check('1.14 export completes', !e114.isError && e114.payload?.status === 'completed', e114.text.slice(0, 400))
  if (fs.existsSync(f110) && fs.existsSync(f114)) {
    exported.push(f110, f114)
    check('document carries version="1.10"', /<fcpxml[^>]*version="1\.10"/.test(readHead(f110)), readHead(f110).slice(0, 260))
    check('document carries version="1.14"', /<fcpxml[^>]*version="1\.14"/.test(readHead(f114)), readHead(f114).slice(0, 260))
  }
  check('omitted version defaults to 1.10', !eDefault.isError && fs.existsSync(fDefault) && /<fcpxml[^>]*version="1\.10"/.test(readHead(fDefault)), readHead(fDefault).slice(0, 260))
  if (fs.existsSync(fDefault)) exported.push(fDefault)
  const badVersion = await call('export_project', { mode: 'fcpxml', fcpxmlVersion: '1.9', outputPath: path.join(OUT, 'bad.fcpxml') })
  check('invalid version is rejected', badVersion.isError && /1\.9|fcpxmlVersion|expected/i.test(badVersion.text), badVersion.text.slice(0, 300))

  // --------------------------------------------------------- 8. export sheet
  console.log('\n- 8. Export sheet shows the new choices -')
  const dlg = await exportDialogProbe()
  check('Export sheet opens', !!dlg.base, JSON.stringify(dlg).slice(0, 400))
  check('codec list includes HEVC 10-bit HDR', dlg.base?.codecs.includes('HEVC 10-bit HDR'), JSON.stringify(dlg.base?.codecs))
  check('sheet offers all three destinations', JSON.stringify(dlg.base?.dest.map((d) => d.label)) === JSON.stringify(['Video', 'Timeline', 'Palmier Project']), JSON.stringify(dlg.base?.dest))
  check('FCPXML version select offers 1.10-1.14',
    JSON.stringify(dlg.versions?.selects?.[1]?.options) === JSON.stringify(['1.10', '1.11', '1.12', '1.13', '1.14']),
    JSON.stringify(dlg.versions?.selects))
  check('default pick is 1.10', dlg.versions?.selects?.[1]?.value === '1.10', dlg.versions?.selects?.[1]?.value)
  check('compatibility note follows the pick', /Resolve 18\+/.test(dlg.versions?.note ?? '') && /Final Cut Pro 12\+/.test(dlg.note14 ?? ''), `${dlg.versions?.note} | ${dlg.note14}`)

} catch (e) {
  console.error('\nERROR', e?.stack ?? e)
  failures++
} finally {
  try {
    await cleanup()
  } catch (e) {
    console.error('\nCLEANUP ERROR', e?.stack ?? e)
    failures++
  }
  if (ed) ed.close()
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
process.exit(failures === 0 ? 0 : 1)
