// Item 1 verification — Home project card thumbnails:
//  1. backfill state: the smoke package reports hasThumbnail, thumbnail.jpg is on disk
//     (>1 KB), and its card renders a loaded palmier:// image (not the placeholder).
//  2. live `home:thumbs` path: copy a package (fresh path = unknown to this session's
//     once-per-session cache), open it (registers it in Recents), list Home — backfill
//     schedules the copy, bytes land, the event arrives → grid re-lists → the card
//     flips placeholder → loaded image.
//  3. no broken images anywhere in the grid. Screenshot: tmp/ui-86-home-thumbs.png.
// Cleanup reopens smoke, removes the copy's registry row and deletes the copy dir.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const PRO_FS = 'C:\\Users\\aottw\\Documents\\Palmier Pro'
const SMOKE = 'Smoke 1791374140185'

let failures = 0
const ok = (m) => console.log('  ok  ' + m)
const bad = (m) => {
  failures++
  console.log('FAIL  ' + m)
}
const assert = (c, m) => (c ? ok(m) : bad(m))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const smokePath = `${PRO_FS}\\${SMOKE}.palmier`

// --- Phase 0: a copy of a package with reachable media (fresh path) --------------
function findSource() {
  const dirs = fs
    .readdirSync(PRO_FS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.endsWith('.palmier'))
    .map((d) => path.join(PRO_FS, d.name))
  for (const dir of dirs) {
    // a present thumbnail proves this source's media actually generates frames
    if (!fs.existsSync(path.join(dir, 'thumbnail.jpg'))) continue
    const mj = path.join(dir, 'media.json')
    if (!fs.existsSync(mj)) continue
    let entries
    try {
      entries = JSON.parse(fs.readFileSync(mj, 'utf8')).entries || []
    } catch {
      continue
    }
    const ext = entries.filter((e) => e.source && e.source.external)
    if (ext.length && ext.every((e) => fs.existsSync(e.source.external.absolutePath))) return dir
  }
  return null
}
const src = findSource()
if (!src) {
  console.error('no package with a reachable-media thumbnail found to copy')
  process.exit(1)
}
const copyDir = path.join(PRO_FS, `ThumbProbe ${Date.now()}.palmier`)
fs.cpSync(src, copyDir, { recursive: true })
// the copy must START without a card image, or backfill has nothing to schedule
fs.rmSync(path.join(copyDir, 'thumbnail.jpg'), { force: true })
const copyName = path.basename(copyDir, '.palmier')
console.log('copied', path.basename(src), '→', copyName)

// --- CDP attach ------------------------------------------------------------------
let editorTab = null
let homeTab = null
let summoned = false
for (let i = 0; i < 120 && !(editorTab && homeTab); i++) {
  try {
    const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
    editorTab = list.find((x) => x.type === 'page' && !x.url.includes('win=')) || null
    homeTab = list.find((x) => x.type === 'page' && x.url.includes('win=home')) || null
  } catch {
    /* electron not up yet */
  }
  if (editorTab && !homeTab && !summoned && i >= 8) {
    // No Home yet (staged boot) — closing the project makes main fall back to it.
    try {
      const ed = await attach(editorTab)
      const r = await ed.ev(
        `window.palmier.invokeTool('manage_project', { action: 'close' }).then(function (x) { return JSON.stringify(x) }).catch(function (e) { return 'THREW ' + String(e) })`
      )
      console.log('manage_project close →', r)
      ed.ws.close()
      summoned = !r || (!String(r).includes('THREW') && !String(r).includes('"ok":false') && !String(r).includes('"error"'))
    } catch (e) {
      console.log('summon failed (will retry next pass):', e.message)
    }
  }
  if (!(editorTab && homeTab)) await sleep(500)
}
if (!editorTab || !homeTab) {
  console.error('editor/home tabs not found — is the dev app running?')
  process.exit(1)
}

async function attach(tab) {
  const ws = new WebSocket(tab.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  let id = 0
  const pend = new Map()
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id)
      pend.delete(m.id)
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result)
    }
  })
  const call = (method, params = {}) =>
    new Promise((res, rej) => {
      const n = ++id
      pend.set(n, { resolve: res, reject: rej })
      ws.send(JSON.stringify({ id: n, method, params }))
    })
  const ev = async (expr) => {
    try {
      const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
      return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
    } catch {
      return null
    }
  }
  return { ws, call, ev }
}
const home = await attach(homeTab)
await home.call('Page.enable').catch(() => {})

const until = async (fn, ms, step = 400) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v && !String(v).startsWith('EXC') && v !== null) return v
    await sleep(step)
  }
  return null
}
const listEntries = async () => JSON.parse((await home.ev(`window.palmier.homeList().then(JSON.stringify)`)) || '[]')
const entryOf = (entries, p) => entries.find((e) => e.path === p || e.path.replace(/\//g, '\\') === p)

// Card state for a package path: image present + decoded, plus grid-wide totals.
const domStats = async (cardPath) =>
  JSON.parse(
    (await home.ev(`(function () {
      var imgs = Array.prototype.slice.call(document.querySelectorAll('img.home-thumb-img'))
      var cards = document.querySelectorAll('.home-card[data-path]')
      var card = null
      for (var i = 0; i < cards.length; i++) if (cards[i].getAttribute('data-path') === ${JSON.stringify(cardPath)}) { card = cards[i]; break }
      var img = card ? card.querySelector('img.home-thumb-img') : null
      return JSON.stringify({
        imgs: imgs.length,
        loaded: imgs.filter(function (i) { return i.complete && i.naturalWidth > 0 }).length,
        broken: imgs.filter(function (i) { return i.complete && i.naturalWidth === 0 }).length,
        cardHasImg: !!img,
        cardImgLoaded: !!(img && img.complete && img.naturalWidth > 0)
      })
    })()`)) || '{}'
  )

// --- Phase 1: arm the live `home:thumbs` channel + settle the grid ---------------
// Always tear down a previous run's subscription first: the guard can't be
// `__thumbEvents` alone — the array survives its unsubscribe.
await home.ev(`(function () {
  if (window.__thumbOff) { try { window.__thumbOff() } catch (e) {} }
  window.__thumbEvents = []
  window.__thumbOff = window.palmier.onHomeThumbs(function () { window.__thumbEvents.push(Date.now()) })
  var input = document.querySelector('.home-search-input')
  if (input && input.value) {
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, '')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  return 'armed'
})()`)
ok('home:thumbs listener armed + grid settled (search cleared, Escape)')

// --- Phase 2: backfill state — smoke package ------------------------------------
const smoke = await until(async () => {
  const es = await listEntries()
  const e = entryOf(es, smokePath)
  return e && e.hasThumbnail ? 'ready' : null
}, 30000, 1000)
const smokeEntry = entryOf(await listEntries(), smokePath)
assert(smoke === 'ready', `smoke entry reports hasThumbnail=true after backfill (got ${smokeEntry && smokeEntry.hasThumbnail})`)
const thumbFile = path.join(smokePath, 'thumbnail.jpg')
const st = fs.existsSync(thumbFile) ? fs.statSync(thumbFile) : null
assert(!!st && st.size > 1000, `thumbnail.jpg exists on disk (${st ? st.size : 0} bytes)`)

// --- Phase 3: card DOM — loaded image, no broken imgs --------------------------
const smokeEntryPath = (smokeEntry && smokeEntry.path) || smokePath
let d = await until(async () => {
  const s = await domStats(smokeEntryPath)
  return s && s.cardImgLoaded ? s : null
}, 20000, 600)
d = d || {}
assert(d.cardHasImg === true, 'smoke card renders <img class="home-thumb-img"> (not the placeholder)')
assert(d.cardImgLoaded === true, 'smoke thumbnail image actually decoded (palmier:// protocol served bytes)')
assert((d.broken || 0) === 0, `no broken images in the grid (broken=${d.broken})`)
assert((d.loaded || 0) >= 1, `at least one loaded card image (loaded=${d.loaded})`)

// --- Phase 4: live write → `home:thumbs` event → card flips ---------------------
// Drain any straggler events (5 s of silence), so a rise after this point can only
// come from the copy's generation below.
const countEvents = async () => Number((await home.ev(`String((window.__thumbEvents || []).length)`)) || '0')
{
  const t0 = Date.now()
  let last = -1
  let stable = 0
  while (stable < 5 && Date.now() - t0 < 60000) {
    const n = await countEvents()
    stable = n === last ? stable + 1 : 0
    last = n
    await sleep(1000)
  }
  console.log(`existing events drained (count=${last})`)
}
const count0 = await countEvents()

// Register the copy by opening it (editor, main's `manage_project open` path).
if (!editorTab) {
  console.error('editor tab vanished')
  process.exit(1)
}
const ed = await attach(editorTab)
const opened = await ed.ev(
  `window.palmier.projectOpen(${JSON.stringify(copyDir)}).then(function (r) { return JSON.stringify(r) }).catch(function (e) { return 'THREW ' + String(e) })`
)
console.log('projectOpen(copy) →', opened)
assert(!!opened && !String(opened).includes('THREW'), 'copy opened (registers it in Recents)')

const candBefore = entryOf(await listEntries(), copyDir) // ← the list that schedules it
assert(!!candBefore && candBefore.hasThumbnail === false, `copy entry appears with hasThumbnail=false (got ${JSON.stringify(candBefore && candBefore.hasThumbnail)})`)
const beforeStats = await domStats((candBefore && candBefore.path) || copyDir)
assert(beforeStats.cardHasImg !== true, 'copy card has no image yet (placeholder until the bytes land)')

let events = count0
for (let i = 0; i < 90 && events <= count0; i++) {
  events = await countEvents()
  if (events <= count0) {
    await home.ev(`window.palmier.homeList().then(function (e) { return e.length })`)
    await sleep(1000)
  }
}
assert(events > count0, `home:thumbs event fired after bytes landed (${count0} → ${events})`)

const candAfter = await until(async () => {
  const e = entryOf(await listEntries(), copyDir)
  return e && e.hasThumbnail ? e : null
}, 30000, 1000)
assert(!!candAfter && candAfter.hasThumbnail === true, 'copy entry flipped to hasThumbnail=true after the event')
const copyThumb = path.join(copyDir, 'thumbnail.jpg')
assert(fs.existsSync(copyThumb) && fs.statSync(copyThumb).size > 1000, `copy thumbnail.jpg written (${fs.existsSync(copyThumb) ? fs.statSync(copyThumb).size : 0} bytes)`)

const candCard = await until(async () => {
  const s = await domStats((candAfter && candAfter.path) || copyDir)
  return s && s.cardImgLoaded ? 'loaded' : null
}, 20000, 500)
assert(candCard === 'loaded', `copy card flipped placeholder → loaded image after the event (got ${candCard || 'still placeholder'})`)

// --- Phase 5: screenshot -------------------------------------------------------
const raiseWindows = () => {
  const ps = [
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\' -Name W -Namespace U | Out-Null;',
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 })
  } catch (e) {
    console.log('window raise skipped: ' + e.message)
  }
}
await home.call('Page.bringToFront').catch(() => {})
raiseWindows()
await sleep(600)
await home.call('Page.captureScreenshot', { format: 'png' }).catch(() => null)
await sleep(500)
const shot = await home.call('Page.captureScreenshot', { format: 'png' })
fs.writeFileSync('tmp/ui-86-home-thumbs.png', Buffer.from(shot.data, 'base64'))
ok('wrote tmp/ui-86-home-thumbs.png')

// --- Cleanup: sane app state (smoke open) + the copy is gone -------------------
const back = await ed.ev(
  `window.palmier.projectOpen(${JSON.stringify(smokePath)}).then(function (r) { return JSON.stringify(r) }).catch(function (e) { return 'THREW ' + String(e) })`
)
console.log('projectOpen(smoke) →', back)
try {
  await home.ev(`window.palmier.homeRemove(${JSON.stringify(copyDir)}).then(function (r) { return JSON.stringify(r) })`)
  fs.rmSync(copyDir, { recursive: true, force: true })
  ok('cleanup: copy registry row removed + copy dir deleted')
} catch (e) {
  console.log('cleanup note: ' + e.message)
}
await home.ev(`window.__thumbOff && window.__thumbOff()`)

ed.ws.close()
home.ws.close()
console.log(failures === 0 ? '\nTHUMB-E2E: ALL CHECKS PASSED' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
