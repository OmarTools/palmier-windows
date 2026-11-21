/**
 * MCP smoke test — drives the running app over the real streamable-HTTP endpoint.
 *
 *   node scripts/mcp-smoke.mjs
 *
 * Exercises the same surface an agent uses: project → media → timeline → text →
 * color → scopes → frame render → export.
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
  console.log(`\n▶ ${name}${failed ? '  ✗ ERROR' : ''}`)
  if (failed) console.log(`  ${text.slice(0, 500)}`)
  else console.log(`  ${text.replace(/\n\s*/g, ' ').slice(0, 400)}`)
  return { failed, text, structured: result?.structuredContent }
}

const step = (label) => console.log(`\n—— ${label} ——————————————————————————`)

async function main() {
  if (!fs.existsSync(FIXTURE)) {
    console.error(`missing fixture ${FIXTURE} — run scripts/make-fixture.mjs first`)
    process.exitCode = 1
    return
  }

  step('initialize')
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0.0.1' }
  })
  console.log('server:', JSON.stringify(init?.serverInfo))
  console.log('session:', sessionId)
  await rpc('notifications/initialized', {}, true)

  step('tools/list')
  const list = await rpc('tools/list', {})
  console.log(`${list?.tools?.length} tools`)
  if ((list?.tools?.length ?? 0) !== 50) throw new Error(`expected 50 tools, got ${list?.tools?.length}`)

  step('project')
  await call('manage_project', { action: 'create', name: `Smoke ${Date.now()}` })

  step('media')
  const imported = await call('import_media', { source: { path: FIXTURE } })
  const mediaRef = JSON.parse(imported.text).mediaRef ?? JSON.parse(imported.text).id
  console.log('mediaRef:', mediaRef)

  step('timeline')
  const before = await call('get_timeline', {})
  const beforeDoc = JSON.parse(before.text)
  console.log('tracks:', beforeDoc.tracks?.length)

  await call('add_clips', {
    entries: [{ mediaRef, startFrame: 0, source: [0, 3] }, { mediaRef, startFrame: 60, source: [3, 5] }]
  })
  // A second placement with no trackIndex creates its own track above the first one,
  // which is what makes a two-region layout possible (both slots need clips that cover
  // the same frames but are not on the same track).
  await call('add_clips', { entries: [{ mediaRef, startFrame: 0, source: [0, 2] }] })
  const after = await call('get_timeline', {})
  const afterDoc = JSON.parse(after.text)
  const clipIds = (afterDoc.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => c.clipId))
  console.log('clip ids:', clipIds)
  if (!clipIds.length) throw new Error('add_clips produced no clips')

  // one video clip id per track that fully covers frames 0..60
  const covering = (afterDoc.tracks ?? [])
    .filter((t) => t.type === 'video')
    .map((t) => (t.clips ?? []).find((c) => c.type === 'video' && c.startFrame <= 0 && c.endFrame >= 60))
    .filter(Boolean)
    .map((c) => c.clipId)
  if (covering.length < 2) throw new Error('expected video clips on two different tracks')
  const [layoutMain, layoutInset] = covering
  const target = layoutMain
  console.log('layout slots:', layoutMain, '+', layoutInset)

  step('text')
  await call('add_texts', {
    entries: [{ startFrame: 0, endFrame: 90, content: 'Palmier on Windows' }]
  })

  step('color')
  await call('apply_color', { clipIds: [target], exposure: 0.4, temperature: 7200, saturation: 1.1 })
  await call('inspect_color', { clipId: target })

  step('effects')
  await call('apply_effect', { clipIds: [target], effects: [{ type: 'stylize.vignette', params: { amount: 0.4 } }] })

  step('layout + keyframes')
  await call('apply_layout', {
    layout: 'pip_bottom_right',
    slots: [{ slot: 'main', clipIds: [layoutMain] }, { slot: 'inset', clipIds: [layoutInset] }],
    startFrame: 0,
    endFrame: 60
  })
  await call('set_keyframes', { clipId: target, property: 'opacity', keyframes: [[0, 0.2], [30, 1]] })

  step('frames')
  await call('inspect_timeline', { startFrame: 15 })
  await call('capture_frame', { timelineFrame: 15 })

  step('undo/redo')
  await call('undo', {})

  step('export')
  const exported = await call('export_project', { mode: 'video', resolution: '720p' })
  let jobId = null
  try { jobId = JSON.parse(exported.text).jobId } catch { /* ignore */ }
  if (jobId) {
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      const res = await call('manage_exports', { action: 'list' })
      const job = JSON.parse(res.text).exports?.find((e) => e.jobId === jobId)
      if (!job) break
      process.stdout.write(`\r  ${job.status} ${job.progress ?? 0}%   `)
      if (job.status === 'done' || job.status === 'completed' || job.status === 'failed' || job.status === 'canceled') {
        console.log(`\n  → ${job.path ?? ''}`)
        console.log(`  warnings: ${(job.warnings ?? []).length}`)
        break
      }
    }
    console.log('')
  }

  console.log('\n✅ smoke test finished')
}

main().catch((e) => {
  console.error('\n❌ smoke test failed:', e)
  process.exitCode = 1
})
