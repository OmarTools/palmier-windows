// One-off: undo the "UTF-8 read as Windows-1252, re-written as UTF-8" damage.
// Detection avoids literal non-ASCII: mojibake always begins with a Latin-1 byte
// letter followed by a CP1252 special (â€” / âœ“ / Ã© …).
import * as fs from 'node:fs'

const CP1252_TO_BYTE = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85],
  [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a],
  [0x2039, 0x8b], [0x0152, 0x8c], [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92],
  [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b], [0x0153, 0x9c],
  [0x017e, 0x9e], [0x0178, 0x9f],
])

const LOOKS_MOJIBAKE = /[\u00c2\u00c3\u00e2][\u0080-\u00bf\u0152\u0153\u0160\u0161\u017d\u017e\u0192\u02c6\u02dc\u2013\u2014\u2018\u2019\u201a\u201c\u201d\u201e\u2020\u2021\u2022\u2026\u2030\u2039\u203a\u20ac\u2122]/

for (const file of process.argv.slice(2)) {
  let text = fs.readFileSync(file, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (!LOOKS_MOJIBAKE.test(text)) {
    console.log('clean:', file)
    continue
  }
  const bytes = []
  let bad = null
  for (const ch of text) {
    const code = ch.codePointAt(0)
    if (code <= 0xff) bytes.push(code)
    else if (CP1252_TO_BYTE.has(code)) bytes.push(CP1252_TO_BYTE.get(code))
    else {
      bad = { ch, code }
      break
    }
  }
  if (bad) {
    console.error('FAILED:', file, 'char', JSON.stringify(bad.ch), 'U+' + bad.code.toString(16))
    continue
  }
  const repaired = Buffer.from(bytes).toString('utf8')
  fs.writeFileSync(file, repaired, 'utf8')
  console.log('repaired:', file)
}
