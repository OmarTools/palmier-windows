// Account chrome e2e: `UserAvatarButton` + `AccountPopoverCard` from
// IdentityViews.swift / AccountPopoverCard.swift —
//  1) the avatar button sits in the toolbar's trailing group directly after Export,
//     signed-out `bareSymbol` avatar, help = t('Sign in'),
//  2) click opens the 280px card: identity block (30px avatar + t('Signed out')),
//     exactly one divider (no plan block while signed out), footer rows in the
//     original's order Settings · Feedback · Sign in,
//  3) Feedback is disabled with the reason; Sign in puts the honest no-backend
//     message into the card's lastError slot,
//  4) Settings opens the real Settings dialog and closes the popover,
//  5) Escape and an outside pointerdown both dismiss the popover,
//  6) screenshot ui-79-account.png with the card (and its error line) open,
//  7) ALWAYS: leave the UI as found — popover closed, settings closed. The probe
//     mutates no document state, so there is nothing to undo.
const cp = await import('node:child_process')
const fs = await import('node:fs')

const ROOT = 'C:/Users/aottw/Documents/Default Project/palmier-windows'

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const t = list.find((x) => x.type === 'page' && !x.url.includes('win='))
if (!t) { console.error('no editor target'); process.exit(1) }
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
const fail = (msg) => { throw new Error(msg) }
const ok = (msg) => console.log('  ok  ' + msg)
const until = async (fn, ms, step = 150) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v && v !== 'EXC' && !String(v).startsWith('EXC')) return v
    await sleep(step)
  }
  return null
}

const raiseWindows = () => {
  const ps = [
    "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int c); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);' -Name W -Namespace U | Out-Null;",
    'Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [U.W]::ShowWindow($_.MainWindowHandle, 9) | Out-Null; [U.W]::SetForegroundWindow($_.MainWindowHandle) | Out-Null }'
  ].join(' ')
  try {
    cp.spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 15000 })
  } catch (e) {
    console.log('window restore skipped: ' + e.message)
  }
}
const shot = async (name) => {
  try { await call('Page.bringToFront') } catch { /* older builds */ }
  raiseWindows()
  await sleep(600)
  await call('Page.captureScreenshot', { format: 'png' })
  await sleep(500)
  const s = await call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(ROOT + '/tmp/' + name, Buffer.from(s.data, 'base64'))
  ok('wrote tmp/' + name)
}
try {
  await call('Page.setWebLifecycleState', { state: 'active' })
} catch {
  console.log('setWebLifecycleState unavailable; relying on window raises')
}

// `t()` parity: the boot language's catalog on disk (en falls back to the key).
const lang = (await ev('window.palmier && window.palmier.uiLang')) || 'en'
let cat = {}
if (lang !== 'en') {
  try {
    cat = JSON.parse(fs.readFileSync(ROOT + `/src/renderer/i18n/catalogs/${lang}.json`, 'utf8'))
  } catch { cat = {} }
}
const tt = (k) => cat[k] ?? k
console.log(`uiLang=${lang}`)

let exitRc = 0
try {
  // 0) editor ready; hot module replacement should already carry the new toolbar —
  //    fall back to a full reload if the avatar is not in the DOM.
  if (!(await ev('!!window.__palmierStore'))) fail('no __palmierStore')
  let btn = await until(() => ev("!!document.querySelector('.acct-btn')"), 8000)
  if (!btn) {
    await call('Page.reload')
    if (!(await until(() => ev('!!window.__palmierStore'), 20000))) fail('store gone after reload')
    btn = await until(() => ev("!!document.querySelector('.acct-btn')"), 15000)
    if (!btn) fail('avatar button missing after reload')
  }
  ok('avatar button present in the toolbar')

  // 1) placement: the button's .acct-wrap is the trailing group's child directly
  //    after the Export capsule (`TitleBarTrailingView`: … Export · UserAvatarButton).
  const place = await ev(`(() => {
    const wrap = document.querySelector('.acct-wrap')
    const g = wrap && wrap.parentElement
    if (!g || !g.classList.contains('toolbar-group')) return 'no-group'
    const kids = [...g.children]
    const exp = kids.findIndex((k) => k.tagName === 'BUTTON' && k.textContent.trim() === 'Export')
    const i = kids.indexOf(wrap)
    return i > 0 && exp === i - 1 ? 'ok' : 'bad kids=' + kids.map((k) => k.className || k.tagName).join('|')
  })()`)
  if (place !== 'ok') fail('placement: ' + place)
  ok('the avatar sits directly after Export in the trailing toolbar group')

  // 2) signed-out chrome: `bareSymbol` avatar svg + help = t('Sign in').
  const meta = await ev(`(() => {
    const b = document.querySelector('.acct-btn')
    return { title: b.title, expanded: b.getAttribute('aria-expanded'), svg: !!b.querySelector('svg'), w: b.offsetWidth, h: b.offsetHeight }
  })()`)
  if (meta.title !== tt('Sign in')) fail(`title ${JSON.stringify(meta.title)} !== t('Sign in') ${JSON.stringify(tt('Sign in'))}`)
  if (!meta.svg || meta.w !== 26 || meta.h !== 26) fail('avatar box/svg wrong: ' + JSON.stringify(meta))
  ok(`help = ${JSON.stringify(meta.title)}, 26×26 box with the signed-out avatar glyph`)

  // 3) open the card.
  await ev("document.querySelector('.acct-btn').click()")
  if (!(await until(() => ev("!!document.querySelector('.acct-pop')"), 3000))) fail('popover did not open')
  if ((await ev("document.querySelector('.acct-btn').getAttribute('aria-expanded')")) !== 'true') fail('aria-expanded not true')
  ok('click opens AccountPopoverCard (aria-expanded=true)')

  // 4) card structure — identity, ONE divider (no plan block), footer order.
  const card = await ev(`(() => {
    const p = document.querySelector('.acct-pop')
    const rows = [...p.querySelectorAll('.acct-row')].map((r) => ({
      label: r.textContent.trim(), disabled: !!r.disabled, title: r.title
    }))
    const av = p.querySelector('.acct-avatar')
    return {
      w: p.offsetWidth,
      primary: (p.querySelector('.acct-primary') || {}).textContent,
      dividers: p.querySelectorAll('.acct-div').length,
      planish: /credits|upgrade|\\bmo\\b/i.test(p.textContent),
      avatar: av ? av.offsetWidth + 'x' + av.offsetHeight : null,
      rows
    }
  })()`)
  if (card.w !== 280) fail('card width ' + card.w)
  if (card.primary !== tt('Signed out')) fail('identity line: ' + JSON.stringify(card.primary))
  if (card.avatar !== '30x30') fail('identity avatar: ' + card.avatar)
  if (card.dividers !== 1) fail('expected exactly one divider (no plan block), got ' + card.dividers)
  if (card.planish) fail('plan/credit text leaked into the signed-out card')
  const labels = card.rows.map((r) => r.label).join('|')
  if (labels !== [tt('Settings'), tt('Feedback'), tt('Sign in')].join('|')) fail('footer rows: ' + labels)
  if (!card.rows[1].disabled) fail('Feedback row is not disabled')
  if (!card.rows[1].title) fail('Feedback row has no honest reason')
  ok(`card: 280px · ${JSON.stringify(card.primary)} · rows [${labels}] · Feedback disabled with the reason`)

  // 4b) visibility + anchoring: the tool row scrolls sideways, so the card anchors
  //     fixed from the button's rect — it must paint outside the scroller and sit
  //     exactly under/right-aligned to the avatar (it used to be clipped away).
  const vis = await ev(`(() => {
    const w = document.querySelector('.acct-wrap').getBoundingClientRect()
    const p = document.querySelector('.acct-pop')
    const r = p.getBoundingClientRect()
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      position: getComputedStyle(p).position,
      under: Math.abs(r.top - (w.bottom + 6)) <= 1,
      flush: Math.abs(r.right - w.right) <= 1,
      hittable: !!(at && at.closest && at.closest('.acct-pop'))
    }
  })()`)
  if (vis.position !== 'fixed' || !vis.under || !vis.flush) fail('anchoring: ' + JSON.stringify(vis))
  if (!vis.hittable) fail('card not hittable at its own center (clipped by the scroller?)')
  ok('card anchors fixed under the avatar and paints outside the tool row’s scroller')

  // 5) Sign in → the honest message lands in the card's lastError slot.
  await ev("document.querySelectorAll('.acct-pop .acct-row')[2].click()")
  if (!(await until(() => ev("!!document.querySelector('.acct-error')"), 2000))) fail('error line did not appear')
  const errText = await ev("document.querySelector('.acct-error').textContent")
  if (!/no Palmier account backend/.test(errText)) fail('error text: ' + JSON.stringify(errText))
  ok('Sign in surfaces the honest no-backend line in the error slot')
  if (!(await ev("!!document.querySelector('.acct-pop')"))) fail('popover closed on Sign in (error would be invisible)')

  // screenshot with the card + error visible.
  await shot('ui-79-account.png')

  // 6) Settings row → real Settings dialog + popover closes.
  await ev("document.querySelectorAll('.acct-pop .acct-row')[0].click()")
  await sleep(300)
  if (await ev("!!document.querySelector('.acct-pop')")) fail('popover stayed open after Settings')
  if ((await ev('window.__palmierStore.getState().settingsOpen')) !== true) fail('settings dialog did not open')
  ok('Settings row opens the real Settings dialog and dismisses the card')
  await ev('window.__palmierStore.getState().setSettingsOpen(false)')
  await sleep(200)
  if ((await ev('window.__palmierStore.getState().settingsOpen')) !== false) fail('settings did not close')

  // 7) Escape dismisses.
  await ev("document.querySelector('.acct-btn').click()")
  if (!(await until(() => ev("!!document.querySelector('.acct-pop')"), 2000))) fail('reopen failed')
  await ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  const escaped = await until(async () => ((await ev("!!document.querySelector('.acct-pop')")) ? null : 'gone'), 2000)
  if (escaped !== 'gone') fail('Escape did not dismiss')
  ok('Escape dismisses the card')

  // 8) outside pointerdown dismisses (the ripple menu's guard).
  await ev("document.querySelector('.acct-btn').click()")
  if (!(await until(() => ev("!!document.querySelector('.acct-pop')"), 2000))) fail('reopen failed (2)')
  await ev("document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))")
  const dismissed = await until(async () => ((await ev("!!document.querySelector('.acct-pop')")) ? null : 'gone'), 2000)
  if (dismissed !== 'gone') fail('outside pointerdown did not dismiss')
  ok('outside pointerdown dismisses the card')

  // 9) the ripple chevron menu hangs off the same tool row and was clipped the same
  //    way — its fix (same fixed anchoring) rides along; hit-test proves visibility.
  await ev("document.querySelector('.ripple-toggle').click()")
  if (!(await until(() => ev("!!document.querySelector('.ripple-menu')"), 2000))) fail('ripple menu did not open')
  const rip = await ev(`(() => {
    const m = document.querySelector('.ripple-menu')
    const r = m.getBoundingClientRect()
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return { inMenu: !!(at && at.closest && at.closest('.ripple-menu')), top: Math.round(r.top) }
  })()`)
  if (!rip.inMenu) fail('ripple menu is clipped (center hit test missed it)')
  ok('ripple chevron menu also paints outside the tool row’s scroller')
  await ev("document.querySelector('.ripple-toggle').click()")
  if ((await until(async () => ((await ev("!!document.querySelector('.ripple-menu')")) ? null : 'gone'), 2000)) !== 'gone') {
    fail('ripple menu did not close on toggle')
  }

  console.log('ACCOUNT E2E PASS')
} catch (e) {
  exitRc = 1
  console.error('ACCOUNT E2E FAIL: ' + e.message)
} finally {
  // always-run: leave the UI as found (popover closed, settings closed).
  try {
    if (await ev("!!document.querySelector('.acct-pop')")) {
      await ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
      await sleep(200)
    }
    if ((await ev('window.__palmierStore && window.__palmierStore.getState().settingsOpen')) === true) {
      await ev('window.__palmierStore.getState().setSettingsOpen(false)')
    }
  } catch (e) {
    console.log('cleanup note: ' + e.message)
  }
  try { ws.close() } catch { /* done */ }
}
process.exit(exitRc)
