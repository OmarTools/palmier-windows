import fs from 'node:fs'
const s = fs.readFileSync(process.argv[2], 'utf8')
let idx = -1, n = 0
while ((idx = s.indexOf('x264', idx + 1)) >= 0 && n < 6) {
  n++
  console.log('--- occurrence', n, '---')
  console.log(s.slice(Math.max(0, idx - 400), Math.min(s.length, idx + 2600)))
}
