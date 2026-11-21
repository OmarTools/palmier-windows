// Clip Settings Mismatch e2e — the placement gate over CDP, on scratch projects:
// A) a fresh project's first video adopts its settings silently (no sheet — the
//    timeline becomes 1280x720@25 from the probe fixture); B) a video placed onto
//    an empty *configured* timeline raises the sheet with the Project/Clip grid
//    (this build's timecodeAmber carries the original's `.orange` flags): "Change
//    to Match" runs set_project_settings first and then releases the parked
//    add_clips, while "Keep Current" lands the clip with the settings untouched —
//    and when a sibling timeline holds clips, fps is not on the table
//    (canAdoptFPS), so the mismatch resolves to resolution only, exactly like
//    `checkProjectSettings`. Reopens the smoke project and deletes the scratch
//    packages even when an assertion fails.
import fs from 'node:fs'

const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const FIXTURE = 'C:/Users/aottw/Documents/Default Project/palmier-windows/tmp/mismatch.mp4'
const LEFTOVER = 'C:\\Users\\aottw\\Documents\\Palmier Pro\\Mismatch Probe.palmier' // the crashed first run

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
const ws = new WebSocket(t.webSocketDebuggerUrl)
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
const ev = async (e) => {
  const r = await call('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failures = 0
const ok = (msg) => console.log('  ok  ' + msg)
const bad = (msg) => {
  failures++
  console.log('FAIL  ' + msg)
}
const assert = (cond, msg) => (cond ? ok(msg) : bad(msg))

/** Active timeline: settings + clip count (`add_clips` gives a video a linked audio twin, so a placement is 2 clips). */
const tl = () =>
  ev(
    `(function(){ var s = window.__palmierStore.getState(); var d = s.snapshot.doc;` +
      `var x = d.timelines.find(function(y){ return y.id === d.activeTimelineId });` +
      `return JSON.stringify({ fps: x.fps, w: x.width, h: x.height, cfg: x.settingsConfigured,` +
      `clips: x.tracks.reduce(function(a, tr){ return a + tr.clips.length }, 0) }) })()`
  )

const runTool = (name, args) =>
  ev(
    `window.__palmierStore.getState().run(${JSON.stringify(name)}, ${JSON.stringify(args)}).then(function(r){ return r ? 'ok' : 'err' })`
  )

const openProject = async (name) => {
  const created = JSON.parse(await ev(`window.palmier.projectNew(${JSON.stringify(name)}).then(function(r){ return JSON.stringify(r) })`))
  if (!created.ok) return null
  for (let i = 0; i < 40; i++) {
    const n = await ev(`(window.__palmierStore.getState().snapshot.projectName || '')`)
    if (String(n).indexOf(name) === 0) return created.path
    await sleep(250)
  }
  return created.path
}

const clickPlus = () =>
  ev(
    `(function(){ var a = document.querySelector('.mi-actions .mi-act[title="Add at playhead"]');` +
      `if (!a) return 'no-tile'; a.click(); return 'clicked' })()`
  )

const dialog = async () => {
  for (let i = 0; i < 30; i++) {
    const v = await ev(
      `(function(){ var d = document.querySelector('.mismatch-sheet'); if (!d) return null;` +
        `var nums = [].map.call(d.querySelectorAll('.mismatch-num'), function(n){ return n.textContent.trim() });` +
        `var warn = [].map.call(d.querySelectorAll('.mismatch-num.warn'), function(n){ return n.textContent.trim() });` +
        `var btns = [].map.call(d.querySelectorAll('.mismatch-actions button'), function(b){ return b.textContent.trim() });` +
        `return JSON.stringify({ title: d.querySelector('.mismatch-title').textContent, nums: nums, warn: warn, btns: btns }) })()`
    )
    if (v && v !== 'null') return JSON.parse(v)
    await sleep(100)
  }
  return null
}

const closeDialog = async (label) => {
  await ev(
    `(function(){ var b = [].find.call(document.querySelectorAll('.mismatch-actions button'), function(x){ return x.textContent.trim() === ${JSON.stringify(label)} });` +
      `if (!b) return 'no-btn'; b.click(); return 'clicked' })()`
  )
  await sleep(1000)
}

const importFixture = async () => {
  const imp = await ev(
    `window.__palmierStore.getState().run('import_media', { source: { path: ${JSON.stringify(FIXTURE)} } }).then(function(r){ return r ? r.text : 'null' })`
  )
  if (imp === 'null' || String(imp).startsWith('EXC')) return null
  return JSON.parse(imp).mediaRef
}

const scratchPaths = []
try {
  // Start from a known project and drop the crashed run's leftover package.
  await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(function(r){ return 'x' })`)
  await sleep(1200)
  await ev(`window.palmier.homeDelete([${JSON.stringify(LEFTOVER)}]).then(function(r){ return 'x' })`)
  await sleep(300)

  // --- A: first clip ever adopts silently --------------------------------------
  const pathA = await openProject('Mismatch Gate A')
  scratchPaths.push(pathA)
  assert(!!pathA, 'scratch project A created + opened')

  const base = JSON.parse(await tl())
  console.log('baseline A:', JSON.stringify(base))
  assert(base.fps === 30 && base.w === 1920 && base.h === 1080 && base.cfg === false && base.clips === 0, 'fresh timeline: 30 fps, 1920x1080, unconfigured, empty')

  const refA = await importFixture()
  assert(!!refA, 'the fixture imports into the library')
  console.log('mediaRef A:', refA)
  const entry = JSON.parse(
    await ev(
      `(function(){ var e = window.__palmierStore.getState().snapshot.manifest.entries.find(function(x){ return x.id === ${JSON.stringify(refA)} });` +
        `return JSON.stringify({ sw: e.sourceWidth, sh: e.sourceHeight, fps: e.sourceFPS }) })()`
    )
  )
  console.log('entry:', JSON.stringify(entry))
  assert(entry.sw === 1280 && entry.sh === 720 && entry.fps === 25, 'the manifest carries the source settings (1280x720@25)')

  assert((await clickPlus()) === 'clicked', 'the tile "+" button answers the click')
  await sleep(1300)
  assert((await ev(`!!document.querySelector('.mismatch-sheet')`)) === false, 'no sheet for the first clip ever (silent auto-detect)')
  const afterA = JSON.parse(await tl())
  console.log('after auto-detect:', JSON.stringify(afterA))
  assert(afterA.fps === 25 && afterA.w === 1280 && afterA.h === 720, 'the timeline adopted the source fps + resolution')
  assert(afterA.cfg === true, 'settingsConfigured flipped')
  assert(afterA.clips === 2, 'the clip landed (video + its linked audio twin)')

  // --- B1: mismatch → "Change to Match" (both values differ) -------------------
  const pathB = await openProject('Mismatch Gate B')
  scratchPaths.push(pathB)
  assert(!!pathB, 'scratch project B created + opened')

  assert((await runTool('set_project_settings', { fps: 24 })) === 'ok', 'set_project_settings configures the empty timeline (24 fps)')
  const refB = await importFixture()
  assert(!!refB, 'the fixture imports into project B')

  assert((await clickPlus()) === 'clicked', 'the "+" button answers in project B')
  const dlg = await dialog()
  console.log('sheet (change):', JSON.stringify(dlg))
  assert(dlg !== null, 'the mismatch sheet rises')
  assert(dlg.title === 'Clip Settings Mismatch', "the sheet carries the original's title")
  assert(dlg.nums.join('|') === '24|25|1920 x 1080|1280 x 720', 'the grid shows project vs clip, fps and resolution')
  assert(dlg.warn.length === 2, 'both differing values are flagged')
  assert(dlg.btns.join('|') === 'Keep Current|Change to Match', "the original's two buttons, in order")
  assert((await ev(`!!document.querySelector('.mismatch-sheet')`)) === true, 'the sheet carries no dismissal of its own (still up)')

  await call('Page.setWebLifecycleState', { state: 'active' })
  await call('Page.captureScreenshot', { format: 'png' }) // warm-up frame (occlusion staleness)
  await sleep(500)
  const shot = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync('tmp/ui-81-mismatch.png', Buffer.from(shot.data, 'base64'))
  ok('screenshot tmp/ui-81-mismatch.png')

  await closeDialog('Change to Match')
  const afterChange = JSON.parse(await tl())
  console.log('after Change to Match:', JSON.stringify(afterChange))
  assert(afterChange.fps === 25 && afterChange.w === 1280 && afterChange.h === 720, 'Change to Match applied the clip fps + resolution')
  assert(afterChange.clips === 2, 'the deferred clip landed after the settings changed')

  // --- B2: mismatch → "Keep Current" (fps off the table — a sibling holds clips) -
  assert((await runTool('create_timeline', {})) === 'ok', 'a second timeline opens')
  assert((await runTool('set_project_settings', { fps: 24, width: 1920, height: 1080 })) === 'ok', 'it is configured to 24 fps, 1920x1080')
  const beforeKeep = JSON.parse(await tl())
  console.log('before sheet keep:', JSON.stringify(beforeKeep))
  assert(beforeKeep.fps === 24 && beforeKeep.w === 1920 && beforeKeep.h === 1080 && beforeKeep.clips === 0, 'the second timeline is empty and configured')

  assert((await clickPlus()) === 'clicked', 'the "+" button answers again')
  const dlg2 = await dialog()
  console.log('sheet (keep):', JSON.stringify(dlg2))
  assert(dlg2 !== null, 'the mismatch sheet rises on the second timeline')
  // canAdoptFPS is false (timeline 1 holds clips), so the clip fps reads back as the
  // project's — only the resolution difference is on the table, as in the original.
  assert(dlg2.nums.join('|') === '24|24|1920 x 1080|1280 x 720', 'fps shows as the project value while a sibling timeline holds clips')
  assert(dlg2.warn.length === 1 && dlg2.warn[0] === '1280 x 720', 'only the differing resolution is flagged')

  await closeDialog('Keep Current')
  const afterKeep = JSON.parse(await tl())
  console.log('after Keep Current:', JSON.stringify(afterKeep))
  assert(afterKeep.fps === 24 && afterKeep.w === 1920 && afterKeep.h === 1080, 'Keep Current left the project settings alone')
  assert(afterKeep.clips === 2, 'the deferred clip still landed')
} finally {
  // --- restore -----------------------------------------------------------------
  const back = JSON.parse(await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(function(r){ return JSON.stringify(r) })`))
  assert(back && back.ok === true, 'the smoke project reopens')
  await sleep(1000)
  const paths = scratchPaths.filter(Boolean)
  if (paths.length) {
    const del = JSON.parse(
      await ev(`window.palmier.homeDelete(${JSON.stringify(paths)}).then(function(r){ return JSON.stringify(r) })`)
    )
    console.log('scratch delete:', JSON.stringify(del))
    assert(del && Array.isArray(del.deleted) && del.deleted.length === paths.length, 'the scratch packages are deleted from the registry')
  }
}

console.log(failures === 0 ? '\nALL MISMATCH CHECKS PASSED' : `\n${failures} FAILURE(S)`)
ws.close()
process.exit(failures === 0 ? 0 : 1)
