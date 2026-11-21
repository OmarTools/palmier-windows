/**
 * MCP sanity for `manage_markers` — create / update / delete / noOp / error paths,
 * plus the `get_timeline` markers projection.
 *
 *   node scripts/markers-smoke.mjs
 *
 * Exits non-zero if any expectation fails. Needs the app running (dev or packaged).
 */
let sessionId = null
let seq = 0
let failures = 0

async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch('http://127.0.0.1:19789/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 400)}`)
  if (!text.trim()) return null
  if (text.includes('data:')) {
    const payload = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

async function call(name, args) {
  const r = await post({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } })
  const text = r?.result?.content?.find((c) => c.type === 'text') ?? { text: JSON.stringify(r) }
  let parsed = null
  try { parsed = JSON.parse(text.text) } catch { /* keep raw */ }
  return { isError: !!r?.result?.isError, text: text.text, parsed }
}

function check(label, cond, detail) {
  if (cond) {
    console.log(`  ok   ${label}`)
  } else {
    failures++
    console.log(`  FAIL ${label} — ${detail}`)
  }
}

await post({ jsonrpc: '2.0', id: ++seq, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'markers-smoke', version: '1' } } })
await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

console.log('project')
// The app opens to the Home browser now instead of restoring the last project, so a
// running instance may have no session project at all — markers are document content, so
// the smoke owns one (mcp-smoke.mjs already does the same).
const opened = await call('manage_project', { action: 'create', name: `Markers Smoke ${Date.now()}` })
check('project opens', !opened.isError, opened.text)

console.log('manage_markers')

// ---- create
const create = await call('manage_markers', { action: 'create', name: 'Smoke A', startFrame: 42, color: '#FF0000', comment: 'hello' })
check('create succeeds', !create.isError, create.text)
const markerId = create.parsed?.created?.markerId
check('create returns markerId', typeof markerId === 'string', create.text)
check('create label', create.parsed?.created?.name === 'Smoke A', create.text)

// ---- projection
const view = await call('get_timeline', {})
const found = (view.parsed?.markers ?? []).find((m) => m.markerId === markerId)
check('projection carries the marker', !!found, view.text)
check('projection colour is uppercase hex', found?.color === '#FF0000FF', String(found?.color))
check('projection has endFrame', typeof found?.endFrame === 'number', String(found?.endFrame))

// ---- update
const update = await call('manage_markers', { action: 'update', markerId, name: 'Smoke B', startFrame: 60 })
check('update succeeds', !update.isError, update.text)
check('update label', (JSON.stringify(update.parsed)).includes('Smoke B'), update.text)

// ---- noOp (patch equal to current state)
const noOp = await call('manage_markers', { action: 'update', markerId, name: 'Smoke B', startFrame: 60 })
check('noOp detected', noOp.parsed?.noOp === true, noOp.text)

// ---- range marker + delete
const range = await call('manage_markers', { action: 'create', name: 'Range', startFrame: 10, durationFrames: 25 })
check('range create succeeds', !range.isError, range.text)
const rangeId = range.parsed?.created?.[0]?.markerId ?? range.parsed?.created?.markerId
const del = await call('manage_markers', { action: 'delete', markerId: rangeId })
check('delete succeeds', !del.isError, del.text)
const delAgain = await call('manage_markers', { action: 'delete', markerId: rangeId })
check('delete of unknown id fails', delAgain.isError, delAgain.text)
check('unknown-id delete uses the generic frames message', delAgain.text.includes('Marker frames must be non-negative integer ranges'), delAgain.text)

// ---- error paths
const noName = await call('manage_markers', { action: 'create', startFrame: 5 })
check('create without name errors', noName.isError && noName.text.includes('create requires name and startFrame'), noName.text)

const badColor = await call('manage_markers', { action: 'create', name: 'Bad', startFrame: 5, color: 'red' })
check('bad colour errors', badColor.isError && badColor.text.includes('color'), badColor.text)

const unknown = await call('manage_markers', { action: 'update', markerId: 'nope', name: 'x' })
check('unknown markerId errors', unknown.isError && unknown.text.includes("Unknown markerId 'nope'."), unknown.text)

const badKey = await call('manage_markers', { action: 'create', name: 'K', startFrame: 1, bogus: 1 })
check('unknown key errors', badKey.isError && badKey.text.includes("'bogus'"), badKey.text)

const badAction = await call('manage_markers', { action: 'nope' })
check('bad action errors', badAction.isError, badAction.text)

// ---- cleanup
await call('manage_markers', { action: 'delete', markerId })

console.log(failures ? `\n✗ ${failures} failure(s)` : '\n✓ all marker checks passed')
process.exitCode = failures ? 1 : 0
