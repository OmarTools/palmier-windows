// Dev aid: the staged templates are string literals that must stay literal.
// `stageUiForShot`, `homeProbe` and `folderProbe` may contain neither a backtick nor `${`,
// because either one silently ends or interpolates the script the app injects. A stray
// backtick would break the build anyway (the template would not parse), so the check that
// matters here is `${` — plus a length read, which tells a whole template from a truncated
// one.
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const src = fs.readFileSync(path.join(root, 'src', 'main', 'index.ts'), 'utf8')

/**
 * `[name, marker, how]`:
 *  - `decl`   — the marker is a declaration; the first backtick after it opens the body.
 *  - `tick`   — the marker already carries that opening backtick.
 *  - `anchor` — the marker is a unique line *inside* the body; the opening backtick is the
 *               last one before it. Used for `homeopen`, whose indentation moved when #12
 *               chained the click behind the probe (a fixed `executeJavaScript(\n   `(() => {`
 *               marker would then MISS and report nothing rather than report a violation).
 */
const checks = [
  ['stageUiForShot', 'function stageUiForShot', 'decl'],
  ['homeProbe', 'const homeProbe = `', 'tick'],
  ['homeopen', `const cards = [...document.querySelectorAll('[data-card][data-accessible="1"]')]`, 'anchor'],
  ['folderProbe', 'const folderProbe = `', 'tick']
]

let bad = 0
for (const [name, marker, how] of checks) {
  const i = src.indexOf(marker)
  if (i < 0) {
    console.log(`MISSING  ${name}`)
    bad++
    continue
  }
  const start =
    how === 'tick' ? i + marker.length
      : how === 'anchor' ? src.lastIndexOf('`', i) + 1
        : src.indexOf('`', i) + 1
  const end = src.indexOf('`', start)
  const body = src.slice(start, end)
  const line = src.slice(0, i).split('\n').length
  const backticks = (body.match(/`/g) || []).length
  const braces = (body.match(/\$\{/g) || []).length
  const ok = backticks === 0 && braces === 0
  if (!ok) bad++
  console.log(
    `${ok ? 'OK      ' : 'VIOLATION'} ${name.padEnd(16)} line ${String(line).padEnd(6)} ` +
    `len ${String(body.length).padEnd(7)} backticks ${backticks} \${ ${braces}`
  )
}
process.exit(bad ? 1 : 0)
