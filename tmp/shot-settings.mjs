// Screenshot the Settings window: General → Appearance → Agent tabs.
// The editor window is usually occluded (Home in front / backgrounded), which pauses its
// paints — Page.captureScreenshot then serves stale frames. So: force the page lifecycle
// active, and raise every Electron window right before each capture.
// usage: node tmp/shot-settings.mjs
const cp = await import('node:child_process')
const fs = await import('node:fs')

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

const raiseWindows = () => {
  const ps = [
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\' -Name W -Namespace U | Out-Null;',
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try {
    cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 })
  } catch (e) {
    console.log('window restore skipped: ' + e.message)
  }
}

try {
  await call('Page.setWebLifecycleState', { state: 'active' })
} catch {
  console.log('setWebLifecycleState unavailable; relying on window raises')
}
raiseWindows()
await ev(`window.__palmierStore.getState().setSettingsOpen(true)`)
await sleep(800)

const shot = async (name) => {
  raiseWindows()
  await sleep(600)
  // First grab can still be a stale surface frame — discard it, then take a fresh one.
  await call('Page.captureScreenshot', { format: 'png' })
  await sleep(500)
  const s = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync('tmp/' + name, Buffer.from(s.data, 'base64'))
  console.log('wrote tmp/' + name)
}
const clickTab = async (label) => {
  await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-side .settings-tab'), function(x){ return x.children[1].textContent === ${JSON.stringify(label)} }); if (b) b.click(); return !!b })()`)
  await sleep(700)
}
const paneTitle = () => ev(`(function(){ var h = document.querySelector('.settings-pane h3'); return h ? h.textContent : null })()`)

await clickTab('General')
console.log('pane now:', await paneTitle())
await shot('ui-61-settings-general.png')
await clickTab('Appearance')
console.log('pane now:', await paneTitle())
// The System card's halves must be laid out (the earlier bug collapsed them to 0 width).
const sys = JSON.parse(await ev(`JSON.stringify((function(){
  var cards = document.querySelectorAll('.settings-pane .set-cards')[0]
  var system = cards ? cards.children[0] : null
  var halves = system ? [].map.call(system.querySelectorAll('.ap-scene'), function(h){ return { w: Math.round(h.getBoundingClientRect().width), bg: getComputedStyle(h).backgroundColor } }) : []
  return halves
})())`))
console.log('system halves:', JSON.stringify(sys))
await shot('ui-62-settings-appearance.png')
await clickTab('Agent')
console.log('pane now:', await paneTitle())
await shot('ui-63-settings-agent.png')
// Scroll the detail to the new Integrations/MCP section for one more shot.
await ev(`(function(){ var d = document.querySelector('.settings-detail'); if (d) d.scrollTop = d.scrollHeight; return !!d })()`)
await sleep(500)
await shot('ui-64-settings-mcp.png')
await ev(`window.__palmierStore.getState().setSettingsOpen(false)`)
ws.close()
