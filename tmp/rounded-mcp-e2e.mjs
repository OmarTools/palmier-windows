/**
 * Rounded/soft edge export through the LIVE MCP pipeline (not just the graph unit
 * test): create a scratch project, drop a yellow matte, round it, export with
 * wait:true, and sample the encoded frame. Also proves the mask PNGs are staged
 * and cleaned up by the job runner.
 *
 * The scratch project is closed and deleted afterwards; the project that was open
 * when the script started is reopened at the end.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')

const MCP = 'http://127.0.0.1:19789/mcp'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = path.join(ROOT, 'tmp')
const OUT = path.join(OUT_DIR, 'rounded-mcp.mp4')
const OUT_SOFT = path.join(OUT_DIR, 'rounded-mcp-soft.mp4')
const STORAGE = 'C:/Users/aottw/Documents/Palmier Pro'
const STAGING = path.join(STORAGE, 'export-tmp')
const USER_PROJECT = 'Smoke 1791374140185'

let sid = null
let seq = 0
let failures = 0
let scratchName = null
let cleaned = false
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok  ${label}`)
  else {
    failures++
    console.log(`  FAIL ${label}${detail !== undefined ? ' — ' + String(detail).slice(0, 400) : ''}`)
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
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  return { isError: r?.result?.isError === true, text, payload }
}

function sample(file, x, y, width) {
  const raw = file + '.rgba'
  const run = spawnSync(
    ffmpeg,
    ['-ss', '0.5', '-i', file, '-frames:v', '1', '-vf', 'format=rgba', '-f', 'rawvideo', '-y', raw],
    { encoding: 'utf8' },
  )
  if (run.status !== 0) return null
  const buf = fs.readFileSync(raw)
  const i = (y * width + x) * 4
  if (i + 3 >= buf.length) return null
  return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]
}
const yellow = (p) => p && p[0] > 200 && p[1] > 180 && p[2] < 90
const black = (p) => p && p[0] < 26 && p[1] < 26 && p[2] < 26

/** Close/delete this run's scratch and any stale leftovers, then reopen the user's project. */
async function cleanup() {
  if (cleaned) return
  cleaned = true
  try {
    await call('manage_project', { action: 'close' })
  } catch (e) {
    console.log('  cleanup: close failed —', e.message)
  }
  const names = new Set()
  if (scratchName) names.add(scratchName)
  try {
    for (const entry of fs.readdirSync(STORAGE)) {
      if (/^Rounded Edge E2E \d+\.palmier$/.test(entry)) names.add(entry.replace(/\.palmier$/, ''))
    }
  } catch {
    /* storage missing */
  }
  for (const n of names) {
    try {
      fs.rmSync(path.join(STORAGE, `${n}.palmier`), { recursive: true, force: true })
      console.log('  cleanup: deleted', n)
    } catch (e) {
      console.log('  cleanup: delete failed for', n, '—', e.message)
    }
  }
  try {
    const reopened = await call('manage_project', { action: 'open', name: USER_PROJECT })
    check(`reopen "${USER_PROJECT}"`, !reopened.isError, reopened.text.slice(0, 200))
  } catch (e) {
    console.log('  cleanup: reopen failed —', e.message)
  }
  for (const f of [OUT + '.rgba', OUT_SOFT + '.rgba']) fs.rmSync(f, { force: true })
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rounded-mcp-e2e', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  scratchName = `Rounded Edge E2E ${Date.now()}`
  const created = await call('manage_project', { action: 'create', name: scratchName })
  check('create scratch project', !created.isError, created.text.slice(0, 200))

  const settings = await call('set_project_settings', { width: 640, height: 360, fps: 30 })
  check('scratch is 640x360 @30', !settings.isError, settings.text.slice(0, 200))

  const imported = await call('import_media', {
    source: { matte: { hex: '#FFE600', aspectRatio: 'Project' } },
    name: 'Yellow Matte',
  })
  const mediaRef = imported.payload?.mediaRef ?? imported.payload?.media?.[0]?.mediaRef
  check('import yellow matte', !imported.isError && !!mediaRef, imported.text.slice(0, 250))
  if (!mediaRef) throw new Error('no mediaRef')

  const added = await call('add_clips', { entries: [{ mediaRef, startFrame: 0, endFrame: 60 }] })
  check('add matte clip', !added.isError, added.text.slice(0, 250))
  const tl = await call('get_timeline', {})
  const clip = (tl.payload?.tracks ?? []).flatMap((t) => t.clips ?? []).find((c) => c.mediaRef === mediaRef)
  check('matte clip on the timeline', !!clip, clip?.clipId)
  if (!clip) throw new Error('clip missing')

  const rounded = await call('set_clip_properties', { clipIds: [clip.clipId], edgeRounding: 1, edgeSoftness: 0 })
  check('round the clip', !rounded.isError, rounded.text.slice(0, 200))

  // remove stale staging artefacts so a leftover mask cannot fake a pass
  try {
    for (const f of fs.readdirSync(STAGING)) {
      if (/^edge-mask-.*\.png$/.test(f)) fs.rmSync(path.join(STAGING, f), { force: true })
    }
  } catch {
    /* staging folder not created yet */
  }
  fs.rmSync(OUT, { force: true })

  const dry = await call('export_project', { mode: 'video', dryRun: true })
  const dryWarn = (dry.payload?.warnings ?? []).find((w) => /square corners|rounded\/soft clip edges/i.test(w))
  check('dryRun has no square-corners warning', !dry.isError && !dryWarn, dryWarn ?? dry.payload?.status)

  const exp = await call('export_project', {
    mode: 'video',
    wait: true,
    timeoutMs: 180000,
    outputPath: OUT,
    overwrite: true,
  })
  check(
    'export completed',
    !exp.isError && exp.payload?.status === 'completed',
    exp.text.slice(0, 350),
  )
  check('output exists', fs.existsSync(OUT) && fs.statSync(OUT).size > 5000, fs.existsSync(OUT) ? fs.statSync(OUT).size : 'missing')
  if (!fs.existsSync(OUT)) return

  const left = fs.existsSync(STAGING) ? fs.readdirSync(STAGING).filter((f) => /^edge-mask-.*\.png$/.test(f)) : []
  check('mask PNGs cleaned from staging', left.length === 0, left.join(', '))

  const W = 640
  const centre = sample(OUT, 320, 180, W)
  const topMid = sample(OUT, 320, 1, W)
  const corner = sample(OUT, 1, 1, W)
  const corner2 = sample(OUT, 638, 358, W)
  console.log('    centre', centre, 'top-mid', topMid, 'corner', corner, 'corner2', corner2)
  check('centre is yellow', yellow(centre), centre)
  check('straight top edge is yellow', yellow(topMid), topMid)
  check('top-left corner is cut away', black(corner), corner)
  check('bottom-right corner is cut away', black(corner2), corner2)

  // soft edge: intermediate pixels along the left arc
  const softSet = await call('set_clip_properties', { clipIds: [clip.clipId], edgeRounding: 1, edgeSoftness: 0.3 })
  check('set edgeSoftness 0.3', !softSet.isError, softSet.text.slice(0, 200))
  fs.rmSync(OUT_SOFT, { force: true })
  const exp2 = await call('export_project', {
    mode: 'video',
    wait: true,
    timeoutMs: 180000,
    outputPath: OUT_SOFT,
    overwrite: true,
  })
  check('soft export completed', !exp2.isError && exp2.payload?.status === 'completed', exp2.text.slice(0, 300))
  if (fs.existsSync(OUT_SOFT)) {
    let partial = 0
    for (let y = 0; y < 360; y += 4) {
      const p = sample(OUT_SOFT, 2, y, W)
      if (p && p[0] > 40 && p[0] < 215) partial++
    }
    check('soft edge has intermediate pixels', partial > 0, partial)
    console.log('    soft samples with partial alpha:', partial)
  } else {
    check('soft output exists', false)
  }
}

main()
  .catch((e) => {
    console.error('crashed:', e)
    failures++
  })
  .finally(async () => {
    await cleanup()
    console.log(failures ? `\nFAILED (${failures})` : '\nPASS: rounded edges export through MCP')
    process.exitCode = failures ? 1 : 0
  })
