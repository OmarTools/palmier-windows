// Final clean toast shot: remove stray bisect div, flicker, capture, restore.
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
const ws = new WebSocket(t.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
let id = 0
const pend = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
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
const fs = await import('fs')

console.log('cleanup stray:', await ev(`(()=>{const b=document.getElementById('bareToast'); if (b) b.remove(); return b ? 'removed' : 'none'})()`))
console.log('flicker:', await ev(`(()=>{
  if (window.__flick) return 'already'
  const d = document.createElement('div')
  d.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;z-index:9999;pointer-events:none'
  document.body.appendChild(d)
  let f = 0
  const tick = () => { d.style.background = (f++ % 2) ? '#000' : '#010101'; requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
  window.__flick = d
  return 'on'
})()`))
await new Promise((r) => setTimeout(r, 250))
console.log('set toast:', await ev(`(()=>{const st=window.__palmierStore; st.setState({toast:{id:11111,text:'Export finished: Smoke 1791374140185 3.mp4 \u2014 2 warnings',error:false,action:{label:'Show warnings',run:()=>st.setState({exportOpen:true})}}}); return 'ok'})()`))
const t1 = performance.now()
const shot = await call('Page.captureScreenshot', { format: 'png' })
console.log('capture:', Math.round(performance.now() - t1) + 'ms')
console.log('toast alive:', await ev('!!window.__palmierStore.getState().toast'))
fs.writeFileSync('tmp/ui-48.png', Buffer.from(shot.data, 'base64'))
console.log('wrote tmp/ui-48.png', fs.statSync('tmp/ui-48.png').size, 'bytes')
console.log('stop flicker:', await ev('window.__flick && (window.__flick.remove(), window.__flick = null, "stopped")'))
ws.close()
process.exit(0)
