/**
 * Differ for the fade smoke test — decodes each captured preview frame and the same frame
 * of the exported MP4, then reports the mean absolute RGB difference (0-255).
 *
 *   node scripts/fade-diff.mjs
 *
 * Reads tmp/fade-summary.json (written by scripts/fade-smoke.mjs). Fade-free control
 * frames give the noise floor; every fade frame should sit close to it. A fade that the
 * exporter skipped shows up as a large number (e.g. a black preview frame against a
 * fully-opaque exported one).
 */
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const require = createRequire(import.meta.url)
const FF = require('ffmpeg-static')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const W = 640
const H = 360
const STRIDE = W * H * 3

function allFrames(input) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
      '-vf', `scale=${W}:${H}:flags=bilinear,format=rgb24`,
      '-f', 'rawvideo', '-'
    ]
    const p = spawn(FF, args, { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    p.on('error', reject)
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`${path.basename(input)}: ffmpeg exited ${code}: ${err.slice(-400)}`))
      const buf = Buffer.concat(chunks)
      if (buf.length < STRIDE) return reject(new Error(`${path.basename(input)}: only ${buf.length} bytes of ${STRIDE}`))
      const count = Math.floor(buf.length / STRIDE)
      resolve({ buf, count })
    })
  })
}

function meanAbsDiff(a, b) {
  if (a.length !== b.length) return Number.NaN
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
  return sum / a.length
}

const CONTROLS = new Set([25, 80, 85, 90, 100])

async function comparePhase(label, phase) {
  const frames = Object.keys(phase.captures).map(Number).sort((a, b) => a - b)
  const exported = await allFrames(phase.export)
  const rows = []
  for (const frame of frames) {
    if (frame >= exported.count) {
      rows.push({ frame, diff: Number.NaN, note: `export only has ${exported.count} frames` })
      continue
    }
    const preview = await allFrames(phase.captures[frame])
    const d = meanAbsDiff(preview.buf.subarray(0, STRIDE), exported.buf.subarray(frame * STRIDE, (frame + 1) * STRIDE))
    rows.push({ frame, diff: d, control: CONTROLS.has(frame) })
  }
  const controls = rows.filter((r) => r.control && Number.isFinite(r.diff))
  const fades = rows.filter((r) => !r.control && Number.isFinite(r.diff))
  const avg = (list) => (list.length ? list.reduce((s, r) => s + r.diff, 0) / list.length : Number.NaN)

  console.log(`\n—— ${label} ——————————————————————————`)
  for (const r of rows) {
    const flag = Number.isFinite(r.diff) ? '' : '  ✗'
    console.log(`  frame ${String(r.frame).padStart(3)}  Δ=${r.diff.toFixed(2)}${r.control ? '  (control)' : ''}${flag}`)
  }
  console.log(`  control avg=${avg(controls).toFixed(2)}   fade avg=${avg(fades).toFixed(2)}   worst fade=${fades.length ? Math.max(...fades.map((r) => r.diff)).toFixed(2) : 'n/a'}`)
  return { label, rows, controlAvg: avg(controls), fadeAvg: avg(fades) }
}

async function main() {
  const summaryPath = path.join(ROOT, 'tmp', 'fade-summary.json')
  if (!fs.existsSync(summaryPath)) {
    console.error('missing tmp/fade-summary.json — run scripts/fade-smoke.mjs first')
    process.exitCode = 1
    return
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
  const results = []
  results.push(await comparePhase('A: fades', summary.phaseA))
  results.push(await comparePhase('B: transition + fade', summary.phaseB))

  const out = path.join(ROOT, 'tmp', 'fade-diff.json')
  fs.writeFileSync(out, JSON.stringify(results, null, 2))
  console.log(`\nwrote ${out}`)
}

main().catch((e) => {
  console.error('❌ fade diff failed:', e)
  process.exitCode = 1
})
