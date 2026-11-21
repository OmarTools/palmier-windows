/**
 * Finds the real content bounding box of a frame (drops baked-in black bars)
 * and reports where they are, so the video can be cropped to fill its card.
 *
 *   node scripts/find-bars.js <mediaPath> [sourceSeconds]
 */
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const FFMPEG = 'C:/Users/aottw/Documents/Default Project/palmier-windows/node_modules/ffmpeg-static/ffmpeg.exe'
const SRC = process.argv[2]
const SECONDS = Number(process.argv[3] || 5)

// ffmpeg -i with no output exits non-zero but prints the stream info on stderr
let probe = ''
try { execFileSync(FFMPEG, ['-hide_banner', '-i', SRC], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { probe = String(e.stderr || '') }
const m = probe.match(/Video:[^\n]*?(\d{2,5})x(\d{2,5})/)
const W = m ? Number(m[1]) : 0, H = m ? Number(m[2]) : 0

const tmp = path.join(os.tmpdir(), `bars-${Date.now()}.raw`)
execFileSync(FFMPEG, ['-y', '-ss', String(SECONDS), '-i', SRC, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', tmp], { stdio: 'pipe' })
const buf = fs.readFileSync(tmp)
// fall back to the raw byte count when the stream info could not be parsed
const w = W || Math.round(Math.sqrt((buf.length / 3) * (480 / 852)))
const h = H || Math.round((buf.length / 3) / w)
console.log(`source ${w}x${h}, raw bytes ${buf.length} (expect ${w * h * 3})`)

const LUMA = (x, y) => {
  const i = (y * w + x) * 3
  return 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]
}
const TH = 18
// column profile: fraction of rows that are non-black
const colCount = new Int32Array(w)
const rowCount = new Int32Array(h)
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    if (LUMA(x, y) > TH) { colCount[x]++; rowCount[y]++ }
  }
}
const firstCol = [...colCount].findIndex(c => c > h * 0.02)
const lastCol = w - 1 - [...colCount].reverse().findIndex(c => c > h * 0.02)
const firstRow = [...rowCount].findIndex(c => c > w * 0.02)
const lastRow = h - 1 - [...rowCount].reverse().findIndex(c => c > w * 0.02)

console.log(`content bbox: x ${firstCol}..${lastCol} (w ${lastCol - firstCol + 1}), y ${firstRow}..${lastRow} (h ${lastRow - firstRow + 1})`)
console.log(`crop fractions: left ${(firstCol / w).toFixed(4)}, right ${((w - 1 - lastCol) / w).toFixed(4)}, top ${(firstRow / h).toFixed(4)}, bottom ${((h - 1 - lastRow) / h).toFixed(4)}`)
console.log(`content aspect: ${((lastCol - firstCol + 1) / (lastRow - firstRow + 1)).toFixed(4)}`)
try { fs.unlinkSync(tmp) } catch {}
