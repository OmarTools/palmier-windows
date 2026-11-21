const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
const ws = new WebSocket(t.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})
const p = new Promise((resolve) => {
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id === 1) resolve(m)
  })
})
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
  expression: `JSON.stringify((()=>{ const s=window.__palmierStore.getState(); const d=s.snapshot.doc; const tl=d.timelines.find(t=>t.id===s.activeTimelineId)||d.timelines[0]; return { keys:Object.keys(d), name:d.name, label:d.label, project:d.project, tlCount:d.timelines.length, activeTl:tl&&tl.name, clips:tl?tl.tracks.reduce((n,tr)=>n+tr.clips.length,0):0, mediaRefs:tl?tl.tracks.flatMap(tr=>tr.clips).map(c=>c.id):[] } })())`,
  returnByValue: true
}}))
const m = await p
console.log(m.result?.result?.value ?? JSON.stringify(m))
ws.close()
process.exit(0)
