/**
 * Differ for the transition smoke test — compares each captured preview frame with the
 * same frame of the exported MP4 (mean absolute RGB difference, 0-255).
 *
 *   node scripts/xfade-diff.mjs
 *
 * Reads tmp/xfade-summary.json (written by scripts/transition-smoke.mjs). Frame 40 sits
 * before the window and 64 after it, so those two act as the noise floor for the frames
 * that are actually mid-transition.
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
    const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input,
      '-vf', `scale=${W}:${H}:flags=bilinear,format=rgb24`, '-f', 'rawvideo', '-'], { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    p.on('error', reject)
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`${input}: ffmpeg exited ${code}: ${err.slice(-400)}`))
      resolve(Buffer.concat(chunks))
    })
  })
}

function meanAbsDiff(a, b) {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
  return sum / a.length
}

async function main() {
  const summaryPath = path.join(ROOT, 'tmp', 'xfade-summary.json')
  if (!fs.existsSync(summaryPath)) {
    console.error('missing tmp/xfade-summary.json — run scripts/transition-smoke.mjs first')
    process.exitCode = 1
    return
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
  const results = []

  for (const run of summary.runs) {
    const exp = await allFrames(run.export)
    const rows = []
    for (const [frameStr, capture] of Object.entries(run.captures)) {
      const frame = Number(frameStr)
      const prev = (await allFrames(capture)).subarray(0, STRIDE)
      if ((frame + 1) * STRIDE > exp.length) {
        rows.push({ frame, diff: Number.NaN })
        continue
      }
      rows.push({ frame, diff: meanAbsDiff(prev, exp.subarray(frame * STRIDE, (frame + 1) * STRIDE)) })
    }
    rows.sort((a, b) => a.frame - b.frame)
    const edge = rows.filter((r) => r.frame === 40 || r.frame === 64)
    const mid = rows.filter((r) => r.frame !== 40 && r.frame !== 64)
    const avg = (list) => (list.length ? list.reduce((s, r) => s + r.diff, 0) / list.length : Number.NaN)
    console.log(`\n—— ${run.type} ——————————————————————————`)
    for (const r of rows) {
      const edgeTag = r.frame === 40 || r.frame === 64 ? '  (edge)' : ''
      console.log(`  frame ${String(r.frame).padStart(3)}  Δ=${Number.isFinite(r.diff) ? r.diff.toFixed(2) : 'n/a'}${edgeTag}`)
    }
    console.log(`  edge avg=${avg(edge).toFixed(2)}   mid avg=${avg(mid).toFixed(2)}   warnings=${run.warnings.length}`)
    results.push({ type: run.type, rows, edgeAvg: avg(edge), midAvg: avg(mid), warnings: run.warnings })
  }

  const out = path.join(ROOT, 'tmp', 'xfade-diff.json')
  fs.writeFileSync(out, JSON.stringify(results, null, 2))
  console.log(`\nwrote ${out}`)
}

main().catch((e) => {
  console.error('❌ xfade diff failed:', e)
  process.exitCode = 1
})
