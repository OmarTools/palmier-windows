/** Ad-hoc pixel forensics: is a frame a uniform darkening of another, or new content? */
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

function stats(a, b) {
  let sum = 0, n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i] - b[i])
    if (b[i] > 25) { const x = b[i], y = a[i]; sx += x; sy += y; sxx += x * x; sxy += x * y; n++ }
  }
  const slope = n ? (n * sxy - sx * sy) / (n * sxx - sx * sx) : NaN
  const intercept = n ? (sy - slope * sx) / n : NaN
  // residual of the best-fit line, i.e. how close is a to slope*b+intercept
  let resid = 0
  if (n) {
    for (let i = 0; i < a.length; i++) if (b[i] > 25) resid += Math.abs(a[i] - (slope * b[i] + intercept))
    resid /= n
  }
  return { mad: sum / a.length, slope: +slope.toFixed(4), intercept: +intercept.toFixed(2), resid: +resid.toFixed(2), n }
}

const [f1, f2, label] = process.argv.slice(2)
const [a, b] = await Promise.all([raw(f1), raw(f2)])
const s = stats(a, b)
console.log(`${label}: MAD=${s.mad.toFixed(2)}  fit a≈${s.slope}*b+${s.intercept}  residual=${s.resid}`)
