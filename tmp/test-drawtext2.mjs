// Multiline drawtext exactly as exporter.ts does it: textfile= with real newline bytes.
import { spawn } from 'child_process'
import { createRequire } from 'module'
import fs from 'fs'
import path from 'path'

const require = createRequire(import.meta.url)
const ff = require('ffmpeg-static')
const out = path.resolve('tmp')

function run(args) {
  return new Promise((resolve, reject) => {
    const ch = spawn(ff, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true })
    let err = ''
    ch.stderr.on('data', (d) => (err += d.toString()))
    ch.on('error', reject)
    ch.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(0, 400)))))
  })
}

// Two lines of very different width, centered in a 480px frame — if per-line alignment
// works, both rows center; if not, "II" starts where "MMMMMM" starts.
fs.writeFileSync(path.join(out, 'dt-lines.txt'), 'MMMMMM\nII')
await run([
  '-y', '-f', 'lavfi', '-i', 'color=black:s=480x200',
  '-vf',
  "drawtext=textfile='" + out.replace(/\\/g, '/').replace(':', '\\:') + "/dt-lines.txt':fontfile='C\\:/Windows/Fonts/arial.ttf':fontsize=48:fontcolor=white:x=(w-tw)/2:y=(h-th)/2",
  '-frames:v', '1', path.join(out, 'dt-center2.png')
])
console.log('ok')
