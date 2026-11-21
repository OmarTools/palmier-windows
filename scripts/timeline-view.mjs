/** Prints the active timeline's tracks/clips as a compact table. */
let sessionId = null
let seq = 0

async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch('http://127.0.0.1:19789/mcp', { method: 'POST', headers, body: JSON.stringify(body) })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  if (text.includes('data:')) {
    const payload = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

const call = async (name, args = {}) =>
  (await post({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }))?.result

await post({ jsonrpc: '2.0', id: ++seq, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'view', version: '1' } } })
await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

const project = await call('manage_project', { action: 'list' })
console.log('project:', project?.active?.name ?? project?.name ?? JSON.stringify(project).slice(0, 200))

const tl = await call('get_timeline', {})
const doc = JSON.parse(tl.content[0].text)
console.log(`timeline ${doc.activeTimelineId} totalFrames=${doc.project.totalFrames}`)
for (const track of doc.tracks) {
  const clips = (track.clips ?? []).map((c) => `${c.clipId}[${c.type}] ${c.startFrame}..${c.endFrame} dur=${c.durationFrames} trim=${c.trimStartFrame}..${c.trimEndFrame} speed=${c.speed} '${(c.name ?? c.content ?? '').slice(0, 18)}'`)
  console.log(`  #${track.index} ${track.trackId} ${track.type} ${track.label ?? ''} hidden=${track.hidden} → ${clips.length} clip(s)`)
  for (const c of clips) console.log(`      ${c}`)
}
for (const g of doc.captionGroups ?? []) {
  console.log(`  captions ${g.clipGroupId ?? ''} → ${(g.clips ?? []).length} clips`)
}
