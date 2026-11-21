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
const audio = JSON.parse(await ev(`JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const tl=s.snapshot.doc.timelines.find(t=>t.id===s.activeTimelineId)||s.snapshot.doc.timelines[0]; const out=[]; for(const tr of tl.tracks){ for(const c of tr.clips){ if(c.mediaType==='audio'||tr.type==='audio') out.push({ id:c.id, mediaType:c.mediaType, mediaRef:c.mediaRef, start:c.startFrame, dur:c.durationFrames }) } } return out })())`))
console.log('audio clips:', JSON.stringify(audio, null, 1))
if (audio.length) {
  const r = await ev(`window.palmier.invokeTool('get_transcript', { clipId: '${audio[0].id}' }).then(r=>JSON.stringify(r)).catch(e=>'THREW '+String(e))`)
  console.log('get_transcript:', r)
}
const media = await ev(`window.palmier.invokeTool('get_media', {}).then(r=>JSON.stringify(r).slice(0,900)).catch(e=>'THREW '+String(e))`)
console.log('get_media:', media)
ws.close()
process.exit(0)
