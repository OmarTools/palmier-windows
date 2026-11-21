// Skills pane e2e — the Settings ▸ Skills slice over CDP:
// segments with live counts (13 community skills auto-installed by the launch
// sync), search filter, create-from-draft (the TITLE field names the skill — it
// wins over the document's name line exactly like the original's commitTitle;
// UI-created skills get the `new-skill` base folder id, the original's
// createSkillFile without a preferredID), the sheet stays in edit mode after the
// first save, Preview/Edit round trip with a body edit, inline rename, Add to
// External Agent → Claude copy toast + real folder on disk, community segment +
// refresh, the delete confirmation, and Escape-to-close. Deletes the probe skill
// and the ~/.claude copy it made; restores the pane to its pre-probe state.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

const PROBE_DOC = [
  '---',
  'name: E2E Probe Skill',
  'description: Skills e2e probe fixture.',
  '---',
  '',
  '## Steps',
  '1. One.',
  '2. Two.'
].join('\n')
const PROBE_ID = 'new-skill' // the original's UI create passes no preferredID

// --- open Settings → Skills -----------------------------------------------------
await ev(`window.__palmierStore.getState().setSettingsOpen(true)`)
await sleep(500)
assert((await ev(`!!document.querySelector('.settings-dialog')`)) === true, 'settings dialog opens')

await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.settings-side .settings-tab'), function(x){ return x.children[1].textContent === 'Skills' }); if (!b) return 'no-tab'; b.click(); return 'clicked' })()`)
await sleep(1800) // mount → skillsState + skillsSync (catalog refresh)

assert((await ev(`!!document.querySelector('.skill-controls')`)) === true, 'skills pane renders controls')

// --- counts + API shape ---------------------------------------------------------
const state1 = JSON.parse(await ev(`window.palmier.skillsState().then(function(s){ return JSON.stringify({ installed: s.installed.length, community: s.community.length, err: s.lastError, tpl: s.template.slice(0, 19) }) })`))
console.log('state:', JSON.stringify(state1))
assert(state1.installed >= 13, 'installed count >= 13 (launch sync auto-installed the catalog)')
assert(state1.community === 13, 'community count is 13 (live catalog fetch)')
assert(state1.err === null, 'catalog lastError is null')
assert(state1.tpl === '---\nname: New skill', 'template ships in the state')

const segText = () => ev(`JSON.stringify([].map.call(document.querySelectorAll('.skill-controls .set-seg button'), function(b){ return b.textContent }))`)
const segs = JSON.parse(await segText())
console.log('segments:', JSON.stringify(segs))
assert(segs[0] === `Installed (${state1.installed})`, 'Installed segment shows the live count and is enabled')
assert(segs[1] === `Community (${state1.community})`, 'Community segment shows the live count and is enabled')

const rowCount = () => ev(`document.querySelectorAll('.skill-list .skill-row').length`)
const installedBefore = state1.installed
assert((await rowCount()) === installedBefore, 'installed list renders one row per skill')

const statusTexts = JSON.parse(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.skill-list .skill-row .skill-row-status')).slice(0, 3).map(function(e){ return e.textContent }))`))
console.log('first statuses:', JSON.stringify(statusTexts))
assert(statusTexts.every((s) => s === 'Community'), 'auto-installed skills resolve to Community (upToDate) status')

// --- search filter ---------------------------------------------------------------
await ev(`(function(){ var el = document.querySelector('.skill-search input'); var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, 'color'); el.dispatchEvent(new Event('input', { bubbles: true })); return 'typed' })()`)
await sleep(250)
const filtered = JSON.parse(await ev(`JSON.stringify([].map.call(document.querySelectorAll('.skill-list .skill-row b'), function(e){ return e.textContent }))`))
console.log('filtered:', JSON.stringify(filtered))
assert(filtered.indexOf('color-grading') >= 0 && filtered.indexOf('video-prompting') < 0, 'search narrows the list to color matches')
await ev(`document.querySelector('.skill-search-clear').click()`)
await sleep(250)
assert((await rowCount()) === installedBefore, 'clear search restores the full list')

// --- create from draft (title field names the skill) -------------------------------
await ev(`document.querySelector('.skill-plus').click()`)
await sleep(400)
assert((await ev(`!!document.querySelector('.skill-sheet')`)) === true, 'draft sheet opens')
assert((await ev(`document.querySelector('.skill-editor').value.slice(0, 19) === '---\\nname: New skill'`)) === true, 'draft editor is prefilled with the template')
assert((await ev(`document.querySelector('.skill-title-input').value`)) === 'New skill', 'draft opens with the title field focused and filled from the template')
assert((await ev(`[].some.call(document.querySelectorAll('.skill-sheet .btn'), function(b){ return b.textContent.trim() === 'Save' })`)) === true, 'draft header shows Save')

await ev(`(function(){ var el = document.querySelector('.skill-title-input'); var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, 'E2E Probe Skill'); el.dispatchEvent(new Event('input', { bubbles: true })); return 'named' })()`)
await ev(`(function(){ var el = document.querySelector('.skill-editor'); var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, ${JSON.stringify(PROBE_DOC)}); el.dispatchEvent(new Event('input', { bubbles: true })); return 'set' })()`)
await sleep(200)
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-sheet .btn'), function(x){ return x.textContent.trim() === 'Save' }); b.click(); return 'saved' })()`)
await sleep(700)

const titleAfterSave = await ev(`(function(){ var b = document.querySelector('.skill-sheet .skill-title'); return b ? b.textContent : null })()`)
assert(titleAfterSave === 'E2E Probe Skill', 'save commits the title field over the name line and keeps it as the live title')
assert((await ev(`[].some.call(document.querySelectorAll('.skill-sheet .btn'), function(b){ return b.textContent.trim() === 'Preview' })`)) === true, 'the sheet stays in edit mode after save (toggle shows Preview)')
assert((await ev(`[].every.call(document.querySelectorAll('.skill-sheet .btn'), function(b){ return b.textContent.trim() !== 'Save Changes' })`)) === true, 'no Save Changes while the draft is clean')
const state2 = JSON.parse(await ev(`window.palmier.skillsState().then(function(s){ var row = s.installed.filter(function(x){ return x.id === '${PROBE_ID}' })[0]; return JSON.stringify({ n: s.installed.length, row: row }) })`))
assert(state2.n === installedBefore + 1, 'installed count grew by one')
assert(state2.row && state2.row.status === 'local', 'new skill has no ledger entry → Local status')
assert(state2.row && state2.row.name === 'E2E Probe Skill', 'the saved frontmatter carries the title-field name')
assert(state2.row && state2.row.displayPath === '~\\.palmier\\skills\\new-skill', 'folder id is the new-skill base, displayPath collapsed to ~ (native separators)')

// --- Preview → Edit → body edit → Save Changes → Preview ----------------------------
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-sheet .btn'), function(x){ return x.textContent.trim() === 'Preview' }); b.click(); return 'preview' })()`)
await sleep(400)
const viewBody0 = await ev(`(function(){ var el = document.querySelector('.skill-view-body'); return el ? el.textContent : null })()`)
assert(String(viewBody0).indexOf('1. One.') >= 0 && String(viewBody0).indexOf('Two (edited)') < 0, 'Preview renders the saved body')
assert((await ev(`document.querySelector('.skill-view-label').textContent`)) === 'Description', 'preview shows the Description block')

await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-sheet .btn'), function(x){ return x.textContent.trim() === 'Edit' }); b.click(); return 'editing' })()`)
await sleep(400)
const rawInEditor = await ev(`document.querySelector('.skill-editor').value`)
assert(String(rawInEditor).indexOf('2. Two.') >= 0, 'Edit loads the raw SKILL.md into the editor')
await ev(`(function(){ var el = document.querySelector('.skill-editor'); var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(el, ${JSON.stringify(PROBE_DOC.replace('2. Two.', '2. Two (edited).'))}); el.dispatchEvent(new Event('input', { bubbles: true })); return 'set' })()`)
await sleep(200)
assert((await ev(`[].some.call(document.querySelectorAll('.skill-sheet .btn'), function(b){ return b.textContent.trim() === 'Save Changes' })`)) === true, 'dirty draft shows Save Changes')
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-sheet .btn'), function(x){ return x.textContent.trim() === 'Save Changes' }); b.click(); return 'commit' })()`)
await sleep(600)
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-sheet .btn'), function(x){ return x.textContent.trim() === 'Preview' }); b.click(); return 'preview' })()`)
await sleep(400)
const previewBody = await ev(`(function(){ var el = document.querySelector('.skill-view-body'); return el ? el.textContent : null })()`)
assert(String(previewBody).indexOf('Two (edited)') >= 0, 'Save Changes + Preview renders the new body')
assert((await ev(`window.palmier.skillsRead('${PROBE_ID}')`)).indexOf('Two (edited).') >= 0, 'the edit landed on disk')

// --- inline rename (preview mode → skillsRename) ---------------------------------------
await ev(`document.querySelector('.skill-sheet .skill-title').click()`)
await sleep(250)
assert((await ev(`!!document.querySelector('.skill-title-input')`)) === true, 'title becomes an inline input')
await ev(`(function(){ var el = document.querySelector('.skill-title-input'); var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, 'E2E Probe Renamed'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 'renamed' })()`)
await sleep(600)
const title2 = await ev(`(function(){ var b = document.querySelector('.skill-sheet .skill-title'); return b ? b.textContent : null })()`)
assert(title2 === 'E2E Probe Renamed', 'Enter commits the rename (title updates)')
const state3 = JSON.parse(await ev(`window.palmier.skillsState().then(function(s){ var row = s.installed.filter(function(x){ return x.id === '${PROBE_ID}' })[0]; return JSON.stringify(row || null) })`))
assert(state3 && state3.name === 'E2E Probe Renamed' && state3.id === PROBE_ID, 'rename updates the frontmatter name, not the folder id')

// --- Add to External Agent → Claude -------------------------------------------------------
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-sheet .btn'), function(x){ return x.textContent.indexOf('Add to External Agent') === 0 }); b.click(); return 'menu' })()`)
await sleep(250)
assert((await ev(`!!document.querySelector('.skill-sheet .skill-menu .ctx-item')`)) === true, 'external-agent menu opens')
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-sheet .skill-menu .ctx-item'), function(x){ return x.textContent.trim() === 'Add to Claude' }); b.click(); return 'copy' })()`)
await sleep(700)
const toastText = await ev(`(function(){ var el = document.querySelector('.skill-copy-toast'); return el ? el.textContent : null })()`)
assert(String(toastText).indexOf('Added to Claude') >= 0, 'copy toast shows "Added to Claude"')
const claudeCopy = path.join(os.homedir(), '.claude', 'skills', `palmier-${PROBE_ID}`)
assert(fs.existsSync(path.join(claudeCopy, 'SKILL.md')), 'the Claude skills folder holds a real palmier-<id> copy')
assert(fs.readFileSync(path.join(claudeCopy, 'SKILL.md'), 'utf8').indexOf('Two (edited).') >= 0, 'the copy carries the current document')

// --- Escape closes the sheet -------------------------------------------------------------
await ev(`document.querySelector('.skill-sheet').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
await sleep(400)
assert((await ev(`!document.querySelector('.skill-sheet')`)) === true, 'Escape closes the sheet')

// --- community segment + refresh ------------------------------------------------------------
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-controls .set-seg button'), function(x){ return x.textContent.indexOf('Community') === 0 }); b.click(); return 'community' })()`)
await sleep(400)
const communityRows = JSON.parse(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.skill-list .skill-row')).slice(0, 2).map(function(r){ return { name: r.querySelector('b').textContent, action: r.querySelector('.skill-row-actions .btn').textContent } }))`))
console.log('community rows:', JSON.stringify(communityRows))
assert(communityRows.length === 2, 'community list renders catalog rows')
assert(communityRows[0].action === 'Open' || communityRows[0].action === 'Update', 'installed catalog skills show Open/Update, not Install')
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-controls .icon'), function(x){ return (x.getAttribute('aria-label') || '') === 'Skill actions' }); b.click(); return 'actions' })()`)
await sleep(200)
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-controls .skill-menu .ctx-item'), function(x){ return x.textContent.trim() === 'Refresh Community Skills' }); b.click(); return 'refresh' })()`)
await sleep(2500)
const segs2 = JSON.parse(await segText())
assert(segs2[1] === `Community (${state1.community})`, 'Refresh Community Skills keeps the 13 catalog entries')

// --- screenshot: a community skill's detail sheet --------------------------------------------
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-list .skill-row .skill-row-actions .btn'), function(x){ return x.textContent.trim() === 'Open' }); b.click(); return 'open' })()`)
await sleep(700)
const chip = await ev(`(function(){ var el = document.querySelector('.skill-sheet .skill-chip'); return el ? el.textContent : null })()`)
assert(chip === 'Community', 'community skill sheet shows the Community chip')
await call('Page.setWebLifecycleState', { state: 'active' })
await call('Page.captureScreenshot', { format: 'png' }) // warm-up frame (occlusion staleness)
await sleep(500)
const shot = await call('Page.captureScreenshot', { format: 'png' })
fs.writeFileSync('tmp/ui-80-skills.png', Buffer.from(shot.data, 'base64'))
ok('screenshot tmp/ui-80-skills.png')
await ev(`document.querySelector('.skill-sheet').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
await sleep(300)

// --- delete the probe skill (confirmation flow) ------------------------------------------------
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-controls .set-seg button'), function(x){ return x.textContent.indexOf('Installed') === 0 }); b.click(); return 'installed' })()`)
await sleep(300)
await ev(`(function(){ var row = [].find.call(document.querySelectorAll('.skill-list .skill-row'), function(r){ return r.querySelector('b').textContent === 'E2E Probe Renamed' }); row.querySelector('.skill-trash').click(); return 'trash' })()`)
await sleep(350)
const delTitle = await ev(`(function(){ var el = document.querySelector('.skill-del-title'); return el ? el.textContent : null })()`)
assert(String(delTitle).indexOf('E2E Probe Renamed') >= 0, 'delete confirmation names the skill')
const delMsg = await ev(`(function(){ var el = document.querySelector('.skill-del-msg'); return el ? el.textContent : null })()`)
assert(String(delMsg).indexOf('~\\.palmier\\skills\\new-skill') >= 0, 'confirmation shows the collapsed folder path')
await ev(`(function(){ var b = [].find.call(document.querySelectorAll('.skill-del .btn'), function(x){ return x.textContent.indexOf('Delete') === 0 }); b.click(); return 'confirm' })()`)
await sleep(700)
const state4 = JSON.parse(await ev(`window.palmier.skillsState().then(function(s){ return JSON.stringify({ n: s.installed.length, gone: !s.installed.some(function(x){ return x.id === '${PROBE_ID}' }) }) })`))
assert(state4.n === installedBefore && state4.gone, 'delete removes the skill and restores the count')
assert(!fs.existsSync(path.join(os.homedir(), '.palmier', 'skills', PROBE_ID)), 'the folder is gone from disk')

// cleanup the Claude copy the feature made
fs.rmSync(claudeCopy, { recursive: true, force: true })
ok('cleaned up the palmier- copy under ~/.claude/skills')

// --- settings pane stays coherent ----------------------------------------------------------------
const h3 = await ev(`(function(){ var el = document.querySelector('.settings-pane h3'); return el ? el.textContent : null })()`)
assert(h3 === 'Skills', 'pane header intact after the whole pass')

console.log(failures === 0 ? '\nALL SKILLS E2E CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
ws.close()
process.exit(failures === 0 ? 0 : 1)
