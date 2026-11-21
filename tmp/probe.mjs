/** Block-wise diff + wide best-match search between a preview capture and an export. */
import { spawn } from 'child_process'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const FF = require('ffmpeg-static')
const W = 640, H = 360, S = W * H * 3

function raw(input) {
  return new Promise((res, rej) => {
    const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input,
      '-vf', `scale=${W}:${H}:flags=bilinear,format=rgb24`, '-f', 'rawvideo', '-'], { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    p.on('error', rej)
    p.on('close', (c) => c === 0 ? res(Buffer.concat(chunks).subarray(0, S)) : rej(new Error('ffmpeg ' + c)))
  })
}

function mad(a, b) {
  let s = 0
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i])
  return s / a.length
}

/** mean |a-b| over a COLS x ROWS grid, printed as a heat map */
function grid(a, b, cols = 16, rows = 9) {
  const cw = Math.floor(W / cols), ch = Math.floor(H / rows)
  const out = []
  for (let r = 0; r < rows; r++) {
    const row = []
    for (let c = 0; c < cols; c++) {
      let s = 0, n = 0
      for (let y = r * ch; y < (r + 1) * ch; y++) {
        for (let x = c * cw; x < (c + 1) * cw; x++) {
          const i = (y * W + x) * 3
          s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
          n += 3
        }
      }
      row.push(s / n)
    }
    out.push(row)
  }
  return out
}

const [prevPath, expPath, centerStr, rangeStr] = process.argv.slice(2)
const center = Number(centerStr)
const range = Number(rangeStr ?? 4)
const preview = await raw(prevPath)

const search = []
for (let f = Math.max(0, center - range); f <= center + range; f++) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', expPath,
    '-vf', `select=eq(n\\,${f}),scale=${W}:${H}:flags=bilinear,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-']
  const buf = await new Promise((res, rej) => {
    const p = spawn(FF, args, { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    p.on('error', rej)
    p.on('close', (c) => (c === 0 ? res(Buffer.concat(chunks)) : rej(new Error('ffmpeg ' + c))))
  })
  if (buf.length >= S) search.push([f, mad(preview, buf.subarray(0, S))])
}
search.sort((x, y) => x[1] - y[1])
console.log('best matches: ' + search.slice(0, 5).map(([f, d]) => `${f}:${d.toFixed(2)}`).join('  '))

const same = search.find(([f]) => f === center)
if (same) {
  const buf = await new Promise((res, rej) => {
    const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-i', expPath,
      '-vf', `select=eq(n\\,${center}),scale=${W}:${H}:flags=bilinear,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'], { windowsHide: true })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    p.on('error', rej)
    p.on('close', (c) => (c === 0 ? res(Buffer.concat(chunks)) : rej(new Error('ffmpeg ' + c))))
  })
  const g = grid(preview, buf.subarray(0, S))
  console.log(`block |preview-export| at frame ${center} (cols=16):`)
  for (const row of g) console.log('  ' + row.map((v) => v.toFixed(1).padStart(5)).join(''))
}
