/**
 * Fade smoke test — verifies visual clip fades (in/out, linear + smooth) and a text fade
 * end to end, in both the plain case and combined with an outgoing transition.
 *
 *   node scripts/fade-smoke.mjs
 *
 * Phase A: two adjacent clips with fades on each end, plus a text overlay with a fade.
 * Phase B: the same timeline with a crossDissolve into clip 2 (whose own fade-in then has
 *          to be anchored to the transition window rather than to its startFrame).
 *
 * Captures the preview frames across every fade and exports the timeline; results land in
 * tmp/fade-summary.json so preview and FFmpeg render of the same frames can be diffed.
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const BASE = 'http://127.0.0.1:19789/mcp'
const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(here, '..')
const FIXTURE = path.join(ROOT, 'tmp', 'smoke.mp4')

let sessionId = null
let seq = 0

function parseBody(text) {
  if (!text) return null
  if (text.startsWith('event:') || text.includes('\ndata:') || text.startsWith('data:')) {
    const lines = text.split(/\r?\n/)
    const payload = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

async function rpc(method, params = {}, notification = false) {
  const body = notification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: ++seq, method, params }
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch(BASE, { method: 'POST', headers, body: JSON.stringify(body) })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (notification) return null
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 300)}`)
  const parsed = parseBody(text)
  if (parsed?.error) throw new Error(`${method}: ${JSON.stringify(parsed.error)}`)
  return parsed?.result
}

async function call(name, args = {}) {
  const result = await rpc('tools/call', { name, arguments: args })
  const text = result?.content?.find((c) => c.type === 'text')?.text ?? ''
  const failed = result?.isError === true
  console.log(`▶ ${name}${failed ? '  ✗ ERROR' : ''}`)
  if (failed) console.log(`  ${text.slice(0, 700)}`)
  return { failed, text }
}

// Frames across every fade (both clips, both ends), plus 25/90/80 as fade-free controls
// so the differ has a noise baseline to measure the fade frames against.
const PHASE_A_FRAMES = [0, 8, 15, 25, 52, 58, 60, 68, 75, 90, 112, 118]
const PHASE_B_FRAMES = [45, 50, 55, 59, 64, 80, 85, 100, 115]

async function runPhase(label, frames) {
  const captures = {}
  for (const frame of frames) {
    const cap = await call('capture_frame', { timelineFrame: frame })
    if (cap.failed) throw new Error(`capture_frame failed at ${frame}`)
    captures[frame] = JSON.parse(cap.text).path
  }
  const exported = await call('export_project', { mode: 'video', resolution: '720p' })
  let jobId = null
  try { jobId = JSON.parse(exported.text).jobId } catch { /* no jobId in payload */ }
  let outPath = null
  let warnings = []
  if (jobId) {
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      const res = await call('manage_exports', { action: 'list' })
      const job = JSON.parse(res.text).exports?.find((e) => e.jobId === jobId)
      if (!job) break
      process.stdout.write(`\r  ${label} export ${job.status} ${job.progress ?? 0}%   `)
      if (job.status === 'completed' || job.status === 'failed') {
        warnings = job.warnings ?? []
        outPath = job.path ?? null
        console.log(`\n  → ${outPath ?? '(failed)'}`)
        console.log(`  warnings(${warnings.length}): ${JSON.stringify(warnings).slice(0, 700)}`)
        break
      }
    }
    console.log('')
  }
  return { captures, export: outPath, warnings }
}

async function main() {
  if (!fs.existsSync(FIXTURE)) {
    console.error(`missing fixture ${FIXTURE} — run scripts/make-fixture.mjs first`)
    process.exitCode = 1
    return
  }

  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'fade', version: '0.0.1' }
  })
  await rpc('notifications/initialized', {}, true)

  const created = await call('manage_project', { action: 'create', name: `Fade ${Date.now()}` })
  if (created.failed) throw new Error('could not create project')

  const imported = await call('import_media', { source: { path: FIXTURE } })
  const mediaRef = JSON.parse(imported.text).mediaRef ?? JSON.parse(imported.text).id

  const added = await call('add_clips', {
    entries: [
      { mediaRef, trackIndex: 0, startFrame: 0, source: [0, 2] },
      { mediaRef, trackIndex: 0, startFrame: 60, source: [3, 5] }
    ]
  })
  if (added.failed) throw new Error('add_clips failed')

  const tl = JSON.parse((await call('get_timeline', {})).text)
  const pair = (tl.tracks ?? [])
    .map((t) => (t.clips ?? []).filter((c) => c.startFrame === 0 || c.startFrame === 60))
    .find((clips) => clips.length === 2)
  if (!pair) throw new Error('expected two clips on one track')
  const clip1 = pair.find((c) => c.startFrame === 0)
  const clip2 = pair.find((c) => c.startFrame === 60)
  console.log(`clip1=${clip1.clipId} clip2=${clip2.clipId}`)

  // A text overlay with its own fade, so the drawtext alpha path is covered too.
  // No trackIndex: add_texts then creates a new top video track (index 0 renders on top,
  // and an explicit index would collide with the audio track).
  const txt = await call('add_texts', {
    entries: [{
      startFrame: 30,
      endFrame: 70,
      content: 'FADE',
      style: { fontSize: 220, color: '#FFFFFF' }
    }]
  })
  if (txt.failed) console.log(`  add_texts failed: ${txt.text.slice(0, 400)}`)
  const textPayload = (() => { try { return JSON.parse(txt.text) } catch { return {} } })()
  const textId =
    textPayload.clips?.[0]?.clipId ?? textPayload.clips?.[0]?.id ?? textPayload.clipId ?? null
  console.log(`text=${textId}`)

  // --- phase A: fades only
  const setA = await call('set_clip_properties', {
    clipIds: [clip1.clipId],
    fadeInFrames: 15, fadeInInterpolation: 'smooth',
    fadeOutFrames: 15, fadeOutInterpolation: 'linear'
  })
  if (setA.failed) throw new Error('phase A set_clip_properties failed')
  const setA2 = await call('set_clip_properties', {
    clipIds: [clip2.clipId],
    fadeInFrames: 15, fadeInInterpolation: 'linear',
    fadeOutFrames: 15, fadeOutInterpolation: 'smooth'
  })
  if (setA2.failed) throw new Error('phase A set_clip_properties (clip2) failed')
  if (textId) {
    const setT = await call('set_clip_properties', { clipIds: [textId], fadeInFrames: 12, fadeOutFrames: 12 })
    if (setT.failed) console.log(`  text fade not applied: ${setT.text.slice(0, 300)}`)
  }

  console.log('\n—— phase A: fades ————————————————————')
  const phaseA = await runPhase('A', PHASE_A_FRAMES)

  // --- phase B: crossDissolve into clip 2, which keeps its 15-frame fade-in
  const setB = await call('set_clip_properties', {
    clipIds: [clip1.clipId],
    transitionOut: { type: 'crossDissolve', durationFrames: 15 }
  })
  if (setB.failed) throw new Error('phase B transitionOut failed')
  const notes = JSON.parse(setB.text).notes
  if (notes?.length) console.log('  notes:', notes.join(' | '))

  console.log('\n—— phase B: transition + fade ————————————')
  const phaseB = await runPhase('B', PHASE_B_FRAMES)

  const summary = { clip1: clip1.clipId, clip2: clip2.clipId, text: textId, phaseA, phaseB }
  const out = path.join(ROOT, 'tmp', 'fade-summary.json')
  fs.writeFileSync(out, JSON.stringify(summary, null, 2))
  console.log(`\n✅ wrote ${out}`)
}

main().catch((e) => {
  console.error('\n❌ fade smoke failed:', e)
  process.exitCode = 1
})
