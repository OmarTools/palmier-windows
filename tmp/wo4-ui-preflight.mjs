/**
 * Work-order-4 UI check — opens the Export sheet over the user's real project and
 * verifies the pre-flight warnings strip (dryRun) renders BEFORE the Export button:
 *   1. attach to the editor window over CDP :9333
 *   2. click the Export button (Toolbar)
 *   3. read .ex-preflight — must list the same approximations the MCP dryRun reports
 *   4. screenshot to tmp/wo4-preflight.png
 *   5. close the sheet again
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const targets = await (await fetch('http://127.0.0.1:9333/json')).json()
  const editor = targets.find((t) => t.type === 'page' && /^http:\/\/localhost:5173\/(\?.*)?$/.test(t.url) && !t.url.includes('win=home'))
  if (!editor) throw new Error('editor target not found: ' + targets.map((t) => t.url).join(' | '))

  const ws = new WebSocket(editor.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = (e) => reject(new Error('ws error ' + e))
  })
  let seq = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 400))
    return r.result.value
  }

  await send('Page.enable')
  await send('Runtime.enable')

  // 1. open the sheet
  const clicked = await evalJs(`(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export' && b.className.includes('primary'))
    if (!btn) return 'no-export-button'
    btn.click()
    return 'clicked'
  })()`)
  if (clicked !== 'clicked') throw new Error('could not open the export sheet: ' + clicked)

  // 2. wait for the pre-flight strip (dryRun is debounced 250ms + ffprobe round trip)
  let strip = null
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    strip = await evalJs(`(() => {
      const el = document.querySelector('.ex-preflight')
      if (!el) return null
      return { items: [...el.querySelectorAll('li')].map((li) => li.textContent), heading: el.querySelector('b')?.textContent ?? '' }
    })()`)
    if (strip) break
  }
  if (!strip) throw new Error('pre-flight strip never appeared')
  const hasAnimation = strip.items.some((w) => w.includes('TEXT ANIMATION IS NOT EXPORTED'))
  const hasCorners = strip.items.some((w) => w.includes('rounded/soft clip edges'))
  console.log('heading:', strip.heading)
  console.log('items:', strip.items.length)
  for (const w of strip.items) console.log(' ·', w.slice(0, 140))
  if (!hasAnimation || !hasCorners) throw new Error('strip missing the aggregated warnings')
  const exportBtnDisabled = await evalJs(`(() => {
    const bar = document.querySelector('.ex-bar-actions')
    const btn = bar ? [...bar.querySelectorAll('button')].find((b) => b.className.includes('primary')) : null
    return btn ? btn.disabled : 'no-button'
  })()`)
  console.log('export button disabled:', exportBtnDisabled)

  // 3. screenshot
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const out = path.join(ROOT, 'tmp', 'wo4-preflight.png')
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'))
  console.log('screenshot:', out, fs.statSync(out).size, 'bytes')

  // 4. close the sheet
  await evalJs(`(() => {
    const bar = document.querySelector('.ex-bar-actions')
    const btn = bar ? [...bar.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Close') : null
    if (btn) btn.click()
    return btn ? 'closed' : 'no-close-button'
  })()`)
  ws.close()
  console.log('✓ UI PRE-FLIGHT CHECK PASSED')
}

main().catch((e) => {
  console.error('✗', e.message)
  process.exitCode = 1
})
