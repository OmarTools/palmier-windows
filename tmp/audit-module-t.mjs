// Audit: `t()`/`tx()` calls that run at MODULE LOAD (before `loadCatalog()` in
// main.tsx) — their results freeze to the English key. Heuristic: a column-0 `const`
// whose initializer is NOT an arrow/function expression, followed (before the next
// column-0 statement) by a t(/tx( call.
import fs from 'node:fs'
import path from 'node:path'

const dir = 'src/renderer'
let total = 0
for (const f of fs.readdirSync(dir)) {
  if (!/\.(ts|tsx)$/.test(f) || f.endsWith('.test.ts')) continue
  const lines = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    const m = /^((?:export )?const )([A-Za-z0-9_$]+)(?:\s*:[^=]*)?\s*=\s*(.*)$/.exec(l)
    if (m) {
      const head = m[3]
      // arrow/function initializers re-run at call time — safe
      const isFn = /=>\s*[{(]|\bfunction\b|^\s*\(/.test(head) && /=>|function/.test(head)
      if (!isFn) {
        // scan the statement block until the next column-0 line
        let j = i
        let found = []
        let cur = head
        while (j < lines.length && (j === i || !/^\S/.test(lines[j]))) {
          if (/\b(tx?|tf)\(/.test(lines[j])) found.push(j + 1)
          j++
          if (j < lines.length) cur += ' ' + lines[j]
        }
        if (found.length && !/=>|function/.test(head)) {
          total += found.length
          console.log(`${f}:${found[0]}  ${m[2]} = … (${found.length} call site(s): ${found.join(', ')})`)
        }
      }
      i++
      continue
    }
    i++
  }
}
console.log(total === 0 ? 'no module-scope t() calls found' : `TOTAL: ${total} module-scope call site(s)`)
