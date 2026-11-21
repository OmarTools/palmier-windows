/**
 * Polls manage_exports until the given job finishes, then prints the result.
 *   node scripts/wait-export.js <jobId> [timeoutSeconds]
 */
const JOB = process.argv[2]
const LIMIT = Number(process.argv[3] || 900)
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
;(async () => {
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wait', version: '1' } } })
  await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  const t0 = Date.now()
  for (;;) {
    const r = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'manage_exports', arguments: { action: 'list' } } })
    const txt = r?.result?.content?.find(c => c.type === 'text')?.text ?? '{}'
    let data; try { data = JSON.parse(txt) } catch { console.log(txt.slice(0, 800)); return }
    const jobs = data.jobs || data.exports || []
    const job = jobs.find(j => j.jobId === JOB) || jobs[0]
    if (!job) { console.log('no jobs:', JSON.stringify(data).slice(0, 500)); return }
    const st = job.status || job.state
    if (st === 'done' || st === 'completed' || st === 'finished' || st === 'error' || st === 'failed' || st === 'canceled') {
      console.log(`FINAL status=${st} after ${((Date.now() - t0) / 1000).toFixed(0)}s`)
      console.log(JSON.stringify(job, null, 2))
      return
    }
    if ((Date.now() - t0) / 1000 > LIMIT) { console.log('TIMEOUT waiting'); console.log(JSON.stringify(job, null, 2)); return }
    await new Promise(r => setTimeout(r, 5000))
  }
})().catch(e => { console.error('ERR', e.message); process.exitCode = 1 })
