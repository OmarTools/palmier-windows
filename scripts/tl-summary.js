/**
 * Prints a compact, readable summary of the active timeline's tracks and clips.
 *   node scripts/tl-summary.js
 */
let sid = null
const URL = 'http://127.0.0.1:19789/mcp'
async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(URL, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id'); if (s) sid = s
  const text = await res.text()
  const payload = text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('')
  return payload ? JSON.parse(payload) : (text.trim() ? JSON.parse(text) : null)
}
const fmt = (f) => `${(f / 30).toFixed(1)}s`
;(async () => {
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sum', version: '1' } } })
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  const r = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_timeline', arguments: {} } })
  const d = JSON.parse(r.result.content.find(c => c.type === 'text').text)
  console.log(`project ${d.project.width}x${d.project.height} @${d.project.fps}  ${d.project.durationSeconds}s / ${d.project.totalFrames}f`)
  console.log(`captionGroups: ${JSON.stringify(d.captionGroups || d.captions || 'n/a')}`)
  for (const t of d.tracks) {
    console.log(`\n[${t.index}] ${t.label} (${t.trackId}) type=${t.type} hidden=${t.hidden} muted=${t.muted} clips=${t.totalClips}`)
    for (const c of t.clips.slice(0, 6)) {
      const extra = c.type === 'caption' ? '' : `  ${JSON.stringify(c.transform || {})}`
      console.log(`    - ${c.clipId} ${c.type} ${fmt(c.startFrame)}..${fmt(c.endFrame)} "${(c.name || c.text || '').slice(0, 40)}"${extra}`)
    }
    if (t.clips.length > 6) console.log(`    ... +${t.clips.length - 6} more`)
  }
  // caption groups live at the top level in some builds
  for (const k of Object.keys(d)) if (/caption/i.test(k)) console.log(`\ntop-level ${k}:`, JSON.stringify(d[k]).slice(0, 300))
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1 })
