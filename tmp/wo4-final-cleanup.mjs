/** Final cleanup: unregister+delete any WO4 scratch project the verify battery left, restore the user project. */
import fs from 'fs'
const targets = await (await fetch('http://127.0.0.1:9333/json')).json()
const editor = targets.find((t) => t.type === 'page' && t.url.startsWith('http://localhost:5173/') && !t.url.includes('win=home'))
const ws = new WebSocket(editor.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
const pending = new Map()
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result) }
}
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }))
})
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return r.exceptionDetails ? 'EXC ' + JSON.stringify(r.exceptionDetails).slice(0, 400) : r.result.value
}
const list = JSON.parse(await ev(`window.palmier.invokeTool('manage_project', { action: 'list' }).then(r => r.text)`))
const scratch = (list.projects ?? []).filter((p) => p.name.startsWith('WO4 Verify'))
for (const p of scratch) {
  const closed = await ev(`window.palmier.invokeTool('manage_project', { action: 'close', name: ${JSON.stringify(p.name)} }).then(r => r.text)`)
  const res = await ev(`window.palmier.homeRemove(${JSON.stringify(p.path)}).then(r => 'removed')`)
  console.log('cleanup', p.name, '->', res)
}
// Reopen the user's project in case closing the scratch one changed focus.
await ev(`window.palmier.invokeTool('manage_project', { action: 'open', name: 'Explainer Motion Graphic' }).then(r => r.text)`)
const after = JSON.parse(await ev(`window.palmier.invokeTool('manage_project', { action: 'list' }).then(r => r.text)`))
console.log('open project now:', (after.projects ?? []).filter((p) => p.isOpen).map((p) => p.name).join(', '))
ws.close()
