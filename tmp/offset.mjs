/** Maps preview frame -> best-matching export frame, to detect local timeline offsets. */
import { spawn } from 'child_process'
import { createRequire } from 'module'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const require = createRequire(import.meta.url)
const FF = require('ffmpeg-static')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const W = 640, H = 360, S = W * H * 3
let sessionId = null
let seq = 0

async function rpc(method, params = {}, notification = false) {
  const body = notification ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: ++seq, method, params }
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch('http://127.0.0.1:19789/mcp', { method: 'POST', headers, body: JSON.stringify(body) })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (notification) return null
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  const payload = text.includes('data:')
    ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    : text
  const parsed = payload ? JSON.parse(payload) : null
  if (parsed?.error) throw new Error(`${method}: ${JSON.stringify(parsed.error)}`)
  return parsed?.result ?? null
}

async function capture(frame) {
  const r = await rpc('tools/call', { name: 'capture_frame', arguments: { timelineFrame: frame } })
  const t = r?.content?.find((c) => c.type === 'text')?.text ?? ''
  if (!t) throw new Error(`capture ${frame}: empty response → ${JSON.stringify(r).slice(0, 500)}`)
  return JSON.parse(t).path
}

function decode(input) {
  return new Promise((res, rej) => {
    const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input,
      '-vf', `scale=${W}:${H}:flags=bilinear,format=rgb24`, '-f', 'rawvideo', '-'], { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    p.on('error', rej)
    p.on('close', (c) => c === 0 ? res(Buffer.concat(chunks)) : rej(new Error('ffmpeg ' + c)))
  })
}

function mad(a, b) {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
  return sum / a.length
}

const summary = JSON.parse(fs.readFileSync(path.join(ROOT, 'tmp', 'fade-summary.json'), 'utf8'))
await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'offset', version: '0.0.1' },
})
await rpc('notifications/initialized', {}, true)
const which = process.argv[2] === 'A' ? summary.phaseA : summary.phaseB
const expBuf = await decode(which.export)
const count = Math.floor(expBuf.length / S)
const frames = [72, 74, 76, 78, 80, 82, 84, 86, 88]

console.log(`export frames=${count}`)
for (const f of frames) {
  const buf = Buffer.concat([(await decode(await capture(f))).subarray(0, S)])
  const scores = []
  for (let e = Math.max(0, f - 3); e <= Math.min(count - 1, f + 3); e++) {
    scores.push([e, mad(buf, expBuf.subarray(e * S, (e + 1) * S))])
  }
  scores.sort((x, y) => x[1] - y[1])
  const same = scores.find(([e]) => e === f)
  console.log(`p${f}: best=e${scores[0][0]}(${scores[0][1].toFixed(2)})  same-index=${same[1].toFixed(2)}  ${scores.map(([e, d]) => `${e}:${d.toFixed(1)}`).join(' ')}`)
}
