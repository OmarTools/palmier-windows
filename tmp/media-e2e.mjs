/**
 * Media-panel parity e2e (live app).
 *
 * Covers the work order that closed the media panel's UX gaps:
 *   1. Folder view is the default: breadcrumbs, no view title, folder + assets.
 *   2. Grouped sections: Library root, every folder by path, empty folders say "Empty",
 *      collapse/expand, a folder title opens it, the Library chip restores Grouped.
 *   3. Flat view: the whole library, no folder tiles.
 *   4. Sort: Date Added (manifest order), Name, Duration (desc), Type (raw string asc).
 *   5. Filters: Video, AI Generated (with a generationInput marker), Clear Filters.
 *   6. Keyboard: arrows walk the ordered grid by column count, Ctrl+A takes the panel's
 *      items (not the timeline's), Enter opens a lone folder, arrows never move the
 *      playhead while the panel is focused.
 *   7. Grouped section drop target: an asset payload dragged onto "Empty" moves there.
 *   8. Cleanup: the scratch package and fixtures are removed, the user's Smoke project
 *      is reopened.
 */
import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const ffmpeg = require('ffmpeg-static')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCP = 'http://127.0.0.1:19789/mcp'
const USER_PROJECT = 'Smoke 1791374140185'
const projectName = `Media Verify ${Date.now()}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let sid = null
let seq = 0
let failures = 0

const check = (label, ok, detail) => {
  if (ok) console.log(`  \u2713 ${label}`)
  else {
    failures++
    console.log(`  \u2717 ${label}${detail !== undefined ? ` \u2014 ${String(detail).slice(0, 900)}` : ''}`)
  }
}

async function rpc(method, params, { notification = false } = {}) {
  const body = { jsonrpc: '2.0', method, params }
  if (!notification) body.id = ++seq
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(MCP, { method: 'POST', headers, body: JSON.stringify(body) })
  const s = res.headers.get('mcp-session-id')
  if (s) sid = s
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 300)}`)
  if (!text.trim()) return null
  const head = text.trimStart()
  if (head.startsWith('data:') || head.startsWith('event:')) {
    const payload = head.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args })
  const content = r?.result?.content ?? []
  const text = content.find((c) => c.type === 'text')?.text ?? ''
  const isError = r?.result?.isError === true
  let payload = null
  try { payload = JSON.parse(text) } catch { /* not JSON */ }
  return { isError, text, payload }
}

async function connectEditor() {
  const deadline = Date.now() + 30000
  let target = null
  while (Date.now() < deadline) {
    const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json()
    target = targets.find((t) => t.type === 'page' && /localhost:5174\/$/.test(t.url))
    if (target) break
    await sleep(500)
  }
  if (!target) throw new Error('editor page not found')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
    }
  })
  const callCdp = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const n = ++id
      const timer = setTimeout(() => { pending.delete(n); reject(new Error(`timeout ${method}`)) }, timeoutMs)
      pending.set(n, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) }
      })
      ws.send(JSON.stringify({ id: n, method, params }))
    })
  await callCdp('Runtime.enable')
  return {
    async eval(expression) {
      const out = await callCdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (out?.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text ?? 'evaluate failed')
      return out?.result?.value
    },
    async reload() {
      await callCdp('Page.reload', { ignoreCache: false })
      await sleep(1200)
    },
    close() { ws.close() }
  }
}

function makeFixtures() {
  const dir = path.join(ROOT, 'tmp')
  const files = {
    alpha: path.join(dir, 'media-alpha.png'),
    bravo: path.join(dir, 'media-bravo.mp4'),
    charlie: path.join(dir, 'media-charlie.mp4'),
    delta: path.join(dir, 'media-delta.wav')
  }
  for (const f of Object.values(files)) fs.rmSync(f, { force: true })
  const run = (args) => {
    const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { stdio: 'pipe' })
    if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr?.toString().slice(0, 500)}`)
  }
  run(['-f', 'lavfi', '-i', 'color=c=red:s=320x180', '-frames:v', '1', files.alpha])
  run(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30', '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', files.bravo])
  run(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', files.charlie])
  run(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '0.5', '-c:a', 'pcm_s16le', files.delta])
  return files
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'media-e2e', version: '1' } })
  await rpc('notifications/initialized', {}, { notification: true })

  const fixtures = makeFixtures()
  check('fixtures generated', Object.values(fixtures).every((f) => fs.existsSync(f) && fs.statSync(f).size > 0))

  console.log('\n- 1. scratch project and imports -')
  const created = await call('manage_project', { action: 'create', name: projectName, fps: 30, aspectRatio: '16:9', quality: '720p' })
  check('create scratch project', !created.isError, created.text.slice(0, 400))
  const sized = await call('set_project_settings', { width: 640, height: 360 })
  check('set project 640x360', !sized.isError, sized.text.slice(0, 300))

  const bravo = await call('import_media', { source: { path: fixtures.bravo }, name: 'Bravo Clip' })
  check('import Bravo (root, 1 s video)', !bravo.isError, bravo.text.slice(0, 400))
  const alpha = await call('import_media', { source: { path: fixtures.alpha }, name: 'Alpha Still' })
  check('import Alpha (root, image)', !alpha.isError, alpha.text.slice(0, 400))
  const charlie = await call('import_media', { source: { path: fixtures.charlie }, name: 'Charlie Clip', folder: 'Pack' })
  check('import Charlie (Pack, 2 s video)', !charlie.isError, charlie.text.slice(0, 400))
  const delta = await call('import_media', { source: { path: fixtures.delta }, name: 'Delta Tone', folder: 'Pack/Sub' })
  check('import Delta (Pack/Sub, 0.5 s audio)', !delta.isError, delta.text.slice(0, 400))
  const empty = await call('organize_media', { createFolders: ['Empty'] })
  check('create empty folder', !empty.isError, empty.text.slice(0, 400))

  const ids = {
    bravo: bravo.payload?.mediaRef,
    alpha: alpha.payload?.mediaRef,
    charlie: charlie.payload?.mediaRef,
    delta: delta.payload?.mediaRef
  }
  check('all four media refs', Object.values(ids).every((v) => typeof v === 'string' && v.length > 0), JSON.stringify(ids))

  const ed = await connectEditor()
  let projectPath = created.payload?.path
  try {
    // A fresh renderer mount is what proves the *defaults* (folder view, Date Added, no
    // filters); component-local panel state survives a project swap otherwise.
    await ed.reload()
    const deadline = Date.now() + 25000
    while (Date.now() < deadline) {
      let n = 0
      try {
        n = await ed.eval(`window.__palmierStore?.getState().snapshot?.manifest?.entries?.length ?? 0`)
      } catch { /* execution context rebuilt */ }
      if (n === 4) break
      await sleep(400)
    }

    const pageState = async () => JSON.parse(await ed.eval(`JSON.stringify((() => {
      const st = window.__palmierStore.getState()
      const q = (s) => document.querySelector(s)
      const grid = q('.media-grid')
      const names = (sel) => [...document.querySelectorAll(sel)].map(n => n.querySelector('.mi-name')?.textContent ?? '')
      return {
        projectPath: st.snapshot?.projectPath ?? null,
        entries: st.snapshot?.manifest?.entries?.length ?? 0,
        folders: st.snapshot?.manifest?.folders?.length ?? 0,
        focused: st.focusedPanel,
        currentFolderId: st.currentFolderId ?? null,
        playhead: st.playhead,
        grouped: !!grid?.classList.contains('grouped'),
        mode: q('.mc-mode')?.textContent ?? null,
        crumbs: [...document.querySelectorAll('.mc-chip')].map(b => b.textContent.trim()),
        count: q('.mc-count')?.textContent?.trim() ?? null,
        folderNames: names('.media-item.mi-folder'),
        folderIds: [...document.querySelectorAll('[data-folder]')].map(n => n.dataset.folder),
        assetNames: names('[data-asset]'),
        assetIds: [...document.querySelectorAll('[data-asset]')].map(n => n.dataset.asset),
        selected: [...document.querySelectorAll('[data-selected]')].map(n => n.dataset.asset ?? n.dataset.folder ?? n.dataset.timeline),
        sections: [...document.querySelectorAll('.mg-section')].map(s => ({
          key: s.dataset.group,
          title: s.querySelector('.mg-title')?.textContent?.trim() ?? '',
          count: s.querySelector('.mg-count')?.textContent?.trim() ?? '',
          expanded: s.querySelector('.mg-chev')?.getAttribute('aria-expanded') === 'true',
          empty: !!s.querySelector('.mg-empty'),
          assets: [...s.querySelectorAll('[data-asset]')].map(n => n.querySelector('.mi-name')?.textContent ?? '')
        })),
        filterOn: !!q('.media-filter.on'),
        aiBadges: document.querySelectorAll('.mi-ai').length,
        previewTabs: st.previewTabs.map(t => t.mediaRef ?? null),
        timelineSelection: st.selection.length,
        menuOpen: !!q('#media-zoom-menu, #media-sort-menu, #media-filter-menu')
      }
    })())`))

    const openMenu = async (label) => {
      await ed.eval(`document.querySelector('.media-panel [aria-label="${label}"]')?.click()`)
      await sleep(160)
    }
    const pickMenu = async (menuId, title) => {
      const clicked = await ed.eval(`(() => {
        const item = [...document.querySelectorAll('#${menuId} .ctx-item')]
          .find(b => b.textContent.replace('\\u2713', '').trim() === ${JSON.stringify(title)})
        if (!item) return false
        item.click()
        return true
      })()`)
      await sleep(260)
      return clicked
    }

    console.log('\n- 2. default folder view -')
    let s = await pageState()
    check('project opened in the renderer', !!s.projectPath, s.projectPath)
    check('four assets and three folders', s.entries === 4 && s.folders === 3, `entries=${s.entries} folders=${s.folders}`)
    check('not grouped', s.grouped === false)
    check('breadcrumb is Library only', JSON.stringify(s.crumbs) === JSON.stringify(['Library']), JSON.stringify(s.crumbs))
    check('no Flat/Grouped title in folder mode', s.mode === null, s.mode)
    check('root shows Empty then Pack', JSON.stringify(s.folderNames) === JSON.stringify(['Empty', 'Pack']), JSON.stringify(s.folderNames))
    check('root shows Bravo then Alpha', JSON.stringify(s.assetNames) === JSON.stringify(['Bravo Clip', 'Alpha Still']), JSON.stringify(s.assetNames))
    check('context row counts 5 root items', s.count === '5 items', s.count)

    console.log('\n- 3. grouped sections -')
    await openMenu('View')
    check('View menu opens', (await pageState()).menuOpen)
    check('pick Grouped', await pickMenu('media-zoom-menu', 'Grouped'))
    s = await pageState()
    check('grid is grouped', s.grouped === true)
    check('context row says Grouped', s.mode === 'Grouped', s.mode)
    check('four sections: Library, Empty, Pack, Pack / Sub', JSON.stringify(s.sections.map(x => x.title)) === JSON.stringify(['Library', 'Empty', 'Pack', 'Pack / Sub']), JSON.stringify(s.sections.map(x => x.title)))
    check('Library holds the two root assets', JSON.stringify(s.sections[0]?.assets) === JSON.stringify(['Bravo Clip', 'Alpha Still']), JSON.stringify(s.sections[0]))
    check('Empty says Empty', s.sections[1]?.empty === true && s.sections[1]?.count === '0', JSON.stringify(s.sections[1]))
    check('Pack holds Charlie', JSON.stringify(s.sections[2]?.assets) === JSON.stringify(['Charlie Clip']), JSON.stringify(s.sections[2]))
    check('Pack / Sub holds Delta', JSON.stringify(s.sections[3]?.assets) === JSON.stringify(['Delta Tone']), JSON.stringify(s.sections[3]))

    const packGroupKey = s.sections[2]?.key
    check('Pack section carries its folder id', typeof packGroupKey === 'string' && packGroupKey.length > 0, packGroupKey)

    await ed.eval(`(() => {
      const sec = document.querySelector('.mg-section[data-group="${packGroupKey}"]')
      sec?.querySelector('.mg-chev')?.click()
    })()`)
    await sleep(220)
    s = await pageState()
    check('collapsing Pack hides its grid', s.sections[2]?.expanded === false && s.sections[2]?.assets.length === 0, JSON.stringify(s.sections[2]))
    await ed.eval(`(() => {
      const sec = document.querySelector('.mg-section[data-group="${packGroupKey}"]')
      sec?.querySelector('.mg-chev')?.click()
    })()`)
    await sleep(220)
    s = await pageState()
    check('expanding Pack brings Charlie back', s.sections[2]?.expanded === true && JSON.stringify(s.sections[2]?.assets) === JSON.stringify(['Charlie Clip']), JSON.stringify(s.sections[2]))

    await ed.eval(`document.querySelector('.mg-section[data-group="${packGroupKey}"] .mg-title')?.click()`)
    await sleep(350)
    s = await pageState()
    check('folder title opens Pack', JSON.stringify(s.crumbs) === JSON.stringify(['Library', 'Pack']), JSON.stringify(s.crumbs))
    check('Pack shows its subfolder and Charlie', JSON.stringify(s.folderNames) === JSON.stringify(['Sub']) && JSON.stringify(s.assetNames) === JSON.stringify(['Charlie Clip']), JSON.stringify({ folders: s.folderNames, assets: s.assetNames }))
    check('context row counts 2 Pack items', s.count === '2 items', s.count)

    await ed.eval(`document.querySelectorAll('.mc-chip')[0]?.click()`)
    await sleep(350)
    s = await pageState()
    check('Library chip restores Grouped', s.grouped === true && s.mode === 'Grouped', JSON.stringify({ grouped: s.grouped, mode: s.mode }))

    console.log('\n- 4. flat view and sorts -')
    await openMenu('View')
    check('pick Flat', await pickMenu('media-zoom-menu', 'Flat'))
    s = await pageState()
    check('context row says Flat', s.mode === 'Flat', s.mode)
    check('no folder tiles in Flat', s.folderNames.length === 0, JSON.stringify(s.folderNames))
    check('Flat lists all four assets in Date Added order', JSON.stringify(s.assetIds) === JSON.stringify([ids.bravo, ids.alpha, ids.charlie, ids.delta]), JSON.stringify(s.assetIds))

    await openMenu('Sort')
    check('pick Name', await pickMenu('media-sort-menu', 'Name'))
    s = await pageState()
    check('Name sort is case-insensitive ascending', JSON.stringify(s.assetNames) === JSON.stringify(['Alpha Still', 'Bravo Clip', 'Charlie Clip', 'Delta Tone']), JSON.stringify(s.assetNames))

    await openMenu('Sort')
    check('pick Duration', await pickMenu('media-sort-menu', 'Duration'))
    s = await pageState()
    const meta = JSON.parse(await ed.eval(`JSON.stringify(window.__palmierStore.getState().snapshot.manifest.entries.map(e => ({ id: e.id, name: e.name, type: e.type, duration: e.duration })))`))
    const byId = new Map(meta.map((m) => [m.id, m]))
    const durations = s.assetIds.map((id) => byId.get(id)?.duration ?? 0)
    check('Duration sort is descending', durations.every((d, i) => i === 0 || durations[i - 1] >= d), JSON.stringify(durations))
    check('Duration order is Charlie, Bravo, Delta, Alpha', JSON.stringify(s.assetNames) === JSON.stringify(['Charlie Clip', 'Bravo Clip', 'Delta Tone', 'Alpha Still']), JSON.stringify(s.assetNames))

    await openMenu('Sort')
    check('pick Type', await pickMenu('media-sort-menu', 'Type'))
    s = await pageState()
    const types = s.assetIds.map((id) => byId.get(id)?.type)
    check('Type sort is raw-string ascending', types.every((t, i) => i === 0 || String(types[i - 1]) <= String(t)), JSON.stringify(types))
    check('Type order is audio, image, video, video', JSON.stringify(types) === JSON.stringify(['audio', 'image', 'video', 'video']), JSON.stringify(types))

    await openMenu('Sort')
    check('pick Date Added', await pickMenu('media-sort-menu', 'Date Added'))
    s = await pageState()
    check('Date Added restores manifest order', JSON.stringify(s.assetIds) === JSON.stringify([ids.bravo, ids.alpha, ids.charlie, ids.delta]), JSON.stringify(s.assetIds))

    console.log('\n- 5. filters -')
    // The AI flag only exists on generated assets; mark Charlie so the filter has a real hit.
    await ed.eval(`(() => {
      const st = window.__palmierStore.getState()
      const snap = st.snapshot
      const manifest = { ...snap.manifest, entries: snap.manifest.entries.map(e => e.id === ${JSON.stringify(ids.charlie)} ? { ...e, generationInput: { prompt: 'e2e marker' } } : e) }
      window.__palmierStore.setState({ snapshot: { ...snap, manifest } })
    })()`)
    await sleep(250)
    s = await pageState()
    check('AI badge appears on Charlie', s.aiBadges === 1, s.aiBadges)

    await openMenu('Filter')
    check('pick Video', await pickMenu('media-filter-menu', 'Video'))
    s = await pageState()
    check('Video filter keeps both clips', JSON.stringify(s.assetIds) === JSON.stringify([ids.bravo, ids.charlie]), JSON.stringify(s.assetNames))
    check('filter icon turns accent', s.filterOn === true)

    await openMenu('Filter')
    check('pick AI Generated', await pickMenu('media-filter-menu', 'AI Generated'))
    s = await pageState()
    check('Video + AI leaves only Charlie', JSON.stringify(s.assetIds) === JSON.stringify([ids.charlie]), JSON.stringify(s.assetNames))

    await openMenu('Filter')
    check('pick Clear Filters', await pickMenu('media-filter-menu', 'Clear Filters'))
    s = await pageState()
    check('Clear Filters restores all four', s.assetIds.length === 4, JSON.stringify(s.assetNames))
    check('filter icon loses the accent', s.filterOn === false)

    console.log('\n- 6. keyboard walk -')
    await ed.eval(`window.__palmierStore.getState().setFocusedPanel('media')`)
    // `mediaPanelOrderedItemIds` in Flat: timelines first, then assets.
    const ordered = JSON.parse(await ed.eval(`JSON.stringify([...document.querySelectorAll('[data-timeline], [data-asset]')].map(n => n.dataset.timeline ?? n.dataset.asset))`))
    check('flat walk lists the timeline then four assets', ordered.length === 5 && ordered[1] === ids.bravo, JSON.stringify(ordered))

    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }))`)
    await sleep(250)
    s = await pageState()
    check('ArrowRight starts at the first item (the timeline)', JSON.stringify(s.selected) === JSON.stringify([ordered[0]]), JSON.stringify(s.selected))

    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }))`)
    await sleep(250)
    s = await pageState()
    check('ArrowRight reaches Bravo', JSON.stringify(s.selected) === JSON.stringify([ids.bravo]), JSON.stringify(s.selected))
    check('arrow selection previews the asset', s.previewTabs.includes(ids.bravo), JSON.stringify(s.previewTabs))

    const cols = await ed.eval(`(() => {
      const rects = [...document.querySelectorAll('[data-timeline], [data-asset]')].map(n => n.getBoundingClientRect())
      if (!rects.length) return 1
      const top = rects[0].top
      return rects.filter(r => Math.abs(r.top - top) < 2).length
    })()`)
    const downIndex = Math.min(ordered.length - 1, 1 + cols)
    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true }))`)
    await sleep(250)
    s = await pageState()
    check(`ArrowDown steps one row (${cols} columns)`, JSON.stringify(s.selected) === JSON.stringify([ordered[downIndex]]), `cols=${cols} expected=${ordered[downIndex]} got=${JSON.stringify(s.selected)}`)

    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true }))`)
    await sleep(250)
    s = await pageState()
    check('Ctrl+A selects every panel item', s.selected.length === ordered.length, JSON.stringify(s.selected))
    check('Ctrl+A leaves the timeline selection alone', s.timelineSelection === 0, s.timelineSelection)

    await ed.eval(`window.__palmierStore.getState().setPlayhead(60)`)
    await sleep(150)
    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', bubbles: true }))`)
    await sleep(220)
    s = await pageState()
    check('media arrows do not move the playhead', s.playhead === 60, s.playhead)

    await openMenu('View')
    check('back to Folders', await pickMenu('media-zoom-menu', 'Folders'))
    s = await pageState()
    const packId = await ed.eval(`(() => {
      const tile = [...document.querySelectorAll('[data-folder]')].find(n => n.querySelector('.mi-name')?.textContent === 'Pack')
      return tile?.dataset.folder ?? null
    })()`)
    check('Pack folder tile is back', typeof packId === 'string' && packId.length > 0, JSON.stringify(s.folderNames))
    await ed.eval(`document.querySelector('[data-folder="${packId}"]')?.click()`)
    await sleep(220)
    s = await pageState()
    check('Pack is the lone selection', JSON.stringify(s.selected) === JSON.stringify([packId]), JSON.stringify(s.selected))
    await ed.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }))`)
    await sleep(350)
    s = await pageState()
    check('Enter opens the selected folder', JSON.stringify(s.crumbs) === JSON.stringify(['Library', 'Pack']), JSON.stringify(s.crumbs))

    // `handlePanelFocus` — the two panels own separate selections; naming one clears the other.
    await ed.eval(`document.querySelector('[data-asset="${ids.charlie}"]')?.click()`)
    await sleep(220)
    s = await pageState()
    check('clicking Charlie selects it', JSON.stringify(s.selected) === JSON.stringify([ids.charlie]), JSON.stringify(s.selected))
    await ed.eval(`document.querySelector('.timeline-pane')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
    await sleep(220)
    s = await pageState()
    check('focusing the timeline clears the media selection', s.selected.length === 0 && s.focused === 'timeline', JSON.stringify({ selected: s.selected, focused: s.focused }))
    await ed.eval(`window.__palmierStore.setState({ selection: ['focus-probe'] })`)
    await ed.eval(`document.querySelector('.media-panel')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
    await sleep(220)
    s = await pageState()
    check('focusing the media panel clears the clip selection', s.timelineSelection === 0 && s.focused === 'media', JSON.stringify({ timelineSelection: s.timelineSelection, focused: s.focused }))

    console.log('\n- 7. grouped section drop target -')
    await openMenu('View')
    check('pick Grouped again', await pickMenu('media-zoom-menu', 'Grouped'))
    s = await pageState()
    const emptyKey = s.sections.find((x) => x.title === 'Empty')?.key
    check('Empty section has a drop key', typeof emptyKey === 'string', emptyKey)
    const drag = await ed.eval(`(() => {
      const sec = document.querySelector('.mg-section[data-group="${emptyKey}"]')
      if (!sec) return 'no-section'
      const dt = new DataTransfer()
      dt.setData('application/x-palmier-media', ${JSON.stringify(ids.bravo)})
      sec.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      return 'ok'
    })()`)
    await sleep(220)
    const highlighted = await ed.eval(`document.querySelector('.mg-section[data-group="${emptyKey}"]')?.hasAttribute('data-drop') ?? false`)
    check('dragging over a section highlights it', drag === 'ok' && highlighted === true, `drag=${drag} highlighted=${highlighted}`)
    await ed.eval(`(() => {
      const sec = document.querySelector('.mg-section[data-group="${emptyKey}"]')
      if (!sec) return
      const dt = new DataTransfer()
      dt.setData('application/x-palmier-media', ${JSON.stringify(ids.bravo)})
      sec.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })()`)
    await sleep(900)
    const moved = JSON.parse(await ed.eval(`JSON.stringify(window.__palmierStore.getState().snapshot.manifest.entries.find(e => e.id === ${JSON.stringify(ids.bravo)})?.folderId ?? null)`))
    s = await pageState()
    const emptySection = s.sections.find((x) => x.title === 'Empty')
    check('drop moves Bravo into the Empty folder', typeof moved === 'string' && moved.length > 0, moved)
    check('Empty section now lists Bravo', JSON.stringify(emptySection?.assets) === JSON.stringify(['Bravo Clip']), JSON.stringify(emptySection))
    check('Library section no longer lists Bravo', JSON.stringify(s.sections[0]?.assets) === JSON.stringify(['Alpha Still']), JSON.stringify(s.sections[0]))
  } finally {
    ed.close()
  }

  console.log('\n- 8. cleanup -')
  if (!projectPath) projectPath = created.payload?.path
  if (projectPath) fs.rmSync(projectPath, { recursive: true, force: true })
  check('scratch package deleted', !projectPath || !fs.existsSync(projectPath), projectPath)
  for (const f of Object.values(fixtures)) fs.rmSync(f, { force: true })
  check('fixtures deleted', Object.values(fixtures).every((f) => !fs.existsSync(f)))
  const back = await call('manage_project', { action: 'open', name: USER_PROJECT })
  check(`reopen ${USER_PROJECT}`, !back.isError, back.text.slice(0, 400))

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
