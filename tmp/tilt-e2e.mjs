/**
 * True projective text tilt e2e (live app).
 *
 * 1. Scratch 640x360 project with a red-backed text layer tilted on Y and X plus a Z
 *    rotation, so a cosine squash and a real perspective warp look different.
 * 2. Select it through the preview hit test (the projected quad, not the old box),
 *    read the overlay polygon, and prove the left/right edge heights differ.
 * 3. capture_frame vs an exported video frame: SSIM/PSNR must stay high, which is only
 *    possible if the preview and the pre-warped export raster share one geometry.
 * 4. Segment the red background out of the capture and compare the left/right edge
 *    heights against the same ratio measured from the DOM quad.
 */
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCP = 'http://127.0.0.1:19789/mcp'
const OUT = path.join(ROOT, 'tmp', 'tilt.mp4')
const STILL_EXPORT = path.join(ROOT, 'tmp', 'tilt-export-10.png')
const STILL_CAPTURE = path.join(ROOT, 'tmp', 'tilt-capture-10.png')
const CAPTURE_RAW = path.join(ROOT, 'tmp', 'tilt-capture-10.rgba')
const USER_PROJECT = 'Smoke 1791374140185'
const projectName = `Tilt Verify ${Date.now()}`

let sid = null
let seq = 0
let failures = 0

const check = (label, ok, detail) => {
  if (ok) console.log(`  \u2713 ${label}`)
  else {
    failures++
    console.log(`  \u2717 ${label}${detail !== undefined ? ` \u2014 ${String(detail).slice(0, 800)}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
  const content = r?.result?.content ?? []
  const text = content.find((c) => c.type === 'text')?.text ?? ''
  const isError = r?.result?.isError === true
  let payload = null
  try { payload = JSON.parse(text) } catch { /* not JSON */ }
  return { isError, text, payload }
}

function run(args) {
  return spawnSync(ffmpeg, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function score(a, b, filter) {
  const out = run(['-hide_banner', '-i', a, '-i', b, '-lavfi', filter, '-f', 'null', '-'])
  const log = `${out.stdout ?? ''}\n${out.stderr ?? ''}`
  const all = /All:([0-9.]+)/.exec(log) ?? /average:([0-9.]+)/.exec(log)
  return all ? Number(all[1]) : NaN
}

async function connectEditor() {
  const deadline = Date.now() + 30000
  let target = null
  while (Date.now() < deadline) {
    const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json()
    target = targets.find((t) => t.type === 'page' && /localhost:5174\/$/.test(t.url))
    if (target) break
    await sleep(500)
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
  const callCdp = (method, params = {}, timeoutMs = 15000) =>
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
      if (out?.exceptionDetails) throw new Error(out.exceptionDetails.text ?? 'evaluate failed')
      return out?.result?.value
    },
    close() { ws.close() }
  }
}

/** Point-in-polygon for the overlay tests (ray casting). */
function insidePolygon(poly, p) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y
    const xj = poly[j].x, yj = poly[j].y
    if ((yi > p.y) !== (yj > p.y) && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function rectPolygon(t) {
  const x = t.centerX - t.width / 2
  const y = t.centerY - t.height / 2
  const pts = [
    { x: x * 640, y: y * 360 },
    { x: (x + t.width) * 640, y: y * 360 },
    { x: (x + t.width) * 640, y: (y + t.height) * 360 },
    { x: x * 640, y: (y + t.height) * 360 }
  ]
  const rad = (t.rotation * Math.PI) / 180
  const c = Math.cos(rad), s = Math.sin(rad)
  const cx = t.centerX * 640, cy = t.centerY * 360
  return pts.map((p) => ({
    x: cx + (p.x - cx) * c - (p.y - cy) * s,
    y: cy + (p.x - cx) * s + (p.y - cy) * c
  }))
}

function edgeHeight(points, side) {
  // Average vertical edge length of the projected quad: TL-BL (left) / TR-BR (right).
  const [tl, tr, br, bl] = points
  const a = side === 'left' ? tl : tr
  const b = side === 'left' ? bl : br
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function redMaskStats(file) {
  const raw = path.join(ROOT, 'tmp', 'tilt-mask.rgba')
  run(['-v', 'error', '-i', file, '-vf', 'scale=640:360', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-y', raw])
  const buf = fs.readFileSync(raw)
  const w = 640, h = 360
  const columns = []
  for (let x = 0; x < w; x++) {
    let top = -1, bottom = -1
    for (let y = 0; y < h; y++) {
      const o = (y * w + x) * 4
      const r = buf[o], g = buf[o + 1], b = buf[o + 2], a = buf[o + 3]
      if (a > 128 && r > 140 && g < 90 && b < 90) {
        if (top < 0) top = y
        bottom = y
      }
    }
    if (top >= 0) columns.push({ x, top, bottom, height: bottom - top + 1 })
  }
  fs.rmSync(raw, { force: true })
  if (columns.length < 10) return null
  const minX = columns[0].x
  const maxX = columns[columns.length - 1].x
  const span = Math.max(1, maxX - minX)
  const band = (lo, hi) => {
    const sel = columns.filter((c) => c.x >= minX + span * lo && c.x <= minX + span * hi)
    if (!sel.length) return 0
    return sel.reduce((s, c) => s + c.height, 0) / sel.length
  }
  return { minX, maxX, left: band(0.1, 0.25), right: band(0.75, 0.9), count: columns.length }
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tilt-e2e', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  console.log('\n- 1. scratch project + tilted text -')
  const created = await call('manage_project', { action: 'create', name: projectName, fps: 30, aspectRatio: '16:9', quality: '720p' })
  check('create scratch project', !created.isError, created.text.slice(0, 300))
  const sized = await call('set_project_settings', { width: 640, height: 360 })
  check('set project 640x360', !sized.isError, sized.text.slice(0, 300))

  const added = await call('add_texts', {
    entries: [{
      startFrame: 0,
      endFrame: 60,
      content: 'PERSPECTIVE',
      transform: { x: 0.5, y: 0.5, rotation: 6, rotationX: 10, rotationY: 55 },
      style: {
        fontName: 'Helvetica',
        fontSize: 64,
        bold: true,
        alignment: 'center',
        color: '#FFFFFF',
        background: { enabled: true, color: '#E02020', opacity: 1, padding: { x: 24, y: 12 }, cornerRadius: 0 }
      }
    }]
  })
  check('add tilted text', !added.isError, added.text.slice(0, 400))
  const clipId = (added.payload?.clips ?? [])[0]?.clipId
  check('clip id returned', typeof clipId === 'string', added.text.slice(0, 400))

  const ed = await connectEditor()
  try {
    console.log('\n- 2. overlay quad and hit test -')
    await sleep(600)
    // Clear any selection, then click the projected quad's centre.
    await ed.eval(`window.__palmierStore.getState().select([])`)
    const centre = await ed.eval(`JSON.stringify((() => {
      const s = window.__palmierStore.getState()
      const tl = s.snapshot.doc.timelines.find((t) => t.id === s.activeTimelineId)
      const clip = tl.tracks.flatMap((t) => t.clips).find((c) => c.id === ${JSON.stringify(clipId)})
      const t = clip.transform
      const sc = document.querySelector('.tl-scroll')
      const cv = document.querySelector('.preview-stage canvas')
      const r = cv.getBoundingClientRect()
      return { cx: r.left + r.width * t.centerX, cy: r.top + r.height * t.centerY }
    })())`)
    const c = JSON.parse(centre)
    await ed.eval(`(() => {
      const el = document.querySelector('.pv-catcher')
      if (!el) return 'missing'
      const opts = { bubbles: true, cancelable: true, button: 0, clientX: ${c.cx}, clientY: ${c.cy}, pointerId: 1, pointerType: 'mouse' }
      el.dispatchEvent(new PointerEvent('pointerdown', opts))
      el.dispatchEvent(new PointerEvent('pointerup', opts))
      return 'ok'
    })()`)
    await sleep(500)
    const selected = await ed.eval(`JSON.stringify(window.__palmierStore.getState().selection)`)
    check('clicking the tilted text selects it', JSON.parse(selected).includes(clipId), selected)

    const quadJson = await ed.eval(`JSON.stringify((() => {
      const poly = document.querySelector('.pv-quad polygon')
      if (!poly) return null
      return poly.getAttribute('points').trim().split(/\\s+/).map((p) => {
        const [x, y] = p.split(',').map(Number)
        return { x, y }
      })
    })())`)
    const quad = quadJson ? JSON.parse(quadJson) : null
    check('overlay draws a projected quad', !!quad && quad.length === 4, quadJson)
    if (quad) {
      const left = edgeHeight(quad, 'left')
      const right = edgeHeight(quad, 'right')
      const ratio = right / left
      check('right edge is taller than the left (perspective)', ratio > 1.06, `left=${left.toFixed(1)} right=${right.toFixed(1)} ratio=${ratio.toFixed(3)}`)
      // A point inside the Z-rotated box but outside the projected quad proves the hit
      // test follows the projected quad rather than the old box: the perspective warp
      // shrinks the far side, so the box corners fall outside the visible text.
      const tf = JSON.parse(await ed.eval(`JSON.stringify((() => {
        const s = window.__palmierStore.getState()
        const tl = s.snapshot.doc.timelines.find((t) => t.id === s.activeTimelineId)
        const clip = tl.tracks.flatMap((t) => t.clips).find((c) => c.id === ${JSON.stringify(clipId)})
        return clip.transform
      })())`))
      const box = rectPolygon(tf)
      let probe = null
      for (let gy = 0; gy < 40 && !probe; gy++) {
        for (let gx = 0; gx < 40 && !probe; gx++) {
          const p = { x: 20 + (gx / 39) * 600, y: 20 + (gy / 39) * 320 }
          if (insidePolygon(box, p) && !insidePolygon(quad, p)) probe = p
        }
      }
      check('found a point inside the old box but outside the quad', !!probe, JSON.stringify(probe))
      if (probe) {
        await ed.eval(`window.__palmierStore.getState().select([])`)
        await sleep(250)
        const r = JSON.parse(await ed.eval(`(() => {
          const cv = document.querySelector('.preview-stage canvas')
          const b = cv.getBoundingClientRect()
          return JSON.stringify({ x: b.left, y: b.top, w: b.width, h: b.height })
        })()`))
        const cx = r.x + (probe.x / 640) * r.w
        const cy = r.y + (probe.y / 360) * r.h
        await ed.eval(`(() => {
          const el = document.querySelector('.pv-catcher')
          const opts = { bubbles: true, cancelable: true, button: 0, clientX: ${cx}, clientY: ${cy}, pointerId: 2, pointerType: 'mouse' }
          el.dispatchEvent(new PointerEvent('pointerdown', opts))
          el.dispatchEvent(new PointerEvent('pointerup', opts))
        })()`)
        await sleep(450)
        const sel2 = await ed.eval(`JSON.stringify(window.__palmierStore.getState().selection)`)
        check('hit test rejects the old box outside the projected quad', !JSON.parse(sel2).includes(clipId), `${sel2} at ${JSON.stringify(probe)}`)
      }
    }

    console.log('\n- 3. capture vs exported frame -')
    const cap = await call('capture_frame', { timelineFrame: 10, name: 'Tilt capture 10' })
    check('capture_frame 10', !cap.isError && cap.payload?.status === 'ready', cap.text.slice(0, 400))
    const capPath = cap.payload?.path
    check('capture PNG exists', typeof capPath === 'string' && fs.existsSync(capPath), capPath)

    fs.rmSync(OUT, { force: true })
    const real = await call('export_project', {
      outputPath: OUT,
      overwrite: true,
      wait: true,
      timeoutMs: 180000,
      range: { startFrame: 0, endFrame: 40 }
    })
    check('export completes', !real.isError && real.payload?.status === 'completed', real.text.slice(0, 600))
    check('export file exists', fs.existsSync(OUT), OUT)
    const warn = (real.payload?.warnings ?? []).join('\n')
    check('no tilt approximation warning', !/X\/Y tilt is not supported/i.test(warn), warn)
    check('no drawtext fallback warning', !/drawtext|exact raster unavailable/i.test(warn), warn)

    run(['-v', 'error', '-i', OUT, '-vf', 'select=eq(n\\,10)', '-frames:v', '1', '-y', STILL_EXPORT])
    run(['-v', 'error', '-i', capPath, '-vf', 'scale=640:360:flags=lanczos', '-frames:v', '1', '-y', STILL_CAPTURE])
    const ssim = score(STILL_EXPORT, STILL_CAPTURE, 'ssim')
    const psnr = score(STILL_EXPORT, STILL_CAPTURE, 'psnr')
    console.log(`    SSIM=${ssim} PSNR=${psnr} dB`)
    check('SSIM >= 0.90 vs preview capture', ssim >= 0.9, ssim)
    check('PSNR >= 18 dB vs preview capture', psnr >= 18, psnr)

    console.log('\n- 4. perspective geometry in the pixels -')
    const capStats = redMaskStats(STILL_CAPTURE)
    const expStats = redMaskStats(STILL_EXPORT)
    check('capture has the red text plate', !!capStats, JSON.stringify(capStats))
    check('export has the red text plate', !!expStats, JSON.stringify(expStats))
    if (capStats && expStats) {
      const capRatio = capStats.right / capStats.left
      const expRatio = expStats.right / expStats.left
      check('captured plate converges (right/left > 1.06)', capRatio > 1.06, `left=${capStats.left.toFixed(1)} right=${capStats.right.toFixed(1)} ratio=${capRatio.toFixed(3)}`)
      check('exported plate converges the same way', Math.abs(expRatio - capRatio) < 0.06, `capture=${capRatio.toFixed(3)} export=${expRatio.toFixed(3)}`)
    }
  } finally {
    ed.close()
  }

  console.log('\n- 5. cleanup -')
  const list = await call('get_timeline', {})
  const ids = (list.payload?.tracks ?? []).flatMap((t) => t.clips ?? []).map((c) => c.clipId ?? c.id)
  await call('remove_clips', { clipIds: ids })
  const projectPath = created.payload?.path
  if (projectPath) fs.rmSync(projectPath, { recursive: true, force: true })
  check('scratch package deleted', !projectPath || !fs.existsSync(projectPath), projectPath)
  const back = await call('manage_project', { action: 'open', name: USER_PROJECT })
  check(`reopen ${USER_PROJECT}`, !back.isError, back.text.slice(0, 400))

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
