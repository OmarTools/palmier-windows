// Item 5 verification — the sweep beyond Settings: flip the UI language to Arabic and
// prove the WHOLE surface follows (editor chrome, Home window, native menu bar), then
// restore. `i18n-e2e.mjs` already proves the picker/restart/Settings path in German;
// this probe is the "only Settings changed" complaint inverted. Uses settingsSet +
// reload (the same reload the Settings ▸ General restart button does). settings.json is
// byte-restored so the other probes see their baseline.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const editorTab = list.find((x) => x.type === 'page' && !x.url.includes('win='))
const homeTab = list.find((x) => x.type === 'page' && x.url.includes('win=home'))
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
      return null // mid-reload "context destroyed" — poll again
    }
  }
  return { ws, call, ev }
}

const editor = await attach(editorTab)
const home = await attach(homeTab)
await editor.call('Page.enable').catch(() => {})
await home.call('Page.enable').catch(() => {})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms, step = 250) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v && !String(v).startsWith('EXC') && v !== null) return v
    await sleep(step)
  }
  return null
}
let failures = 0
const ok = (m) => console.log('  ok  ' + m)
const bad = (m) => {
  failures++
  console.log('FAIL  ' + m)
}
const assert = (c, m) => (c ? ok(m) : bad(m))

// Screenshot harness (occluded windows pause paints — same workaround as the other probes).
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
const shot = async (target, name) => {
  // CDP cannot screenshot a natively hidden window ("Unable to capture screenshot"),
  // so never let one window's capture take the probe down with it.
  try {
    await target.call('Page.bringToFront').catch(() => {})
    raiseWindows()
    await sleep(600)
    await target.call('Page.captureScreenshot', { format: 'png' }).catch(() => null)
    await sleep(500)
    const s = await target.call('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync('tmp/' + name, Buffer.from(s.data, 'base64'))
    ok('wrote tmp/' + name)
  } catch (e) {
    console.log('  !!  ' + name + ' skipped: ' + e.message)
  }
}

const LOG = 'tmp/dev.out.log'
const logSize = () => {
  try {
    return fs.statSync(LOG).size
  } catch {
    return 0
  }
}
const logTail = (from) => {
  try {
    return fs.readFileSync(LOG).slice(from).toString('utf8')
  } catch {
    return ''
  }
}

const SETTINGS_FILE = 'C:\\Users\\aottw\\Documents\\Palmier Pro\\settings.json'
const baselineBytes = fs.readFileSync(SETTINGS_FILE)

const AR_RE = /[؀-ۿݐ-ݿࢠ-ࣿ]/
const arCount = (s) => (String(s).match(/[؀-ۿݐ-ݿࢠ-ࣿ]/g) || []).length
const SAMPLE = `(function () {
  var texts = []
  var all = document.querySelectorAll('body *')
  for (var i = 0; i < all.length && texts.length < 500; i++) {
    var el = all[i]
    if (el.childElementCount === 0 && el.textContent && el.textContent.trim()) texts.push(el.textContent.trim())
    var ti = el.getAttribute && el.getAttribute('title')
    if (ti) texts.push(ti)
  }
  return JSON.stringify(texts)
})()`

const bootEditor = async (why) => {
  const st = await until(async () => {
    const r = await editor.ev(`(function(){ var s=window.__palmierStore; if(!s) return null; var g=s.getState(); return (g.snapshot && g.snapshot.doc) ? 'ready' : null })()`)
    return r === 'ready' ? r : null
  }, 15000, 500)
  if (st !== 'ready') return 'store never booted (' + why + ')'
  const opened = await editor.ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(function(r){ return JSON.stringify(r) }).catch(function(e){ return 'THREW ' + String(e) })`)
  if (!opened || String(opened).includes('"ok":false')) return 'project open failed: ' + opened
  return 'ok'
}
const waitReady = async () => {
  await until(async () => (await editor.ev(`document.readyState === 'complete' && !!window.palmier ? 'y' : null`)) === 'y', 15000, 300)
  await until(async () => (await home.ev(`document.readyState === 'complete' && !!window.palmier ? 'y' : null`)) === 'y', 15000, 300)
}
const reloadBoth = async () => {
  await editor.call('Page.reload').catch(() => {})
  await home.call('Page.reload').catch(() => {})
  await waitReady()
}
// The real restart button: main reloads EVERY window, and the first `i18n:lang`
// fetch of that reload rebuilds the menu bar — menu + windows flip together, like
// the original's whole-app relaunch.
const restartWindows = async () => {
  await editor.ev(`window.palmier.reloadWindows()`)
  await waitReady()
}

// --- 0. baseline ---------------------------------------------------------------
await reloadBoth()
console.log('boot:', await bootEditor('baseline'))

const langBefore = await editor.ev(`window.palmier.settingsGet().then(function (s) { return JSON.stringify(s.language) })`)
console.log('language before:', langBefore)

// --- 1. flip to Arabic (nothing else moves yet — requiresRestart parity) ---------
const mark0 = logSize()
const setAr = await editor.ev(`window.palmier.settingsSet({ language: 'ar' }).then(function (s) { return 'set:' + (s && s.language) }).catch(function (e) { return 'THREW ' + String(e) })`)
console.log('settingsSet ar →', setAr)
assert(String(setAr).includes('set:ar'), 'settingsSet accepted language=ar')
await sleep(700)
assert(!/menuBar\s*ملف/.test(logTail(mark0)), 'menu bar untouched by the pick alone (original: restart required)')

// --- 2. restart → every window reloads → menu rebuilds in the new language -------
await restartWindows()
const menuLog = logTail(mark0)
assert(/menuBar\s*ملف/.test(menuLog), 'restart rebuilds the native menu bar in Arabic (log: "menuBar ملف: …")')
await bootEditor('ar')
await until(async () => {
  const r = await home.ev(`(document.querySelector('.home-grid, .home-card, .home-empty') ? 'y' : null)`)
  return r === 'y' ? r : null
}, 15000, 300)
await sleep(600)

const edTexts = JSON.parse((await editor.ev(SAMPLE)) || '[]')
const hmTexts = JSON.parse((await home.ev(SAMPLE)) || '[]')
const edAr = edTexts.filter((s) => AR_RE.test(s))
const hmAr = hmTexts.filter((s) => AR_RE.test(s))
console.log('editor Arabic strings:', edAr.length, '→', edAr.slice(0, 8).join(' | ').slice(0, 300))
console.log('home   Arabic strings:', hmAr.length, '→', hmAr.slice(0, 8).join(' | ').slice(0, 300))
assert(edAr.length >= 30, `editor shows >= 30 Arabic UI strings (got ${edAr.length}) — not just Settings`)
assert(hmAr.length >= 3, `home window shows >= 3 Arabic UI strings (got ${hmAr.length})`)

await shot(editor, 'ui-84-i18n-ar-editor.png')
// Home stepped back behind the editor (natively hidden — CDP can't capture it), so
// close the project: main's store change falls back to `showHome()` and raises it.
await editor.ev(
  `window.palmier.invokeTool('manage_project', { action: 'close' }).then(function (x) { return JSON.stringify(x) }).catch(function (e) { return 'THREW ' + String(e) })`
)
await until(async () => (await home.ev(`document.hidden ? null : 'v'`)) === 'v', 15000, 500)
await shot(home, 'ui-85-i18n-ar-home.png')

// --- 3. restore: language back, reload, English everywhere, settings bytes ------
const mark1 = logSize()
const setBack = await editor.ev(`window.palmier.settingsSet({ language: ${langBefore || "'system'"} }).then(function (s) { return 'set:' + (s && s.language) }).catch(function (e) { return 'THREW ' + String(e) })`)
console.log('settingsSet restore →', setBack)
await sleep(700)
await restartWindows()
await bootEditor('restore')
await sleep(500)

const edTexts2 = JSON.parse((await editor.ev(SAMPLE)) || '[]')
const hmTexts2 = JSON.parse((await home.ev(SAMPLE)) || '[]')
assert(arCount(edTexts2.join(' ')) === 0, `editor back to English (Arabic chars ${arCount(edTexts2.join(' '))})`)
assert(arCount(hmTexts2.join(' ')) === 0, `home back to English (Arabic chars ${arCount(hmTexts2.join(' '))})`)
const menuLog2 = logTail(mark1)
assert(/menuBar\s*File:/.test(menuLog2), 'native menu bar back to English (log: "menuBar File: …")')

fs.writeFileSync(SETTINGS_FILE, baselineBytes)
assert(fs.readFileSync(SETTINGS_FILE, 'utf8') === baselineBytes.toString('utf8'), 'settings.json byte-restored')

editor.ws.close()
home.ws.close()
console.log(failures === 0 ? '\nI18N-FLIP: ALL CHECKS PASSED' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
