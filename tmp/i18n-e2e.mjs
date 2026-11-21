// i18n e2e — the Language picker + restart flow + catalog application (the i18n gap):
//  - baseline (English): live select with System + 28 native-named options, no restart row
//  - pick Deutsch → restart row appears (AppLocalization.requiresRestart), persisted to
//    settings.json, still rendered in English until the restart (activeIdentifier stays)
//  - "Restart Palmier Pro" reloads the window → German Settings (catalog applied), port
//    authored notes stay English (key fallback), restart row gone
//  - restore: System → German restart row (itself translated) → restart → English again
//  - byte-restores settings.json to the captured baseline
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const target = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!target) {
  console.error('no editor page target')
  process.exit(1)
}
const ws = new WebSocket(target.webSocketDebuggerUrl)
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
  const r = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  return r.exceptionDetails ? 'EXC ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result?.value
}
// Poll-safe: a page mid-reload rejects evaluates ("context destroyed") — return null instead of dying.
const evs = async (expr) => {
  try {
    return await ev(expr)
  } catch {
    return null
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failures = 0
const ok = (m) => console.log('  ok  ' + m)
const bad = (m) => {
  failures++
  console.log('FAIL  ' + m)
}
const assert = (c, m) => (c ? ok(m) : bad(m))
const until = async (fn, ms, step = 250) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v && !String(v).startsWith('EXC')) return v
    await sleep(step)
  }
  return null
}

// Screenshot harness (occluded windows pause paints — same workaround as the other probes).
const raiseWindows = () => {
  const ps = [
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\' -Name W -Namespace U | Out-Null;',
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 })
  } catch (e) {
    console.log('window restore skipped: ' + e.message)
  }
}
const shot = async (name) => {
  try {
    await call('Page.bringToFront')
  } catch {
    /* older builds */
  }
  raiseWindows()
  await sleep(600)
  await call('Page.captureScreenshot', { format: 'png' })
  await sleep(500)
  const s = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync('tmp/' + name, Buffer.from(s.data, 'base64'))
  ok('wrote tmp/' + name)
}
try {
  await call('Page.setWebLifecycleState', { state: 'active' })
} catch {
  console.log('setWebLifecycleState unavailable; relying on window raises')
}

const SETTINGS_FILE = 'C:\\Users\\aottw\\Documents\\Palmier Pro\\settings.json'
const SMOKE = 'C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier'
const baselineBytes = fs.readFileSync(SETTINGS_FILE)
const readLang = () => {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))?.editor?.language
  } catch {
    return undefined
  }
}

const waitBoot = async (why) => {
  let st = null
  for (let i = 0; i < 60 && !st; i++) {
    const r = await evs(`(function(){ const s=window.__palmierStore; if(!s) return 'no-store'; const g=s.getState(); return JSON.stringify({ doc: !!(g.snapshot&&g.snapshot.doc) }) })()`)
    if (r && r !== 'no-store') {
      st = JSON.parse(r)
      break
    }
    await sleep(1000)
  }
  if (!st || !st.doc) {
    console.error('FAIL: store never booted (' + why + ')')
    ws.close()
    process.exit(1)
  }
  const opened = await ev(`window.palmier.projectOpen(${JSON.stringify(SMOKE)}).then(function(r){ return JSON.stringify(r) }).catch(function(e){ return 'THREW ' + String(e) })`)
  if (!opened || String(opened).includes('"ok":false')) {
    console.error('FAIL: project open after ' + why + ': ' + opened)
    ws.close()
    process.exit(1)
  }
  await sleep(800)
}

const openSettings = async () => {
  await ev(`window.__palmierStore.getState().setSettingsOpen(true)`)
  await sleep(500)
  return (await ev(`!!document.querySelector('.settings-dialog')`)) === true
}
const closeSettings = async () => {
  await ev(`(function(){ var b = document.querySelector('.settings-dialog .modal-header .icon'); if (b) b.click(); return 'x' })()`)
  await sleep(300)
}
const clickTab = async (label) => {
  await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-side .settings-tab'), function(x){ return x.children[1].textContent === ${JSON.stringify(label)} }); if (!b) return 'no-tab'; b.click(); return 'clicked' })()`)
  await sleep(350)
}
const paneText = () => ev(`(function(){ var p = document.querySelector('.settings-pane'); return p ? p.textContent : null })()`)
const h2 = () => ev(`(function(){ var h = document.querySelector('.settings-dialog h2'); return h ? h.textContent : null })()`)
const h3 = () => ev(`(function(){ var h = document.querySelector('.settings-pane h3'); return h ? h.textContent : null })()`)
const tabLabels = () => ev(`JSON.stringify([].map.call(document.querySelectorAll('.settings-side .settings-tab'), function(b){ return b.children[1].textContent }))`)
const sectionTitles = () => ev(`JSON.stringify([].map.call(document.querySelectorAll('.settings-pane .set-stitle'), function(e){ return e.textContent }))`)
const view = () => ev(`window.palmier.settingsGet().then(function(v){ return JSON.stringify({ language: v.language, selected: v.selectedLanguage, active: v.activeLanguage }) })`)
const setLang = (v) =>
  ev(`(function(){ var s = document.querySelector('.settings-pane select'); if (!s) return 'no-select'; var setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; setter.call(s, ${JSON.stringify(v)}); s.dispatchEvent(new Event('change', { bubbles: true })); return 'set' })()`)
const restartBtn = (label) =>
  ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-pane button'), function(x){ return x.textContent.trim() === ${JSON.stringify(label)} }); if (!b) return 'no-btn'; b.click(); return 'clicked' })()`)
const clickRestartAndWait = async (label, expectUiLang) => {
  const r = await restartBtn(label)
  if (r !== 'clicked') return 'click failed: ' + r
  // The reload re-runs the preload's sync fetch — uiLang flips to the new language.
  const lang = await until(async () => {
    const v = await evs(`window.palmier && window.palmier.uiLang`)
    return v && !String(v).startsWith('EXC') && v === expectUiLang ? v : null
  }, 15000, 300)
  if (lang !== expectUiLang) return 'reload never showed uiLang=' + expectUiLang
  await waitBoot('restart')
  return 'restarted'
}

// --- 0) reload onto the new code, boot, open the project ---------------------------------
await call('Page.reload')
await waitBoot('initial reload')

// --- 1) English baseline -------------------------------------------------------------------
assert((await openSettings()) === true, 'settings dialog opens')
assert((await h2()) === 'Settings', 'dialog title is "Settings" (English boot)')
const baseTabs = JSON.parse(await tabLabels())
assert(JSON.stringify(baseTabs) === JSON.stringify(['Account', 'General', 'Appearance', 'Models', 'Agent', 'Skills', 'Storage']), 'sidebar tabs in English')
assert((await h3()) === 'General', 'opens on General')
const baseV = JSON.parse(await view())
console.log('boot view:', JSON.stringify(baseV))
assert(baseV.language === 'system', 'selection starts at "system" (AppLanguage.system)')
assert(baseV.selected === baseV.active, 'no restart row: resolved selection === active language (' + baseV.active + ')')
assert((await restartBtn('Restart Palmier Pro')) === 'no-btn', 'restart button absent while selection matches')
const sel = JSON.parse(await ev(`JSON.stringify((function(){ var s = document.querySelector('.settings-pane select'); return { disabled: s.disabled, opts: s.options.length, value: s.value, first: s.options[0].textContent, names: [].map.call(s.options, function(o){ return o.textContent }) } })())`))
console.log('select:', JSON.stringify(sel))
assert(!sel.disabled && sel.opts === 29 && sel.value === 'system', 'language select live: System + 28 shipped languages')
assert(sel.first === 'System Language', 'first option is the localized "System Language"')
assert(sel.names.indexOf('Deutsch') >= 0 && sel.names.indexOf('français') >= 0 && sel.names.indexOf('日本語') >= 0, 'options show each language\'s native name (displayName(for:))')
const genText = await paneText()
assert(!!genText && genText.includes('Language for the editor UI'), 'hint row present in English')
assert(JSON.stringify(JSON.parse(await sectionTitles())) === JSON.stringify(['General', 'Notifications', 'Privacy & Diagnostics']), 'section titles in English')
await closeSettings()

// --- 2) pick Deutsch → restart row + persistence, still English on screen -----------------
assert((await openSettings()) === true, 'dialog reopens')
assert((await setLang('de')) === 'set', 'picker change dispatched')
await sleep(600)
const deV = JSON.parse(await view())
console.log('after pick:', JSON.stringify(deV))
assert(deV.language === 'de' && deV.selected === 'de', 'selection persisted: language=de, resolved=de')
assert(deV.active !== 'de', 'active language frozen at boot (' + deV.active + ') — requiresRestart')
assert(readLang() === 'de', 'settings.json carries editor.language=de')
const rowText = await ev(`(function(){ var btn = [].find.call(document.querySelectorAll('.settings-pane button'), function(b){ return b.textContent.indexOf('Restart Palmier Pro') >= 0 }); if (!btn) return null; var row = btn.closest('.set-row'); return row ? row.textContent : null })()`)
assert(!!rowText && rowText.includes('Changes take effect after restarting Palmier Pro.'), 'restart row appears with the original copy: ' + JSON.stringify(rowText))
assert((await h2()) === 'Settings', 'UI stays English until the restart (activeIdentifier)')

// --- 3) restart → German Settings ----------------------------------------------------------
const restarted = await clickRestartAndWait('Restart Palmier Pro', 'de')
assert(restarted === 'restarted', 'Restart Palmier Pro reloads the window (' + restarted + ')')
assert((await openSettings()) === true, 'settings dialog opens after restart')
assert((await h2()) === 'Einstellungen', 'dialog title translated (Settings → Einstellungen)')
const deTabs = JSON.parse(await tabLabels())
assert(JSON.stringify(deTabs) === JSON.stringify(['Account', 'Allgemein', 'Erscheinungsbild', 'Modelle', 'Agent', 'Skills', 'Speicher']), 'sidebar translated: ' + JSON.stringify(deTabs))
assert((await h3()) === 'Allgemein', 'pane header translated (General → Allgemein)')
const deText = await paneText()
assert(!!deText && deText.includes('Sprache der Editoroberfläche'), 'Language hint translated')
assert(!!deText && deText.includes('All 28 of the original'), 'port-authored note stays English (key fallback)')
const deAria = await ev(`(function(){ var b = document.querySelector('.settings-pane button.set-switch'); return b ? b.getAttribute('aria-label') : null })()`)
assert(deAria === 'Mitteilungen einblenden', 'aria-label translated (Show notifications → Mitteilungen einblenden)')
assert(JSON.stringify(JSON.parse(await sectionTitles())) === JSON.stringify(['Allgemein', 'Mitteilungen', 'Datenschutz & Diagnose']), 'section titles translated')
assert((await restartBtn('Restart Palmier Pro')) === 'no-btn', 'restart row gone (selected === active now)')
const deSel = JSON.parse(await ev(`JSON.stringify((function(){ var s = document.querySelector('.settings-pane select'); return { value: s.value, first: s.options[0].textContent } })())`))
assert(deSel.value === 'de' && deSel.first === 'Systemsprache', 'picker shows Deutsch selected, system entry translated (System Language → Systemsprache)')

await clickTab('Speicher')
assert((await h3()) === 'Speicher', 'Storage pane translated (Storage → Speicher)')
const stText = await paneText()
assert(!!stText && stText.includes('Temporäre Dateien') && stText.includes('Cache leeren'), 'Storage rows translated (Temporary files / Clear cache)')
await clickTab('Erscheinungsbild')
const apText = await paneText()
assert(!!apText && apText.includes('Timeline-Farben') && apText.includes('Alles zurücksetzen'), 'Appearance translated (Timeline colors / Reset All)')
await clickTab('Allgemein')
assert((await h3()) === 'Allgemein', 'back on General')
await shot('ui-76-i18n-de.png')

// --- 4) restore: System → German restart row → restart → English --------------------------
assert((await setLang('system')) === 'set', 'picker back to System')
await sleep(600)
const sysV = JSON.parse(await view())
assert(sysV.language === 'system' && sysV.selected !== sysV.active, 'system selection differs from active de → restart row')
const deRestart = await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-pane button'), function(x){ return x.textContent.trim() === 'Palmier Pro neu starten' }); return b ? 'present' : null })()`)
assert(deRestart === 'present', 'restart row itself is translated (Restart Palmier Pro → Palmier Pro neu starten)')
const restarted2 = await clickRestartAndWait('Palmier Pro neu starten', 'en')
assert(restarted2 === 'restarted', 'translated restart button reloads (' + restarted2 + ')')
assert((await openSettings()) === true, 'dialog opens after restore restart')
assert((await h2()) === 'Settings', 'English again (Settings)')
const endV = JSON.parse(await view())
assert(endV.language === 'system' && endV.selected === endV.active, 'selection back to system with no restart row')
await closeSettings()

// --- 5) byte-restore settings.json ---------------------------------------------------------
const baselineHadLang = (() => {
  try {
    return JSON.parse(baselineBytes.toString('utf8'))?.editor?.language !== undefined
  } catch {
    return false
  }
})()
fs.writeFileSync(SETTINGS_FILE, baselineBytes)
assert(fs.readFileSync(SETTINGS_FILE, 'utf8') === baselineBytes.toString('utf8'), 'settings.json restored to baseline bytes')
if (!baselineHadLang) assert(readLang() === undefined, 'no language key left in settings.json')

console.log(failures === 0 ? '\nI18N: ALL CHECKS PASSED' : `\n${failures} FAILURE(S)`)
ws.close()
process.exit(failures === 0 ? 0 : 1)
