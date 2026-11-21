// Screenshot the Inspector with Smoke's text clip selected (tmp/ui-58.png).
import { writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

// restore + foreground the app window first (minimized → blank shot)
spawnSync('powershell', ['-NoProfile', '-Command',
  'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);\' -Name W -Namespace U | Out-Null; Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'])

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

await ev(`window.palmier.projectOpen('C:/Users/aottw/Documents/Palmier Pro/Smoke 1791374140185.palmier').then(function(){ return 'ok' })`)
await sleep(1200)
await ev(`window.__palmierStore.getState().select(['c4mntupze'])`)
await sleep(900)
// scroll the Inspector so the Style rows / injected TextTab rows are visible
const mode = process.argv[2] || 'style'
if (mode === 'style') {
  await ev(`(function(){ var a = document.querySelector('.inspector'); var r = [].find.call(document.querySelectorAll('.inspector .ts-lbl'), function(e){ return e.textContent.trim() === 'Font' }); if (r && a) a.scrollTop = r.getBoundingClientRect().top - a.getBoundingClientRect().top + a.scrollTop - 40; return 'scrolled' })()`)
} else {
  await ev(`(function(){ var a = document.querySelector('.inspector'); var r = [].find.call(document.querySelectorAll('.inspector .insp-head'), function(e){ return e.textContent.replace(/^[▸▾]\\s*/, '').trim() === 'Animation' }); if (r && a) a.scrollTop = r.getBoundingClientRect().top - a.getBoundingClientRect().top + a.scrollTop - 40; return 'scrolled' })()`)
}
await sleep(400)
const shot = await call('Page.captureScreenshot', { format: 'png' })
const file = mode === 'style' ? 'tmp/ui-59.png' : 'tmp/ui-60.png'
writeFileSync(file, Buffer.from(shot.data, 'base64'))
console.log('wrote ' + file)
ws.close()
process.exit(0)
