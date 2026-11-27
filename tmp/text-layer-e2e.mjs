/**
 * Exact static-text export verification against the live app.
 *
 * 1. Scratch project 640x360 @30 with one heavily styled static text clip
 *    (tracking, underline, uppercase, shadow blur, rounded background, rotation).
 * 2. Dry run: the exact-raster path must NOT emit the drawtext approximation
 *    warnings (shadow blur / tracking / underline / background / rotation).
 * 3. Real export, then frame 30 of the file vs capture_frame 30 of the timeline
 *    (capture scaled to project size): SSIM + grayscale luminance.
 * 4. Fallback paths: animated preset still warns TEXT ANIMATION IS NOT EXPORTED;
 *    footage fill still warns its fill mode is unsupported.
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
const OUT = path.join(ROOT, 'tmp', 'text-layer.mp4')
const STILL_EXPORT = path.join(ROOT, 'tmp', 'text-layer-export-30.png')
const STILL_CAPTURE = path.join(ROOT, 'tmp', 'text-layer-capture-30.png')
const USER_PROJECT = 'Smoke 1791374140185'

let sid = null
let seq = 0
let failures = 0
const projectName = `Text Layer Verify ${Date.now()}`

const check = (label, ok, detail) => {
  if (ok) console.log(`  \u2713 ${label}`)
  else {
    failures++
    console.log(`  \u2717 ${label}${detail !== undefined ? ` — ${String(detail).slice(0, 600)}` : ''}`)
  }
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
  const r = spawnSync(ffmpeg, args, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${r.stderr?.slice(-1200)}`)
  return r.stderr ?? ''
}

/** Grayscale mean of a still — black frames are ~0, a text frame is clearly above. */
function grayAvg(file) {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-vf', 'format=gray,signalstats,metadata=print:file=-', '-frames:v', '1', '-f', 'null', '-'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffmpeg grayAvg failed\n${r.stderr?.slice(-800)}`)
  const m = /lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(r.stdout ?? '')
  return m ? Number(m[1]) : NaN
}

function score(a, b, filter) {
  const out = run(['-hide_banner', '-i', a, '-i', b, '-lavfi', filter, '-f', 'null', '-'])
  const all = /All:([0-9.]+)/.exec(out) ?? /average:([0-9.]+)/.exec(out)
  return all ? Number(all[1]) : NaN
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'text-layer-e2e', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  console.log('\n— 1. scratch project —')
  const created = await call('manage_project', { action: 'create', name: projectName, fps: 30, aspectRatio: '16:9', quality: '720p' })
  check('create scratch project', !created.isError, created.text.slice(0, 300))
  const sized = await call('set_project_settings', { width: 640, height: 360 })
  check('set project 640x360', !sized.isError, sized.text.slice(0, 300))

  const styled = {
    fontName: 'Helvetica',
    fontSize: 56,
    bold: true,
    tracking: 3,
    underline: true,
    fontCase: 'uppercase',
    alignment: 'center',
    color: '#FFD54A',
    shadow: { enabled: true, color: '#000000', opacity: 0.85, offset: { x: 5, y: 7 }, blur: 14 },
    background: {
      enabled: true,
      color: '#102A43',
      opacity: 0.9,
      padding: { x: 26, y: 14 },
      cornerRadius: 18,
    },
  }
  const added = await call('add_texts', {
    entries: [{
      startFrame: 0,
      endFrame: 60,
      content: 'Exact Text Layer',
      transform: { x: 0.5, y: 0.46, rotation: 7, rotationX: 30 },
      style: styled,
    }],
  })
  check('add styled static text', !added.isError, added.text.slice(0, 400))
  const clipId = (added.payload?.clipIds ?? added.payload?.clips ?? [])[0]?.id ?? added.payload?.clipIds?.[0]
  console.log('    clip payload:', JSON.stringify(added.payload).slice(0, 400))

  console.log('\n— 2. dry run: exact raster, no drawtext apologies —')
  const dry = await call('export_project', { dryRun: true })
  const warnings = dry.payload?.warnings ?? []
  const warnText = warnings.join('\n')
  check('dry run plans', !dry.isError && dry.payload?.status === 'planned', dry.text.slice(0, 400))
  check('no shadow-blur approximation warning', !/shadow blur/i.test(warnText), warnText)
  check('no tracking approximation warning', !/tracking \(letter spacing\)/i.test(warnText), warnText)
  check('no underline approximation warning', !/text underline/i.test(warnText), warnText)
  check('no background approximation warning', !/text background approximated/i.test(warnText), warnText)
  check('no rotation approximation warning', !/text rotation is not supported/i.test(warnText), warnText)
  check('no tilt approximation warning', !/X\/Y tilt is not supported/i.test(warnText), warnText)
  check('no drawtext fallback warning', !/exact raster unavailable|drawtext/i.test(warnText), warnText)
  check('no text-animation warning', !/TEXT ANIMATION IS NOT EXPORTED/i.test(warnText), warnText)
  check('no editor-window fallback warning', !/text layers need the editor window/i.test(warnText), warnText)

  console.log('\n— 3. real export + pixel comparison —')
  fs.rmSync(OUT, { force: true })
  const real = await call('export_project', { outputPath: OUT, overwrite: true, wait: true, timeoutMs: 180000 })
  check('export completes', !real.isError && real.payload?.status === 'completed', real.text.slice(0, 600))
  check('export file exists', fs.existsSync(OUT), OUT)
  const realWarn = (real.payload?.warnings ?? []).join('\n')
  check('export warnings stay free of drawtext apologies', !/shadow blur|tracking \(letter spacing\)|text underline|text background approximated/i.test(realWarn), realWarn)

  const cap = await call('capture_frame', { timelineFrame: 30, name: 'Text layer capture 30' })
  check('capture_frame 30', !cap.isError && cap.payload?.status === 'ready', cap.text.slice(0, 400))
  const capPath = cap.payload?.path
  check('capture PNG exists', typeof capPath === 'string' && fs.existsSync(capPath), capPath)

  run(['-v', 'error', '-i', OUT, '-vf', 'select=eq(n\\,30)', '-frames:v', '1', '-y', STILL_EXPORT])
  run(['-v', 'error', '-i', capPath, '-vf', 'scale=640:360:flags=lanczos', '-frames:v', '1', '-y', STILL_CAPTURE])

  const capAvg = grayAvg(STILL_CAPTURE)
  const expAvg = grayAvg(STILL_EXPORT)
  // Text is ~5% of the frame at 640x360 (font sizes are authored against 1080p),
  // so the grayscale mean is small — just far enough above a black frame.
  check('timeline capture carries text (not black)', capAvg > 1.0, `YAVG=${capAvg}`)
  check('exported frame carries text (not black)', expAvg > 1.0, `YAVG=${expAvg}`)
  check('text coverage within 25% of capture', Math.abs(expAvg - capAvg) / Math.max(capAvg, 0.01) < 0.25, `capture=${capAvg.toFixed(2)} export=${expAvg.toFixed(2)}`)

  const ssim = score(STILL_EXPORT, STILL_CAPTURE, 'ssim')
  const psnr = score(STILL_EXPORT, STILL_CAPTURE, 'psnr')
  console.log(`    SSIM=${ssim} PSNR=${psnr} dB`)
  check('SSIM >= 0.90 vs preview capture', ssim >= 0.9, ssim)
  check('PSNR >= 18 dB vs preview capture', psnr >= 18, psnr)

  console.log('\n— 4. fallback paths —')
  const anim = await call('add_texts', {
    entries: [{ startFrame: 90, endFrame: 150, content: 'Animated cue', animation: 'popIn', transform: { rotationX: 20 }, style: { shadow: styled.shadow } }],
  })
  check('add animated text', !anim.isError, anim.text.slice(0, 300))
  const animDry = await call('export_project', { dryRun: true })
  const animWarn = (animDry.payload?.warnings ?? []).join('\n')
  check('animated text still warns TEXT ANIMATION IS NOT EXPORTED', /TEXT ANIMATION IS NOT EXPORTED/i.test(animWarn), animWarn)
  check('animated fallback reports the preset', /popIn/i.test(animWarn), animWarn)
  check('animated fallback keeps shadow-blur apology', /shadow blur/i.test(animWarn), animWarn)
  check('animated (drawtext) fallback warns tilt is unsupported', /X\/Y tilt is not supported/i.test(animWarn), animWarn)

  const footage = await call('add_texts', {
    entries: [{ startFrame: 180, endFrame: 240, content: 'Footage fill', fillMode: 'footage' }],
  })
  check('add footage-fill text', !footage.isError, footage.text.slice(0, 300))
  const fillDry = await call('export_project', { dryRun: true })
  const fillWarn = (fillDry.payload?.warnings ?? []).join('\n')
  check('footage fill still warns unsupported', /text fill mode "footage" is not supported/i.test(fillWarn), fillWarn)

  const all = await call('get_timeline', {})
  const ids = (all.payload?.tracks ?? [])
    .flatMap((t) => t.clips ?? [])
    .map((c) => c.clipId ?? c.id)
    .filter((id) => typeof id === 'string' && id.length > 0)
  const rm = await call('remove_clips', { clipIds: ids })
  check('scratch clips removed', !rm.isError, rm.text.slice(0, 300))

  console.log(`\n${failures === 0 ? 'PASS' : `FAIL (${failures})`} — scratch project "${projectName}"`)
  fs.writeFileSync(path.join(ROOT, 'tmp', 'text-layer-scratch.txt'), projectName)

  // Restore the previous session project so the user's window is untouched.
  const back = await call('manage_project', { action: 'open', name: USER_PROJECT })
  check(`restore ${USER_PROJECT}`, !back.isError, back.text.slice(0, 300))
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
