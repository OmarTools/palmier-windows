/**
 * Transition smoke test — verifies `set_clip_properties.transitionOut` end to end.
 *
 *   node scripts/transition-smoke.mjs
 *
 * Builds a two-clip cut (source [0,2] then [3,5], so the incoming clip has a head
 * handle), sets each transition type on the outgoing clip, captures the preview frames
 * across the window and exports the timeline. The captures and the exported MP4s are
 * written into tmp/xfade-summary.json so the preview and the FFmpeg render of the same
 * frames can be compared side by side.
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
  if (failed) console.log(`  ${text.slice(0, 600)}`)
  return { failed, text, structured: result?.structuredContent }
}

const SPEC = [
  { type: 'crossDissolve', durationFrames: 15 },
  { type: 'wipeLeft', durationFrames: 15 },
  { type: 'wipeRight', durationFrames: 15 },
  { type: 'dipToColor', durationFrames: 15, color: '#ff8800' }
]
const FRAMES = [40, 46, 52, 58, 64]

async function main() {
  if (!fs.existsSync(FIXTURE)) {
    console.error(`missing fixture ${FIXTURE} — run scripts/make-fixture.mjs first`)
    process.exitCode = 1
    return
  }

  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'xfade', version: '0.0.1' }
  })
  await rpc('notifications/initialized', {}, true)

  const created = await call('manage_project', { action: 'create', name: `Xfade ${Date.now()}` })
  if (created.failed) throw new Error('could not create project')

  const imported = await call('import_media', { source: { path: FIXTURE } })
  const mediaRef = JSON.parse(imported.text).mediaRef ?? JSON.parse(imported.text).id

  await call('add_clips', {
    entries: [
      { mediaRef, trackIndex: 0, startFrame: 0, source: [0, 2] },
      { mediaRef, trackIndex: 0, startFrame: 60, source: [3, 5] }
    ]
  })

  const tl = JSON.parse((await call('get_timeline', {})).text)
  const pair = (tl.tracks ?? [])
    .map((t) => (t.clips ?? []).filter((c) => c.startFrame === 0 || c.startFrame === 60))
    .find((clips) => clips.length === 2)
  if (!pair) throw new Error('expected two clips on one track')
  const outgoing = pair.find((c) => c.startFrame === 0)
  const incoming = pair.find((c) => c.startFrame === 60)
  console.log(`outgoing=${outgoing.clipId} incoming=${incoming.clipId}`)

  const summary = { outgoing: outgoing.clipId, incoming: incoming.clipId, runs: [] }

  for (const spec of SPEC) {
    console.log(`\n—— ${spec.type} ————————————————————`)
    const set = await call('set_clip_properties', { clipIds: [outgoing.clipId], transitionOut: spec })
    if (set.failed) throw new Error(`set_clip_properties failed for ${spec.type}`)
    const payload = JSON.parse(set.text)
    if (payload.notes?.length) console.log('  notes:', payload.notes.join(' | '))

    const captures = {}
    for (const frame of FRAMES) {
      const cap = await call('capture_frame', { timelineFrame: frame })
      if (cap.failed) throw new Error(`capture_frame failed at ${frame}`)
      captures[frame] = JSON.parse(cap.text).path
      console.log(`  preview[${frame}] ${captures[frame]}`)
    }

    const exported = await call('export_project', { mode: 'video', resolution: '720p' })
    const jobId = (() => { try { return JSON.parse(exported.text).jobId } catch { return null } })()
    let outPath = null
    let warnings = []
    if (jobId) {
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 1000))
        const res = await call('manage_exports', { action: 'list' })
        const job = JSON.parse(res.text).exports?.find((e) => e.jobId === jobId)
        if (!job) break
        process.stdout.write(`\r  export ${job.status} ${job.progress ?? 0}%   `)
        if (job.status === 'done' || job.status === 'completed' || job.status === 'failed') {
          console.log(`\n  → ${job.path ?? ''}`)
          warnings = job.warnings ?? []
          console.log(`  warnings(${warnings.length}): ${JSON.stringify(warnings).slice(0, 700)}`)
          outPath = job.path ?? null
          break
        }
      }
      console.log('')
    }

    summary.runs.push({ type: spec.type, captures, export: outPath, warnings })
  }

  const out = path.join(ROOT, 'tmp', 'xfade-summary.json')
  fs.writeFileSync(out, JSON.stringify(summary, null, 2))
  console.log(`\n✅ wrote ${out}`)
}

main().catch((e) => {
  console.error('\n❌ transition smoke failed:', e)
  process.exitCode = 1
})
