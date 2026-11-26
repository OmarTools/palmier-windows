/**
 * Work-order-4 verification battery — runs against the live app:
 *   1. capture_frame responds in seconds (framebridge broadcast fix)
 *   2. inspect_timeline depth:'full' returns the complete serialized timeline
 *   3. resources/list + palmier://tools carries every tool's JSON Schema
 *   4. synthetic 40-cue caption project: auto-tracks land BEHIND visuals with notes
 *   5. dryRun: graphChars > 32k (the old CreateProcess limit) + aggregated warnings
 *   6. real full export with wait:true completes (ENAMETOOLONG fix)
 *   7. range export renders just the window
 *   8. restore: reopen the user's project, remove the scratch project
 */
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ffmpegStatic = require('ffmpeg-static')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const URL_MCP = 'http://127.0.0.1:19789/mcp'
const FIXTURE = path.join(ROOT, 'tmp', 'smoke.mp4')
const OUT_DIR = path.join(ROOT, 'tmp')
const USER_PROJECT = 'Explainer Motion Graphic'

let sid = null
let seq = 0
let failures = 0

const check = (label, ok, detail) => {
  if (ok) console.log(`  ✓ ${label}`)
  else {
    failures++
    console.log(`  ✗ ${label}${detail !== undefined ? ` — ${String(detail).slice(0, 500)}` : ''}`)
  }
}

async function rpc(method, params, { notification = false } = {}) {
  const body = { jsonrpc: '2.0', method, params }
  if (!notification) body.id = ++seq
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(URL_MCP, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id')
  if (s) sid = s
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  // SSE detection must look at the START of the body — `includes('data:')` also matches
  // the `data:image/png;base64,…` URLs that image-bearing JSON payloads contain.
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

const ffprobeDuration = (file) => {
  const r = spawnSync(ffmpegStatic, ['-hide_banner', '-i', file], { encoding: 'utf8' })
  const m = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(r.stderr ?? '')
  if (!m) return null
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wo4-verify', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  console.log('\n— 1. capture_frame timing (framebridge broadcast fix) —')
  let t0 = Date.now()
  const cap = await call('capture_frame', { timelineFrame: 100 })
  const capMs = Date.now() - t0
  check('capture_frame under 5s', capMs < 5000, `${capMs}ms`)
  // capture_frame composites through the framebridge and saves the PNG as a media
  // asset — the payload names it (status/mediaRef/path), it is not an inline data URL.
  check('capture_frame returns a saved PNG asset', !cap.isError && cap.payload?.status === 'ready' && typeof cap.payload?.path === 'string' && fs.existsSync(cap.payload.path), cap.text.slice(0, 200))

  t0 = Date.now()
  const insp = await call('inspect_timeline', {})
  const inspMs = Date.now() - t0
  check('inspect_timeline under 5s', inspMs < 5000, `${inspMs}ms`)

  console.log('\n— 2. inspect_timeline depth:full —')
  // State-dependent: this battery is normally run from the launcher with no project
  // open. The full serialization is re-checked on the scratch project in section 4;
  // here, accept either the complete payload or the clean no-project error.
  const full = await call('inspect_timeline', { maxFrames: 1, depth: 'full' })
  const fullNoProject = full.isError && /no project|open a project/i.test(full.text)
  check(
    'depth:full returns the timeline (or a clean no-project error)',
    fullNoProject || (!full.isError && Array.isArray(full.payload?.timeline?.tracks)),
    full.text.slice(0, 200),
  )

  console.log('\n— 3. resources: palmier://tools schema —')
  const rl = await rpc('resources/list', {})
  const uris = (rl?.result?.resources ?? []).map((r) => r.uri)
  check('resources/list contains palmier://tools', uris.includes('palmier://tools'), uris.join(', '))
  const rr = await rpc('resources/read', { uri: 'palmier://tools' })
  let schema = null
  try { schema = JSON.parse(rr?.result?.contents?.[0]?.text ?? 'null') } catch { /* ignore */ }
  check('schema toolCount is 50', schema?.toolCount === 50, schema?.toolCount)
  const expSchema = schema?.tools?.find((t) => t.name === 'export_project')
  check('export_project schema has dryRun/wait/timeoutMs/range',
    !!(expSchema && expSchema.inputSchema.properties.dryRun && expSchema.inputSchema.properties.wait &&
      expSchema.inputSchema.properties.timeoutMs && expSchema.inputSchema.properties.range))
  const itSchema = schema?.tools?.find((t) => t.name === 'inspect_timeline')
  check('inspect_timeline schema has depth', !!itSchema?.inputSchema?.properties?.depth)
  const rrOne = await rpc('resources/read', { uri: 'palmier://tools/capture_frame' })
  let one = null
  try { one = JSON.parse(rrOne?.result?.contents?.[0]?.text ?? 'null') } catch { /* ignore */ }
  check('palmier://tools/<name> returns one schema', one?.name === 'capture_frame', one?.name)

  console.log('\n— 4. synthetic 40-cue project (ENAMETOOLONG repro + track default) —')
  if (!fs.existsSync(FIXTURE)) throw new Error(`missing fixture ${FIXTURE}`)
  const projName = `WO4 Verify ${Date.now()}`
  const created = await call('manage_project', { action: 'create', name: projName })
  check('create scratch project', !created.isError, created.text.slice(0, 200))

  // import_media — argument shape read from the live schema (the reported quirk: source:{path})
  const imSchema = schema?.tools?.find((t) => t.name === 'import_media')
  const usesNestedSource = !!imSchema?.inputSchema?.properties?.source
  const im = await call('import_media', usesNestedSource ? { source: { path: FIXTURE } } : { path: FIXTURE })
  const mediaRef = im.payload?.mediaRef ?? im.payload?.media?.[0]?.mediaRef
  check('import smoke fixture', !im.isError && !!mediaRef, im.text.slice(0, 300))
  if (!mediaRef) throw new Error('no mediaRef — cannot continue')

  const added = await call('add_clips', { entries: [{ mediaRef, startFrame: 0, endFrame: 180 }] })
  check('add_clips without trackIndex succeeds', !added.isError, added.text.slice(0, 300))
  const videoTrackNote = (added.payload?.notes ?? []).find((n) => n.includes('behind existing visuals'))
  check('add_clips reports the behind-visuals landing index', !!videoTrackNote, JSON.stringify(added.payload?.notes))

  const texts = []
  for (let i = 0; i < 40; i++) {
    texts.push({
      startFrame: i * 15,
      endFrame: i * 15 + 15,
      content: `Caption cue number ${i + 1} — this line carries enough words that the drawtext payload balloons the filter graph the way a real subtitle track does.`,
      animation: i % 2 === 0 ? 'popIn' : 'wordRise'
    })
  }
  const at = await call('add_texts', { entries: texts })
  check('add_texts 40 cues without trackIndex succeeds', !at.isError, at.text.slice(0, 300))
  check('add_texts reports a new track behind visuals', (at.payload?.notes ?? []).some((n) => n.includes('behind existing visuals')), JSON.stringify(at.payload?.notes))
  check('add_texts summary no longer says "top video track"', !String(at.payload?.summary ?? '').includes('top video track'), at.payload?.summary)

  const gt = await call('get_timeline', {})
  const tracks = gt.payload?.tracks ?? []
  const textTrackIdx = tracks.findIndex((t) => (t.clips ?? []).some((c) => c.type === 'text'))
  const videoTrackIdx = tracks.findIndex((t) => (t.clips ?? []).some((c) => c.type === 'video'))
  check('text track sits BEHIND the video track (higher index)', textTrackIdx > videoTrackIdx, `text@${textTrackIdx} video@${videoTrackIdx}`)
  const textClipId = tracks[textTrackIdx]?.clips?.find((c) => c.type === 'text')?.clipId

  // depth:'full' — the complete serialized timeline on a project that is open.
  const full2 = await call('inspect_timeline', { depth: 'full' })
  const fullTracks = full2.payload?.timeline?.tracks ?? []
  check('depth:full returns timeline object', !full2.isError && Array.isArray(full2.payload?.timeline?.tracks), full2.text.slice(0, 200))
  check(
    'depth:full carries the scratch clips',
    fullTracks.some((t) => (t.clips?.length ?? 0) > 0),
    `${fullTracks.length} tracks`,
  )

  // edgeRounding on the video clip → exportable now (static mask), so the old
  // square-corners warning must be gone from the pre-flight.
  const videoClipId = tracks[videoTrackIdx]?.clips?.[0]?.clipId
  const er = await call('set_clip_properties', { clipIds: [videoClipId], edgeRounding: 0.15 })
  check('set edgeRounding 0.15', !er.isError, er.text.slice(0, 200))

  console.log('\n— 5. dryRun pre-flight —')
  t0 = Date.now()
  const dry = await call('export_project', { mode: 'video', dryRun: true })
  const dryMs = Date.now() - t0
  check('dryRun completes', !dry.isError, dry.text.slice(0, 300))
  check('dryRun plans without rendering', dry.payload?.status === 'planned', dry.payload?.status)
  const graphChars = dry.payload?.graphChars ?? 0
  check('graphChars exceeds the old 32k command-line limit', graphChars > 32000, graphChars)
  const animWarn = (dry.payload?.warnings ?? []).find((w) => w.includes('TEXT ANIMATION IS NOT EXPORTED'))
  check('aggregated TEXT ANIMATION warning present with a count', !!animWarn && animWarn.includes('40'), animWarn)
  const roundWarn = (dry.payload?.warnings ?? []).find((w) => w.includes('square corners') || w.includes('rounded/soft clip edges'))
  check('rounded edges no longer warn (static mask export)', !roundWarn, roundWarn)
  console.log(`  · dryRun took ${dryMs}ms, graphChars=${graphChars}`)

  console.log('\n— 6. real full export with wait:true (ENAMETOOLONG fix) —')
  const outFile = path.join(OUT_DIR, 'wo4-enametoolong.mp4')
  fs.rmSync(outFile, { force: true })
  t0 = Date.now()
  const exp = await call('export_project', { mode: 'video', wait: true, timeoutMs: 300000, outputPath: outFile, overwrite: true })
  const expMs = Date.now() - t0
  check('export completed (no ENAMETOOLONG)', !exp.isError && exp.payload?.status === 'completed', `${exp.payload?.status} ${exp.payload?.error ?? ''}`.slice(0, 300))
  check('output file exists and is non-trivial', fs.existsSync(outFile) && fs.statSync(outFile).size > 20000, fs.existsSync(outFile) ? fs.statSync(outFile).size : 'missing')
  check('wait returned waitedMs', typeof exp.payload?.waitedMs === 'number', exp.payload?.waitedMs)
  const expWarnings = exp.payload?.warnings ?? []
  check('job warnings carry the aggregated animation line', expWarnings.some((w) => w.includes('TEXT ANIMATION IS NOT EXPORTED')), JSON.stringify(expWarnings).slice(0, 300))
  const dur = ffprobeDuration(outFile)
  // The timeline is 600 frames: 40 cues × 15 frames reach frame 600 even though the
  // video clip ends at 180 — exporting renders the whole timeline (captions over
  // black past the clip), which is correct NLE behaviour. 600/30 = 20s.
  check('rendered duration ≈ 20s (timeline end 600 frames @30)', dur !== null && Math.abs(dur - 20) < 0.5, dur)
  console.log(`  · full export took ${expMs}ms`)

  console.log('\n— 7. range export —')
  const rangeFile = path.join(OUT_DIR, 'wo4-range.mp4')
  fs.rmSync(rangeFile, { force: true })
  const rg = await call('export_project', { mode: 'video', wait: true, timeoutMs: 120000, outputPath: rangeFile, overwrite: true, range: { startFrame: 30, endFrame: 90 } })
  check('range export completes', !rg.isError && rg.payload?.status === 'completed', rg.text.slice(0, 200))
  check('range plans 60 frames / 2s', rg.payload?.durationFrames === 60 && Math.abs((rg.payload?.durationSeconds ?? 0) - 2) < 0.01, `${rg.payload?.durationFrames}/${rg.payload?.durationSeconds}`)
  const rdur = ffprobeDuration(rangeFile)
  check('range output duration ≈ 2s', rdur !== null && Math.abs(rdur - 2) < 0.5, rdur)

  console.log('\n— 8. cleanup: reopen the user project, remove scratch project —')
  const closed = await call('manage_project', { action: 'close' })
  check('close scratch project', !closed.isError, closed.text.slice(0, 200))
  const reopened = await call('manage_project', { action: 'open', name: USER_PROJECT })
  check(`reopen "${USER_PROJECT}"`, !reopened.isError, reopened.text.slice(0, 200))
  // The scratch project is removed through the Home probe hook, as prior sessions did.
  fs.writeFileSync(path.join(OUT_DIR, 'wo4-scratch-name.txt'), projName, 'utf8')

  console.log(failures ? `\n✗ ${failures} FAILURE(S)` : '\n✓ WO4 VERIFY: ALL CHECKS PASSED')
  process.exitCode = failures ? 1 : 0
}

main().catch((e) => {
  console.error('\n✗ verify crashed:', e)
  process.exitCode = 1
})
