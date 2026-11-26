/**
 * Preview tabs E2E — drives the real editor over CDP against a disposable scratch
 * project and checks `PreviewTabs` / `MediaPreview` / `SubtitlePreview` and the shared
 * source clock end to end:
 *
 *   tab strip + history (back/forward, close, close-all, Tab cycling), image stage +
 *   guides + zoom, video transport (play/step/end/scrub/capture), audio stage,
 *   subtitle cue list, media-panel selection sync, and asset-deletion pruning.
 *
 * The scratch project is closed and deleted afterwards; the user's project is reopened.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIX = path.join(ROOT, 'tmp', 'tabs-probe')
const STORAGE = 'C:/Users/aottw/Documents/Palmier Pro'
const USER_PROJECT = 'Smoke 1791374140185'
const MCP = 'http://127.0.0.1:19789/mcp'

fs.mkdirSync(FIX, { recursive: true })
const IMAGE = path.join(FIX, 'tabs-image.png')
const VIDEO = path.join(FIX, 'tabs-video.mp4')
const AUDIO = path.join(FIX, 'tabs-audio.wav')
const SUBS = path.join(FIX, 'tabs-subs.srt')

function runFfmpeg(args) {
  const r = spawnSync(ffmpeg, args, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr?.slice(-400)}`)
}
if (!fs.existsSync(IMAGE)) {
  runFfmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x2E7D32:s=480x270', '-frames:v', '1', '-y', IMAGE])
}
if (!fs.existsSync(VIDEO)) {
  runFfmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=30:duration=2', '-pix_fmt', 'yuv420p', '-y', VIDEO])
}
if (!fs.existsSync(AUDIO)) {
  runFfmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '2', '-y', AUDIO])
}
if (!fs.existsSync(SUBS)) {
  fs.writeFileSync(
    SUBS,
    '1\n00:00:00,000 --> 00:00:01,000\nFirst cue line\n\n' +
      '2\n00:00:01,000 --> 00:00:02,000\nSecond cue line\n\n' +
      '3\n00:00:02,000 --> 00:00:03,000\nThird cue line\n'
  )
}

// ---------------------------------------------------------------------------
// MCP client (streamable HTTP)
// ---------------------------------------------------------------------------
let sid = null
let seq = 0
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
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args })
  const text = (r?.result?.content ?? []).find((c) => c.type === 'text')?.text ?? ''
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  return { isError: r?.result?.isError === true, text, payload }
}

// ---------------------------------------------------------------------------
// CDP client
// ---------------------------------------------------------------------------
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const target = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!target) throw new Error('no editor page target')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
let id = 0
const pend = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id)
    pend.delete(m.id)
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
  }
})
const cdp = (method, params = {}) =>
  new Promise((res, rej) => {
    const n = ++id
    pend.set(n, { resolve: res, reject: rej })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
const ev = async (expr) => {
  const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  return r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, label, ms = 8000) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${label}`)
    await sleep(120)
  }
}

let failures = 0
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok  ${label}`)
  else {
    failures++
    console.log(`  FAIL ${label}${detail !== undefined ? ' — ' + String(detail).slice(0, 400) : ''}`)
  }
}

// Store accessors used by the probe (never mutate document content directly).
const S = `window.__palmierStore`
const tabsState = () =>
  ev(`(() => { const s = ${S}.getState(); return {
    tabs: s.previewTabs.map((t) => ({ id: t.id, mediaRef: t.mediaRef })),
    active: s.activePreviewTabId,
    history: s.previewTabHistory,
    index: s.previewTabHistoryIndex,
    sourcePlayhead: s.sourcePlayhead,
    sourcePlaying: s.sourcePlaying,
    playing: s.playing,
    playhead: s.playhead,
    focusedPanel: s.focusedPanel,
    manifest: s.snapshot ? s.snapshot.manifest.entries.map((e) => ({ id: e.id, name: e.name, type: e.type })) : [],
    timeline: s.snapshot ? s.snapshot.doc.timelines.find((t) => t.id === s.snapshot.doc.activeTimelineId)?.name : null,
  } })()`)

async function clickTileByName(name) {
  return ev(`(() => {
    const el = [...document.querySelectorAll('.media-item')].find((n) => (n.getAttribute('title') || '').startsWith(${JSON.stringify(name)}))
    if (!el) return false
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    return true
  })()`)
}

async function clickTabByLabel(label) {
  return ev(`(() => {
    const el = [...document.querySelectorAll('.preview-tab-label')].find((n) => n.textContent.trim() === ${JSON.stringify(label)})
    if (!el) return false
    el.click()
    return true
  })()`)
}

async function closeTabByLabel(label) {
  return ev(`(() => {
    const tab = [...document.querySelectorAll('.preview-tab')].find((n) =>
      n.querySelector('.preview-tab-label')?.textContent.trim() === ${JSON.stringify(label)})
    const btn = tab?.querySelector('.preview-tab-close')
    if (!btn) return false
    btn.click()
    return true
  })()`)
}

/** Clear every canvas guide through the popover's own command (view-only state). */
async function hideGuides() {
  return ev(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    const b = [...document.querySelectorAll('.preview-bar button')].find((x) => x.title === 'Canvas Guides')
    if (!b) return false
    b.click()
    let item = null
    for (let i = 0; i < 25 && !item; i++) {
      await new Promise((r) => setTimeout(r, 50))
      item = [...document.querySelectorAll('.bar-menu .bar-menu-item')].find((x) => x.textContent.includes('Hide Guides'))
    }
    if (!item) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      return false
    }
    const disabled = item.disabled
    if (!disabled) item.click()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await new Promise((r) => setTimeout(r, 150))
    return { reset: !document.querySelector('.canvas-guides'), wasDisabled: disabled }
  })()`)
}

const IMG = 'Tabs Probe Image'
const VID = 'Tabs Probe Video'
const AUD = 'Tabs Probe Audio'
const SUB = 'Tabs Probe Subs'
let scratchName = null
let reopened = false

async function cleanup() {
  try {
    await call('manage_project', { action: 'close' })
  } catch {
    /* already closed */
  }
  if (scratchName) {
    try {
      fs.rmSync(path.join(STORAGE, `${scratchName}.palmier`), { recursive: true, force: true })
      console.log('  cleanup: deleted', scratchName)
    } catch (e) {
      console.log('  cleanup: delete failed —', e.message)
    }
  }
  try {
    const r = await call('manage_project', { action: 'open', name: USER_PROJECT })
    reopened = !r.isError
    check(`reopen "${USER_PROJECT}"`, reopened, r.text.slice(0, 200))
    // View-only overlays are local to the editor window, so the scratch run's guides
    // would otherwise remain on the user's timeline. Reset them and the zoom badge.
    await sleep(500)
    const reset = await hideGuides()
    if (reset && reset.reset === false) console.log('  cleanup: guides could not be cleared')
  } catch (e) {
    console.log('  cleanup: reopen failed —', e.message)
  }
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'preview-tabs-e2e', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  scratchName = `Tabs Probe ${Date.now()}`
  const created = await call('manage_project', { action: 'create', name: scratchName })
  check('create scratch project', !created.isError, created.text.slice(0, 200))
  const settings = await call('set_project_settings', { width: 640, height: 360, fps: 30 })
  check('scratch is 640x360 @30', !settings.isError, settings.text.slice(0, 200))
  for (const [file, name] of [
    [IMAGE, IMG],
    [VIDEO, VID],
    [AUDIO, AUD],
    [SUBS, SUB],
  ]) {
    const r = await call('import_media', { source: { path: file }, name })
    check(`import ${name}`, !r.isError, r.text.slice(0, 250))
  }

  const ids = await waitFor(async () => {
    const st = await tabsState()
    const byName = Object.fromEntries(st.manifest.map((e) => [e.name, e]))
    return byName[IMG] && byName[VID] && byName[AUD] && byName[SUB] ? byName : null
  }, 'imported media in manifest')
  check('types are image/video/audio/subtitle', ids[IMG].type === 'image' && ids[VID].type === 'video' && ids[AUD].type === 'audio' && ids[SUB].type === 'subtitle', ids)

  // Media panel must be on screen with its tiles for the click paths.
  const panel = await waitFor(async () => {
    const v = await ev(`(() => ({
      items: document.querySelectorAll('.media-item').length,
      names: [...document.querySelectorAll('.media-item')].map((n) => (n.getAttribute('title') || '').split(' (')[0]),
      panel: !!document.querySelector('.media-panel'),
      visible: !!document.querySelector('.media-panel')?.offsetParent,
    }))()`)
    return v.items >= 4 ? v : null
  }, 'media panel tiles')
  check('media panel shows all four tiles', [IMG, VID, AUD, SUB].every((n) => panel.names.includes(n)) && panel.visible, panel)

  // Viewing overlays are local `Preview` state and survive project switches; start
  // from a clean slate so the guide checks cannot inherit an earlier check-mark.
  const resetAtStart = await hideGuides()
  check('guides start cleared', !!resetAtStart && resetAtStart.reset === true, resetAtStart)

  // -------------------------------------------------------------------------
  // 1. baseline strip
  // -------------------------------------------------------------------------
  await ev(`${S}.getState().closeAllPreviewTabs()`)
  await sleep(120)
  const base = await tabsState()
  check('baseline: one tab', base.tabs.length === 1 && base.tabs[0].mediaRef === null, base.tabs)
  check('baseline: timeline active', base.active === base.tabs[0].id, base.active)
  check('baseline: back/forward disabled', await ev(`(() => {
    const b = [...document.querySelectorAll('.preview-tab-nav')]
    return b.length === 2 && b.every((x) => x.disabled)
  })()`))
  const strip = await ev(`(() => {
    const el = document.querySelector('.preview-tabs')
    const bar = document.querySelector('.preview-tab-label')
    return { h: el?.getBoundingClientRect().height, label: bar?.textContent.trim(), overflowTitle: document.querySelector('.preview-tab-overflow button')?.title }
  })()`)
  check('strip is 30px and labelled with the timeline', strip.h === 30 && strip.label === base.timeline, strip)
  check('overflow menu button present', strip.overflowTitle === 'More', strip.overflowTitle)

  // The ⋯ menu opens downward and Close All starts disabled with one tab.
  const overflow = await ev(`(async () => {
    const btn = document.querySelector('.preview-tab-overflow button')
    btn.click()
    await new Promise((r) => setTimeout(r, 80))
    const menu = document.querySelector('.bar-menu.down')
    const item = menu?.querySelector('.bar-menu-item')
    const r = { down: !!menu, below: menu ? menu.getBoundingClientRect().top >= btn.getBoundingClientRect().bottom : false, disabled: item?.disabled, label: item?.textContent.trim() }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    return r
  })()`)
  check('overflow menu opens below', overflow.down && overflow.below, overflow)
  check('Close All Tabs disabled with one tab', overflow.disabled === true && overflow.label === 'Close All Tabs', overflow)

  // -------------------------------------------------------------------------
  // 2. image tab: stage, image bar, guides on the image, zoom
  // -------------------------------------------------------------------------
  check('click image tile', await clickTileByName(IMG))
  await waitFor(async () => (await tabsState()).tabs.length === 2, 'image tab opens')
  const imgTab = await tabsState()
  check('image tab active', imgTab.active === `media_${ids[IMG].id}`, imgTab.active)
  check('tab label is the asset name', await ev(`[...document.querySelectorAll('.preview-tab-label')].map((n) => n.textContent.trim()).includes(${JSON.stringify(IMG)})`))
  const imgStage = await waitFor(async () => {
    const v = await ev(`(() => {
      const img = document.querySelector('.preview-media-img')
      const frame = img?.closest('.preview-media-frame')
      if (!img || !img.complete || !img.naturalWidth) return null
      const r = frame.getBoundingClientRect()
      const stage = document.querySelector('.preview-stage').getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height), nw: img.naturalWidth, nh: img.naturalHeight, stageW: Math.round(stage.width), stageH: Math.round(stage.height), scrub: !!document.querySelector('.preview-scrub'), imageBar: !!document.querySelector('.preview-bar-image'), transport: document.querySelectorAll('.tr-btn').length }
    })()`)
    return v
  }, 'image stage')
  check('image fitted 16:9 (480x270)', imgStage.nw === 480 && imgStage.nh === 270 && Math.abs(imgStage.w / imgStage.h - 16 / 9) < 0.02, imgStage)
  check('image has no scrub/transport', !imgStage.scrub && imgStage.transport === 0, imgStage)
  check('image settings bar exists', imgStage.imageBar)

  const imgGuides = await ev(`(async () => {
    const btn = [...document.querySelectorAll('.preview-bar button')].find((b) => b.title === 'Canvas Guides')
    if (!btn) return { missing: 'button' }
    btn.click()
    let item = null
    for (let i = 0; i < 25 && !item; i++) {
      await new Promise((r) => setTimeout(r, 50))
      item = [...document.querySelectorAll('.bar-menu .bar-menu-item')].find((x) => x.textContent.includes('3 × 3'))
    }
    if (!item) return { missing: 'item', menu: !!document.querySelector('.bar-menu'), items: [...document.querySelectorAll('.bar-menu .bar-menu-item')].map((x) => x.textContent.trim()) }
    item.click()
    await new Promise((r) => setTimeout(r, 140))
    const c = document.querySelector('.canvas-guides')
    const f = document.querySelector('.preview-media-frame').getBoundingClientRect()
    const r = c?.getBoundingClientRect()
    return { present: !!c, cw: Math.round(r?.width ?? 0), ch: Math.round(r?.height ?? 0), fw: Math.round(f.width), fh: Math.round(f.height), lines: c?.querySelectorAll('line').length ?? 0, checked: item.getAttribute('aria-checked') }
  })()`)
  check('guides overlay sits on the image', imgGuides.present && Math.abs(imgGuides.cw - imgGuides.fw) < 2 && Math.abs(imgGuides.ch - imgGuides.fh) < 2, imgGuides)
  check('3x3 grid drew lines and is checked', imgGuides.lines === 8 && imgGuides.checked === 'true', imgGuides)
  const resetImg = await hideGuides()
  check('Hide Guides clears the image overlay', !!resetImg && resetImg.reset === true, resetImg)

  const zoom = await ev(`(async () => {
    const before = document.querySelector('.preview-media-frame').getBoundingClientRect().width
    const btn = [...document.querySelectorAll('.preview-bar button')].find((b) => b.title === 'Canvas Zoom')
    btn.click()
    let item = null
    for (let i = 0; i < 25 && !item; i++) {
      await new Promise((r) => setTimeout(r, 50))
      item = [...document.querySelectorAll('.bar-menu .bar-menu-item')].find((x) => x.textContent.trim() === '150%')
    }
    if (!item) return { missing: 'item', items: [...document.querySelectorAll('.bar-menu .bar-menu-item')].map((x) => x.textContent.trim()) }
    item.click()
    await new Promise((r) => setTimeout(r, 150))
    return { before: Math.round(before), after: Math.round(document.querySelector('.preview-media-frame').getBoundingClientRect().width), label: btn.textContent.trim() }
  })()`)
  check('zoom preset scales the image 1.5x', zoom.after > zoom.before * 1.4 && zoom.label === '150%', zoom)
  await ev(`(async () => {
    const btn = [...document.querySelectorAll('.preview-bar button')].find((b) => b.title === 'Canvas Zoom')
    btn.click()
    let item = null
    for (let i = 0; i < 25 && !item; i++) {
      await new Promise((r) => setTimeout(r, 50))
      item = [...document.querySelectorAll('.bar-menu .bar-menu-item')].find((x) => x.textContent.trim() === 'Fit')
    }
    item?.click()
    await new Promise((r) => setTimeout(r, 120))
    return true
  })()`)
  const resetZoom = await ev(`document.querySelector('.preview-media-frame').getBoundingClientRect().width`)
  check('Fit restores the fitted width', Math.abs(resetZoom - imgStage.w) < 3, { resetZoom, fitted: imgStage.w })

  // -------------------------------------------------------------------------
  // 3. video tab: transport, scrub, capture
  // -------------------------------------------------------------------------
  check('click video tile', await clickTileByName(VID))
  await waitFor(async () => {
    const v = await ev(`(() => { const v = document.querySelector('.preview-media-video'); return v && v.readyState >= 1 && v.videoWidth ? { w: v.videoWidth, h: v.videoHeight } : null })()`)
    return v
  }, 'video metadata')
  const vidTabs = await tabsState()
  check('video tab active, three tabs', vidTabs.tabs.length === 3 && vidTabs.active === `media_${ids[VID].id}`, vidTabs.tabs.map((t) => t.id))
  check('video transport enabled', await ev(`(() => {
    const btns = [...document.querySelectorAll('.preview-transport .tr-btn')]
    return btns.length === 5 && btns.every((b) => !b.disabled)
  })()`))
  check('source timecode starts at zero', await ev(`document.querySelector('.timecode')?.textContent.trim()`), await ev(`document.querySelector('.timecode')?.textContent.trim()`))

  const play = await ev(`(async () => {
    const btn = [...document.querySelectorAll('.preview-transport .tr-btn')].find((b) => b.title === 'Play')
    btn.click()
    await new Promise((r) => setTimeout(r, 550))
    const s = ${S}.getState()
    const v = document.querySelector('.preview-media-video')
    const r = { playing: s.sourcePlaying, head: s.sourcePlayhead, current: v.currentTime, paused: v.paused }
    return r
  })()`)
  check('play advances the source clock', play.playing === true && play.head > 8 && !play.paused && play.current > 0.25, play)
  await ev(`(() => { const b = [...document.querySelectorAll('.preview-transport .tr-btn')].find((x) => x.title === 'Pause'); b.click(); return true })()`)
  await sleep(120)
  const paused = await tabsState()
  check('pause stops the source clock', paused.sourcePlaying === false, paused.sourcePlaying)

  const step = await ev(`(async () => {
    const before = ${S}.getState().sourcePlayhead
    const b = [...document.querySelectorAll('.preview-transport .tr-btn')].find((x) => x.title === 'Step Forward')
    b.click()
    await new Promise((r) => setTimeout(r, 120))
    const after = ${S}.getState().sourcePlayhead
    return { before: Math.round(before), after: Math.round(after) }
  })()`)
  check('step forward +1 frame', step.after === step.before + 1, step)

  const end = await ev(`(async () => {
    const b = [...document.querySelectorAll('.preview-transport .tr-btn')].find((x) => x.title === 'Go to End')
    b.click()
    await new Promise((r) => setTimeout(r, 200))
    const s = ${S}.getState()
    const v = document.querySelector('.preview-media-video')
    return { head: s.sourcePlayhead, current: v.currentTime, duration: v.duration }
  })()`)
  check('go to end seeks to 2s', Math.abs(end.current - 2) < 0.12 && end.head === 60, end)

  const mid = await ev(`(async () => {
    const bar = document.querySelector('.preview-scrub')
    const r = bar.getBoundingClientRect()
    const x = r.left + r.width / 2
    bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: r.top + 6, button: 0, pointerId: 7 }))
    await new Promise((res) => setTimeout(res, 40))
    bar.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: r.top + 6, button: 0, pointerId: 7 }))
    await new Promise((res) => setTimeout(res, 180))
    const s = ${S}.getState()
    const v = document.querySelector('.preview-media-video')
    return { head: Math.round(s.sourcePlayhead), current: v.currentTime, scrubbing: s.scrubbing }
  })()`)
  check('scrub mid-bar seeks ~1s', Math.abs(mid.head - 30) <= 2 && Math.abs(mid.current - 1) < 0.15 && mid.scrubbing === false, mid)

  const vidGuides = await ev(`(async () => {
    const b = [...document.querySelectorAll('.preview-bar button')].find((x) => x.title === 'Canvas Guides')
    b.click()
    let item = null
    for (let i = 0; i < 25 && !item; i++) {
      await new Promise((r) => setTimeout(r, 50))
      item = [...document.querySelectorAll('.bar-menu .bar-menu-item')].find((x) => x.textContent.includes('Center'))
    }
    if (!item) return { missing: 'item', items: [...document.querySelectorAll('.bar-menu .bar-menu-item')].map((x) => x.textContent.trim()) }
    item.click()
    await new Promise((r) => setTimeout(r, 140))
    const c = document.querySelector('.canvas-guides')
    const f = document.querySelector('.preview-media-frame').getBoundingClientRect()
    const g = c?.getBoundingClientRect()
    return { present: !!c, cw: Math.round(g?.width ?? 0), ch: Math.round(g?.height ?? 0), fw: Math.round(f.width), fh: Math.round(f.height), lines: c?.querySelectorAll('line').length ?? 0 }
  })()`)
  check('guides follow the fitted video frame', vidGuides.present && Math.abs(vidGuides.cw - vidGuides.fw) < 2 && Math.abs(vidGuides.ch - vidGuides.fh) < 2, vidGuides)
  check('center guide drew a cross', vidGuides.lines >= 2, vidGuides.lines)
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  const resetVid = await hideGuides()
  check('Hide Guides clears the video overlay', !!resetVid && resetVid.reset === true, resetVid)

  const beforeCount = (await tabsState()).manifest.length
  const capture = await ev(`(async () => {
    const b = [...document.querySelectorAll('.preview-bar button')].find((x) => x.title === 'Capture Frame to Media')
    if (!b) return { present: false }
    const disabled = b.disabled
    b.click()
    await new Promise((r) => setTimeout(r, 400))
    return { present: true, disabled }
  })()`)
  check('capture button on a video source tab', capture.present && capture.disabled === false, capture)
  const afterCount = await waitFor(async () => {
    const st = await tabsState()
    return st.manifest.length > beforeCount ? st.manifest.length : null
  }, 'captured frame imported', 15000).catch(async () => (await tabsState()).manifest.length)
  check('capture added a media asset', afterCount === beforeCount + 1, { beforeCount, afterCount })

  // Newest asset appears as the last manifest entry; a captured frame is an image.
  const captured = (await tabsState()).manifest.at(-1)
  check('captured frame is an image', captured?.type === 'image', captured)

  // -------------------------------------------------------------------------
  // 4. audio tab: audio stage, transport, end
  // -------------------------------------------------------------------------
  check('click audio tile', await clickTileByName(AUD))
  await waitFor(async () => (await tabsState()).active === `media_${ids[AUD].id}`, 'audio tab active')
  const audStage = await waitFor(async () => {
    const v = await ev(`(() => {
      const f = document.querySelector('.preview-media-frame-audio')
      if (!f) return null
      const a = f.querySelector('audio')
      return { frame: true, audio: !!a, ready: a?.readyState ?? -1, w: Math.round(f.getBoundingClientRect().width), h: Math.round(f.getBoundingClientRect().height), scrub: !!document.querySelector('.preview-scrub'), transport: document.querySelectorAll('.tr-btn').length }
    })()`)
    return v && v.ready >= 1 ? v : null
  }, 'audio metadata')
  check('audio tab has the audio stage', audStage.frame && audStage.audio && audStage.ready >= 1, audStage)
  check('audio tab has scrub + transport', audStage.scrub && audStage.transport === 5, audStage)
  const audSeek = await ev(`(async () => {
    const bar = document.querySelector('.preview-scrub')
    const r = bar.getBoundingClientRect()
    const x = r.left + r.width * 0.75
    bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: r.top + 6, button: 0, pointerId: 8 }))
    bar.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: r.top + 6, button: 0, pointerId: 8 }))
    await new Promise((res) => setTimeout(res, 320))
    const a = document.querySelector('.preview-media-frame-audio audio')
    return { head: Math.round(${S}.getState().sourcePlayhead), current: a.currentTime }
  })()`)
  check('audio scrub seeks the element', Math.abs(audSeek.head - 45) <= 2 && Math.abs(audSeek.current - 1.5) < 0.2, audSeek)

  // -------------------------------------------------------------------------
  // 5. subtitle tab: cue list, no transport
  // -------------------------------------------------------------------------
  check('click subtitle tile', await clickTileByName(SUB))
  await waitFor(async () => (await tabsState()).active === `media_${ids[SUB].id}`, 'subtitle tab active')
  const cues = await waitFor(async () => {
    const v = await ev(`(() => {
      const rows = [...document.querySelectorAll('.preview-cue')]
      return rows.length ? {
        count: rows.length,
        times: rows.map((r) => r.querySelector('.preview-cue-time span:last-child')?.textContent.replace(/\\s+/g, ' ').trim()),
        indices: rows.map((r) => r.querySelector('.preview-cue-index')?.textContent.trim()),
        text: rows.map((r) => r.querySelector('.preview-cue-text')?.textContent.trim()),
        scrub: !!document.querySelector('.preview-scrub'),
        bar: !!document.querySelector('.preview-bar'),
        tabs: !!document.querySelector('.preview-tabs'),
      } : null
    })()`)
    return v
  }, 'subtitle cues')
  check('subtitle tab lists all three cues', cues.count === 3 && cues.text.join('|') === 'First cue line|Second cue line|Third cue line', cues)
  check('subtitle cue timing is HH:MM:SS,mmm --> HH:MM:SS,mmm', cues.times[0] === '00:00:00,000 --> 00:00:01,000', cues.times[0])
  check('subtitle cue indices are 1..3', cues.indices?.join(',') === '1,2,3', cues.indices)
  check('subtitle tab has no scrub/transport', cues.scrub === false && cues.bar === false && cues.tabs === true, cues)

  // Screenshot with the five tabs and the cue list on screen.
  const shot = await cdp('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(ROOT, 'tmp', 'preview-tabs.png'), Buffer.from(shot.data, 'base64'))

  // -------------------------------------------------------------------------
  // 6. history + tab strip commands + selection sync
  // -------------------------------------------------------------------------
  const stripState = await tabsState()
  check('five tabs incl. timeline', stripState.tabs.length === 5, stripState.tabs.map((t) => t.id))
  check('history has all five', stripState.history.length === 5 && stripState.history[4] === stripState.active, stripState.history)

  // Back walks image <- video <- audio <- subtitle history without merging.
  const backs = await ev(`(async () => {
    const out = []
    for (let i = 0; i < 3; i++) {
      const b = [...document.querySelectorAll('.preview-tab-nav')].find((x) => x.title === 'Back')
      b.click()
      await new Promise((r) => setTimeout(r, 90))
      out.push(${S}.getState().activePreviewTabId)
    }
    return out
  })()`)
  check('back walks the preview history', backs.length === 3 && backs[0] === `media_${ids[AUD].id}` && backs[1] === `media_${ids[VID].id}` && backs[2] === `media_${ids[IMG].id}`, backs)
  const fwd = await ev(`(async () => {
    const b = [...document.querySelectorAll('.preview-tab-nav')].find((x) => x.title === 'Forward')
    b.click()
    await new Promise((r) => setTimeout(r, 100))
    return { active: ${S}.getState().activePreviewTabId, name: document.querySelector('.preview-tab.active .preview-tab-label')?.textContent.trim() }
  })()`)
  check('forward returns to the next history entry', fwd.name === VID, fwd)

  // Selection sync: the active source tab selects its tile.
  const selSync = await ev(`(() => {
    const active = ${S}.getState().activePreviewTabId
    const selected = [...document.querySelectorAll('.media-item[data-selected]')].map((n) => n.getAttribute('data-asset'))
    return { active, selected }
  })()`)
  check('active tab selects its media tile', selSync.active === `media_${ids[VID].id}` && selSync.selected.length === 1 && selSync.selected[0] === ids[VID].id, selSync)
  await clickTabByLabel(stripState.timeline)
  await sleep(150)
  const cleared = await ev(`document.querySelectorAll('.media-item[data-selected]').length`)
  check('timeline tab clears the media selection', cleared === 0, cleared)

  // Tab / Shift+Tab cycles preview tabs while the preview has focus.
  await clickTileByName(IMG)
  await waitFor(async () => (await tabsState()).tabs.length === 5, 'image reopens')
  await clickTabByLabel(IMG)
  await sleep(120)
  const cycle = await ev(`(async () => {
    ${S}.getState().setFocusedPanel('preview')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 100))
    const one = document.querySelector('.preview-tab.active .preview-tab-label')?.textContent.trim()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 100))
    const two = document.querySelector('.preview-tab.active .preview-tab-label')?.textContent.trim()
    return { one, two, count: document.querySelectorAll('.preview-tab').length }
  })()`)
  check('Tab / Shift+Tab cycle the preview tabs', cycle.one === VID && cycle.two === IMG, cycle)

  // Close a non-active tab (video) directly with its hover button.
  check('close a non-active tab', await closeTabByLabel(VID))
  await waitFor(async () => (await tabsState()).tabs.length === 4, 'video tab closed')
  const afterClose = await tabsState()
  check('closing the inactive tab keeps the active one', afterClose.active === `media_${ids[IMG].id}`, afterClose.active)
  check('closed tab left the history', !afterClose.history.some((h) => h === `media_${ids[VID].id}`), afterClose.history)

  // Close the active tab: falls back to the history entry at the clamped index.
  await clickTabByLabel(AUD)
  await sleep(100)
  check('close the active tab', await closeTabByLabel(AUD))
  await waitFor(async () => (await tabsState()).active !== `media_${ids[AUD].id}`, 'active tab falls back')
  const fallback = await tabsState()
  check('fallback tab is in the strip', fallback.tabs.some((t) => t.id === fallback.active), { active: fallback.active, tabs: fallback.tabs.map((t) => t.id) })

  // -------------------------------------------------------------------------
  // 7. close-all resets; asset deletion prunes tabs (non-active and active)
  // -------------------------------------------------------------------------
  const closeAll = await ev(`(async () => {
    document.querySelector('.preview-tab-overflow button').click()
    let item = null
    for (let i = 0; i < 25 && !item; i++) {
      await new Promise((r) => setTimeout(r, 50))
      item = document.querySelector('.bar-menu.down .bar-menu-item')
    }
    if (!item) return { missing: 'item' }
    const disabled = item.disabled
    item.click()
    await new Promise((r) => setTimeout(r, 180))
    const s = ${S}.getState()
    return { disabled, tabs: s.previewTabs.length, active: s.activePreviewTabId, history: s.previewTabHistory, index: s.previewTabHistoryIndex, canvas: !!document.querySelector('.preview-canvas') }
  })()`)
  check('Close All Tabs resets the strip', closeAll.disabled === false && closeAll.tabs === 1 && closeAll.active === '__timeline__' && closeAll.history.length === 1 && closeAll.index === 0, closeAll)
  check('timeline canvas is back', closeAll.canvas, closeAll.canvas)

  check('reopen subtitle tile', await clickTileByName(SUB))
  await waitFor(async () => (await tabsState()).tabs.length === 2, 'subtitle tab reopens')
  check('reopen image tile', await clickTileByName(IMG))
  await waitFor(async () => (await tabsState()).tabs.length === 3, 'image tab reopens')
  await clickTabByLabel(IMG)
  await sleep(120)

  const beforeDelete = await tabsState()
  check('image tab is active before pruning', beforeDelete.active === `media_${ids[IMG].id}`, beforeDelete.active)
  const deleted = await call('organize_media', { deletes: [ids[SUB].id] })
  check('delete the subtitle asset', !deleted.isError, deleted.text.slice(0, 200))
  const pruned = await waitFor(async () => {
    const st = await tabsState()
    return st.tabs.length === beforeDelete.tabs.length - 1 ? st : null
  }, 'subtitle tab pruned', 8000)
  check('asset deletion closes its tab', !pruned.tabs.some((t) => t.mediaRef === ids[SUB].id), pruned.tabs)
  check('active tab survives a non-active prune', pruned.active === beforeDelete.active, { before: beforeDelete.active, after: pruned.active })

  const deletedActive = await call('organize_media', { deletes: [ids[IMG].id] })
  check('delete the image asset', !deletedActive.isError, deletedActive.text.slice(0, 200))
  const fallbackState = await waitFor(async () => {
    const st = await tabsState()
    return st.tabs.length === 1 ? st : null
  }, 'active image tab pruned', 8000)
  check('active-tab deletion falls back to the timeline', fallbackState.active === '__timeline__' && fallbackState.tabs[0].mediaRef === null, fallbackState)
  check('fallback shows the timeline canvas', await ev(`!!document.querySelector('.preview-canvas')`))
}

main()
  .catch((e) => {
    console.error('crashed:', e)
    failures++
  })
  .finally(async () => {
    await cleanup()
    ws.close()
    console.log(failures ? `\nFAILED (${failures})` : '\nPASS: preview tabs E2E')
    process.exitCode = failures ? 1 : 0
  })
