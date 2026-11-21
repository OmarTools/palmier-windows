/**
 * Per-pixel alpha forensics for the dipToColor window.
 *
 * In the window the frame is a linear blend of known ingredients, so alpha can be
 * solved per pixel:  E = a·F + (1−a)·B. For each side (preview capture vs export)
 * and each candidate source frame we estimate the median alpha and the residual
 * MAD, which separates "alpha is wrong" from "content is a frame off".
 *
 *   node tmp/alpha.mjs
 */
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const FF = require('ffmpeg-static')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const W = 640, H = 360, S = W * H * 3
const DIP = [0xff, 0x88, 0x00]
const FPS = 30

function decode(input, { frame, vf = [] } = {}) {
  const chain = []
  if (frame !== undefined) chain.push(`select=eq(n\\,${frame})`)
  chain.push(...vf, `scale=${W}:${H}:flags=bicubic`, 'format=rgb24')
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input,
    '-vf', chain.join(','), '-vsync', '0', '-frames:v', '1', '-f', 'rawvideo', '-']
  return new Promise((res, rej) => {
    const p = spawn(FF, args, { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    p.on('error', rej)
    p.on('close', (c) => c === 0 ? res(Buffer.concat(chunks).subarray(0, S)) : rej(new Error(`ffmpeg ${c} for ${input}`)))
  })
}

function solid(rgb) { return Buffer.alloc(S).map((_, i) => rgb[i % 3]) }

/** median alpha + residual MAD over pixels where fg/bg differ enough to be informative */
function fit(E, F, B) {
  const vals = [], res = []
  for (let i = 0; i < S; i += 3) {
    for (let c = 0; c < 3; c++) {
      const d = F[i + c] - B[i + c]
      if (Math.abs(d) < 60) continue
      const a = (E[i + c] - B[i + c]) / d
      if (a < -0.5 || a > 1.5) continue
      vals.push(a)
      res.push(Math.abs(E[i + c] - (a * F[i + c] + (1 - a) * B[i + c])))
    }
  }
  if (!vals.length) return { a: NaN, mad: NaN, n: 0 }
  vals.sort((x, y) => x - y); res.sort((x, y) => x - y)
  const med = (arr) => arr[arr.length >> 1]
  return { a: med(vals), mad: med(res), n: vals.length }
}

const summary = JSON.parse(fs.readFileSync(path.join(ROOT, 'tmp', 'xfade-summary.json'), 'utf8'))
const dip = summary.runs.find((r) => r.type === 'dipToColor')
if (!dip?.export) { console.error('no dipToColor export in summary'); process.exit(1) }
const src = path.join(ROOT, 'tmp', 'smoke.mp4')
const dipC = solid(DIP)

/** frame → what the window says: 52 = dip over outgoing, 58 = incoming over dip */
const CASES = [
  {
    frame: 52, expect: 0.9333,
    label: 'dip layer over outgoing',
    fg: { kind: 'const' }, // F = dip colour
    bg: { kind: 'src' },   // B = outgoing source frame == timeline frame
  },
  {
    frame: 58, expect: 0.7333,
    label: 'incoming over dip layer',
    fg: { kind: 'src' },   // F = incoming source frame = timeline frame + 30
    bg: { kind: 'const' },
  },
]

for (const c of CASES) {
  console.log(`\n— frame ${c.frame} (${c.label}) expect α≈${c.expect} —`)
  const E = await decode(dip.export, { frame: c.frame })
  const P = await decode(dip.captures[c.frame])
  const candidates = c.frame === 52 ? [51, 52, 53] : [87, 88, 89]
  for (const [side, img] of [['export', E], ['preview', P]]) {
    const rows = []
    for (const sn of candidates) {
      const srcBuf = await decode(src, { frame: sn })
      const F = c.fg.kind === 'const' ? dipC : srcBuf
      const B = c.bg.kind === 'const' ? dipC : srcBuf
      const { a, mad, n } = fit(img, F, B)
      rows.push(`  ${side} src=${sn}: α=${a.toFixed(3)}  MAD=${mad.toFixed(1)}  n=${n}`)
    }
    console.log(rows.join('\n'))
  }
}
