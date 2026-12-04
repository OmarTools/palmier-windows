/**
 * Palmier Pro for Windows — Electron main process.
 *
 * The main process owns the document (`EditorStore`), the MCP server and FFmpeg.
 * The renderer only *views* the document and sends intents: every UI mutation goes
 * through the same `executeTool` entry point the MCP server uses, so a human edit and
 * an agent edit are the exact same undo action.
 */
import { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeImage, type MenuItem, type MenuItemConstructorOptions } from 'electron'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { store, storageDir } from './store'
import { mcpServer } from './mcp/server'
import { executeTool } from './mcp/executor'
import {
  createProjectInteractive, homeEntries, registerCurrentProject, removeRegistryEntry,
  restoreLastProject, saveAsProject, trashProjects, uniqueProjectName
} from './mcp/impl/project'
import { getExportQueue, sheetRows } from './export/exporter'
import { notifyExportFinished } from './notifications'
import { broadcastDocChange, handleFrameResult, handleTextLayerResult, markRendererReady } from './framebridge'
import { mediaUrlFor, registerMediaProtocol, registerMediaSchemes } from './mediaprotocol'
import { runFfmpeg } from './ffmpeg'
import { thumbnails } from './thumbnails'
import { waveformDataFor } from './analysis/visuals'
import { parseSubtitles } from './mcp/impl/media'
import { decodeAudioWindow } from './analysis/scrubPcm'
import { bakeDenoised, cachedDenoisedPath } from './analysis/denoiseBake'
import { getSettings, settingsView, updateSettings } from './settings'
import { activeUiLanguage, mt, rememberBootLanguage, settingsLanguages } from './i18n'
import type { LanguageId } from '@shared/languages'
import { skillStore, skillCatalog, performSkillSync, NEW_SKILL_TEMPLATE } from './skills'
import { agentService } from './agent/service'
import { runAgentSmoke } from './agent/smoke'
import { placementCheck } from './projectsettings'
import type {
  SettingsPatch, ClipboardClip, HelpTab, MenuActionId, MenuState, ProjectActionResult,
  HomeDeleteResult, HomeProjectEntry
} from '../shared/api'
import type {
  SkillsStateView, SkillStatus, SkillActionResult, SkillCreateResult, SkillCopyResult,
  SkillExternalAgentId
} from '@shared/skills'
import { chordFromLabel } from '../shared/api'
import { duplicateClips, pasteClips } from './clipclipboard'
import { rippleTrimClip } from './rippletrim'
import type { MediaSource, ProjectSettingsPlacementCheck } from '@shared/model'

// Must happen before `app.ready`.
registerMediaSchemes()

/**
 * The window/taskbar icon. Packaged builds ship `build/icon.ico` as an extra resource
 * (see package.json `build.extraResources`); a dev run reads it from the checkout so
 * `npm run dev` shows the same mark as the installed app.
 */
function appIconPath(): string | undefined {
  if (process.platform !== 'win32') return undefined
  const candidates = [
    path.join(process.resourcesPath, 'icon.ico'),
    path.join(app.getAppPath(), 'build', 'icon.ico')
  ]
  return candidates.find((candidate) => fs.existsSync(candidate))
}

// ---------------------------------------------------------------------------
// diagnostics — the renderer's console and a liveness watchdog both land in the
// dev log, so a frozen event loop or a silent webview error is visible.
// ---------------------------------------------------------------------------

process.on('uncaughtException', (e) => console.error('[main] uncaughtException', e))
process.on('unhandledRejection', (e) => console.error('[main] unhandledRejection', e))

let lastTick = Date.now()
let lastLagLog = 0
setInterval(() => {
  const now = Date.now()
  const lag = now - lastTick
  lastTick = now
  if (lag > 1000 && now - lastLagLog > 2000) {
    lastLagLog = now
    console.warn(`[watchdog] main event loop blocked for ${lag}ms`)
  }
}, 250)

let win: BrowserWindow | null = null
/** `HelpWindowController` — one Help window for the whole app (rebuilt after it closes). */
let helpWin: BrowserWindow | null = null
/**
 * `HomeWindowController.shared` — one Home window, and it is the launch surface: the original
 * opens it from `applicationDidFinishLaunching` and restores no document (`AppDelegate.swift`).
 * The editor window exists from the start anyway (the MCP frame round-trip and the export
 * queue both need a live web contents) but stays hidden until a project is actually open.
 */
let homeWin: BrowserWindow | null = null
/** `NSApplication.terminate` — after this the window `close` handlers stop holding windows in. */
let quitting = false
/** The project the windows last reflected; the store's change handler reconciles them to it. */
let shownProjectPath: string | null = null

// ---------------------------------------------------------------------------
// snapshots
// ---------------------------------------------------------------------------

function editorSnapshot() {
  return {
    ...store.snapshot(),
    canUndo: store.canUndo,
    canRedo: store.canRedo,
    undoActionName: store.undoActionName,
    redoActionName: store.redoActionName,
    highlightClipIds: store.highlightClipIds,
    highlightRange: store.highlightRange
  }
}

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

/**
 * JS the `PALMIER_SHOT` harness runs in the page so a screenshot can show the parts that
 * normally need mouse input: it selects a clip (opens the Inspector), switches the Media
 * panel to **Index → Markers**, clicks a marker row and commits a Time field, walks
 * Captions / Audio / Media, opens the timeline menu, then opens the Export sheet and
 * steps through Timeline and Palmier Project, and finally closes the sheet and opens a
 * media tile's context menu with its Move-to-Folder flyout, followed by the timeline's
 * clip menu (Copy → Paste → Paste Settings) and the empty-lane menu over a gap, while
 * `did-finish-load` schedules the matching captures. Dev builds only — the store is exposed as `window.__palmierStore`.
 */
function stageUiForShot(): string {
  return `(() => {
    const s = window.__palmierStore?.getState?.()
    if (!s) return 'no store'
    const tl = s.snapshot?.doc.timelines.find((t) => t.id === s.activeTimelineId)
      ?? s.snapshot?.doc.timelines[0]
    const clips = tl?.tracks.flatMap((t) => (t.hidden ? [] : t.clips)) ?? []
    // Prefer a multicam clip so the shot also shows the Multicam section.
    const clip = clips.find((c) => c.multicamGroupId) ?? clips[0]
    if (clip) s.select([clip.id])
    const tabs = document.querySelectorAll('.mp-tab')
    if (tabs.length >= 2) tabs[1].click()
    // The Index browser only exists after React repaints, so the sub-tab click and the
    // two real interactions below are deferred; the harness shoots 600 ms after this.
    setTimeout(() => {
      const sub = document.querySelectorAll('.ib-tab')
      if (sub.length >= 2) sub[1].click()
      setTimeout(() => {
        // 1. clicking a marker row must select it and seek the playhead to it
        const row = document.querySelector('.ibm-row')
        if (row) row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        // 2. committing a Time field must run 'manage_markers' with the parsed frame
        const field = document.querySelectorAll('.ibm-time')[1]
        if (field) {
          const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')
            ?.set
          const p = String(field.value).split(':').map(Number)
          if (set && p.length === 4 && p.every(function (v) { return isFinite(v) })) {
            // nudge one second forward so the commit is never a no-op across runs
            p[2] += 1
            if (p[2] > 59) { p[2] = 0; p[1] += 1 }
            if (p[1] > 59) { p[1] = 0; p[0] += 1 }
            set.call(
              field,
              p.map(function (v) { return String(v).padStart(2, '0') }).join(':')
            )
            field.dispatchEvent(new Event('input', { bubbles: true }))
            // let React flush onChange (the draft) before the commit reads it
            setTimeout(function () {
              field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
            }, 60)
          }
        }
      }, 150)
    }, 80)
    // Walk the remaining panel tabs; main captures at +4 s / +8 s / +12 s.
    setTimeout(function () { if (tabs.length >= 3) tabs[2].click() }, 2000)
    setTimeout(function () { if (tabs.length >= 4) tabs[3].click() }, 6000)
    setTimeout(function () { if (tabs.length >= 1) tabs[0].click() }, 10000)
    // …then raise the timeline tab strip and open a tab's context menu so the +12 s
    // capture shows TimelineTabBar — one timeline means it starts collapsed exactly
    // where isTimelineTabBarExpanded leaves it, so the toggle has to raise it. Two beats:
    // the strip has to be in the DOM before there is a tab to right-click.
    setTimeout(function () {
      const toggle = document.querySelector('.tabs-btn')
      if (toggle) toggle.click()
    }, 10500)
    setTimeout(function () {
      const tab = document.querySelector('.tl-tab')
      if (tab) {
        const r = tab.getBoundingClientRect()
        tab.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, clientX: r.left + 20, clientY: r.top + 6
        }))
      }
    }, 11200)
    // …and the Export sheet: open it on Video, step to Timeline at +17 s and to
    // Palmier Project at +20 s so main captures each destination at +15/+18/+21 s.
    setTimeout(function () {
      // The strip and its menu opened at +11 s would otherwise float over the sheet shots.
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true
      }))
      const toggle = document.querySelector('.tabs-btn')
      if (toggle) toggle.click()
      const b = document.querySelector('.toolbar .btn.primary')
      if (b) b.click()
    }, 14000)
    setTimeout(function () {
      const d = document.querySelectorAll('.ex-dest-btn')
      if (d.length >= 2) d[1].click()
    }, 17000)
    setTimeout(function () {
      const d = document.querySelectorAll('.ex-dest-btn')
      if (d.length >= 3) d[2].click()
    }, 20000)
    // …then close the sheet and open a media tile's context menu with its
    // Move to Folder flyout forced open (CSS :hover needs a real mouse), so the
    // +24 s capture shows the ported AssetThumbnailView menu. The tile is filed into
    // a folder first, otherwise the flyout would hold nothing but New Folder.
    let filed = false
    setTimeout(function () {
      const close = document.querySelector('.export-dialog button[aria-label="Close"]')
      if (close) close.click()
      const openMenu = function () {
        const tile = document.querySelector('.media-item')
        if (tile) {
          const r = tile.getBoundingClientRect()
          tile.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 12
          }))
        }
        // React renders the menu after this handler returns, so the flyout is styled later.
        setTimeout(function () {
          const sub = document.querySelector('#media-ctx-menu .ctx-sub')
          if (sub) sub.style.display = 'flex'
        }, 250)
      }
      const man = s.snapshot ? s.snapshot.manifest : null
      const first = man && man.entries && man.entries.length ? man.entries[0] : null
      if (first && s.run && !(man.folders || []).some(function (f) { return f.name === 'Staged' })) {
        Promise.resolve(s.run('organize_media', {
          createFolders: ['Staged'],
          moves: [{ items: [first.id], into: 'Staged' }]
        })).then(function (r) { filed = !!r; openMenu() }, openMenu)
      } else {
        openMenu()
      }
    }, 22500)
    // Dev-only end-to-end check of Extract Audio: click the item (the staged tile is a
    // video with audio), confirm the new asset + file, then undo the import so the
    // harness leaves the library as it found it.
    setTimeout(function () {
      const items = document.querySelectorAll('#media-ctx-menu .ctx-item')
      for (let i = 0; i < items.length; i++) {
        if (items[i].textContent === 'Extract Audio') { items[i].click(); break }
      }
    }, 25500)
    // One undo drops the imported asset; the folder filing is undone only when this
    // run created it, so the harness never walks back a stranger's edit.
    setTimeout(function () { window.palmier.undo() }, 28000)
    setTimeout(function () { if (filed) window.palmier.undo() }, 28500)

    // ---- Timeline context menus (TimelineView.menu(for:) / emptyAreaMenu): open a
    // clip menu, Copy, reopen (Paste appears), Paste, then reopen on the *pasted* clip
    // (Paste Settings appears) — all undone. Then split + move a clip so the lane holds a
    // real gap, open the empty-lane menu over it, and walk those two edits back too.
    const fresh = function () { return window.__palmierStore.getState() }
    const activeTimeline = function () {
      const st = fresh()
      const doc = st.snapshot ? st.snapshot.doc : null
      if (!doc) return null
      return doc.timelines.find(function (t) { return t.id === st.activeTimelineId }) || doc.timelines[0]
    }
    const clipCount = function () {
      const t = activeTimeline()
      let n = 0
      if (t) t.tracks.forEach(function (tr) { n += tr.clips.length })
      return n
    }
    // Direct text only: a flyout parent's textContent would swallow its submenu labels.
    const labelOf = function (c) {
      let out = ''
      for (let i = 0; i < c.childNodes.length; i++) {
        const node = c.childNodes[i]
        if (node.nodeType === 3) out += node.nodeValue
      }
      return out.trim()
    }
    const menuItems = function () {
      return Array.from(document.querySelectorAll('#tl-ctx-menu > .ctx-item')).map(function (c) {
        return labelOf(c) + (c.classList.contains('disabled') ? ' [disabled]' : '')
      })
    }
    const menuSubs = function () {
      return Array.from(document.querySelectorAll('#tl-ctx-menu .ctx-sub')).map(function (sub) {
        return Array.from(sub.querySelectorAll('.ctx-item')).map(labelOf)
      })
    }
    // Where the menu really is: rect, computed style, and whatever owns the pixels on top
    // of it (elementFromPoint returns null when the point is outside the viewport).
    const menuGeom = function () {
      const el = document.getElementById('tl-ctx-menu')
      if (!el) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      const at = document.elementFromPoint(Math.round(r.left + 30), Math.round(r.top + 8))
      return {
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        style: cs.position + '/' + cs.display + '/op=' + cs.opacity + '/z=' + cs.zIndex + '/' + cs.visibility,
        top: at ? (at.id || (at.className + '') || at.tagName) : 'outside-viewport',
        vw: window.innerWidth, vh: window.innerHeight
      }
    }
    const openClipMenu = function (laneIndex, clipIndex, fromRight) {
      const lane = document.querySelectorAll('.tl-lane')[laneIndex]
      const els = lane ? lane.querySelectorAll('.tl-clip') : []
      const el = els[clipIndex >= 0 ? clipIndex : els.length - 1]
      if (!el) return false
      const r = el.getBoundingClientRect()
      // fromRight parks the click on the clip's trailing edge so Paste lands after it.
      el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true,
        clientX: fromRight ? r.right - 2 : r.left + 4,
        clientY: r.top + 10
      }))
      return true
    }
    const clickItem = function (label) {
      const items = document.querySelectorAll('#tl-ctx-menu > .ctx-item')
      for (let i = 0; i < items.length; i++) {
        if (labelOf(items[i]) === label) { items[i].click(); return true }
      }
      return false
    }
    const closeMenus = function () {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    }
    // TimelineInputController.hitTestGap — the first empty span that has a clip behind it.
    const findGap = function () {
      const st = fresh()
      const t = activeTimeline()
      if (!t) return null
      for (let ti = 0; ti < t.tracks.length; ti++) {
        const clips = t.tracks[ti].clips.slice().sort(function (a, b) { return a.startFrame - b.startFrame })
        for (let i = 0; i + 1 < clips.length; i++) {
          const a = clips[i].startFrame + clips[i].durationFrames
          const b = clips[i + 1].startFrame
          if (b > a + 1) return { track: ti, start: a, end: b, zoom: st.zoom }
        }
      }
      return null
    }

    const baseline = clipCount()
    const baseTl = activeTimeline()
    const baselineTracks = baseTl ? baseTl.tracks.length : 0
    let pasted = false
    let gapReady = false
    // Transition log for the menu's lifetime: records every appear/disappear with the
    // clip count and selection, so a menu that opens for the probe but not the capture
    // can be pinned to the change that closed it.
    const watchMenu = function (tag, untilMs) {
      const t0 = Date.now()
      let last = null
      const id = setInterval(function () {
        const el = document.getElementById('tl-ctx-menu')
        const n = el ? el.querySelectorAll(':scope > .ctx-item').length : 0
        const key = n > 0
        if (key !== last) {
          last = key
          const t = activeTimeline()
          const first = t && t.tracks[0] && t.tracks[0].clips[0] ? t.tracks[0].clips[0].id : 'none'
          console.log('[shot] ' + tag + ' menu=' + key + ' items=' + n + ' dt=' + (Date.now() - t0) +
            ' clips=' + clipCount() + ' first=' + first + ' busy=' + fresh().busy +
            ' sel=' + JSON.stringify(fresh().selection))
        }
        if (Date.now() - t0 > untilMs) clearInterval(id)
      }, 50)
    }
    setTimeout(function () { watchMenu('tlwatch1', 3200); openClipMenu(0, 0, false) }, 30000)
    setTimeout(function () {
      console.log('[shot] tlmenu ' + JSON.stringify({ clips: clipCount(), items: menuItems(), subs: menuSubs(), geom: menuGeom() }))
    }, 30500)
    setTimeout(function () { clickItem('Copy') }, 33000)
    setTimeout(function () { openClipMenu(0, 0, true) }, 33300)
    setTimeout(function () {
      console.log('[shot] tlmenu2 ' + JSON.stringify({ items: menuItems() }))
    }, 33800)
    setTimeout(function () { pasted = clickItem('Paste') }, 34500)
    setTimeout(function () {
      const st = fresh()
      console.log('[shot] tlpaste ' + JSON.stringify({
        clicked: pasted, clips: clipCount(), baseline: baseline,
        selection: st.selection, undo: st.snapshot ? st.snapshot.undoActionName : null
      }))
    }, 35300)
    setTimeout(function () { watchMenu('tlwatch2', 3200); openClipMenu(0, -1, false) }, 36000)
    setTimeout(function () {
      console.log('[shot] tlmenu3 ' + JSON.stringify({ items: menuItems(), selection: fresh().selection, geom: menuGeom() }))
    }, 36500)
    setTimeout(function () { closeMenus() }, 38000)
    // The paste is the only edit so far, so one undo takes the timeline back to baseline.
    setTimeout(function () { window.palmier.undo() }, 38500)
    setTimeout(function () {
      console.log('[shot] tlundo ' + JSON.stringify({ clips: clipCount(), baseline: baseline }))
    }, 39000)
    // Split the first clip and shift its right half, opening a gap for the empty-lane menu.
    setTimeout(function () {
      const t = activeTimeline()
      const tr = t && t.tracks.length ? t.tracks[0] : null
      if (!tr || !tr.clips.length) return
      const src = tr.clips[0]
      const mid = src.startFrame + Math.floor(src.durationFrames / 2)
      if (src.durationFrames < 8) return
      Promise.resolve(s.run('split_clips', { splits: [{ clipId: src.id, atFrame: mid }] })).then(function (res) {
        if (!res) return
        const t2 = activeTimeline()
        const right = t2 ? t2.tracks[0].clips.find(function (c) { return c.startFrame === mid }) : null
        if (!right) return
        return Promise.resolve(s.run('move_clips', { moves: [{ clipId: right.id, toFrame: mid + 60 }] }))
          .then(function (m) { gapReady = !!m })
      })
    }, 40000)
    setTimeout(function () {
      const gap = gapReady ? findGap() : null
      if (!gap) return
      const lane = document.querySelectorAll('.tl-lane')[gap.track]
      if (!lane) return
      const r = lane.getBoundingClientRect()
      const mid = (gap.start + gap.end) / 2
      lane.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: r.left + mid * gap.zoom, clientY: r.top + 12
      }))
    }, 41700)
    setTimeout(function () {
      console.log('[shot] tlempty ' + JSON.stringify({ ready: gapReady, items: menuItems(), geom: menuGeom() }))
    }, 42200)
    setTimeout(function () { closeMenus() }, 43700)
    // Only this run's split + move are walked back — never a stranger's edit.
    setTimeout(function () { if (gapReady) window.palmier.undo() }, 44200)
    setTimeout(function () { if (gapReady) window.palmier.undo() }, 44700)
    setTimeout(function () {
      console.log('[shot] tlrestore ' + JSON.stringify({ clips: clipCount(), baseline: baseline }))
    }, 45500)

    // ------------------------------------- project settings + Add Text (Inspector / toolbar)
    const textOf = function (sel) { const el = document.querySelector(sel); return el ? el.textContent : null }
    const sheetButtons = function () {
      return Array.from(document.querySelectorAll('.aspect-sheet button'))
    }
    setTimeout(function () { s.setPlayhead(0); s.select([]) }, 46500)
    setTimeout(function () {
      console.log('[shot] projset ' + JSON.stringify({
        head: textOf('.insp-title strong'),
        dur: textOf('.insp-title em'),
        rows: Array.from(document.querySelectorAll('.inspector .field')).map(function (f) {
          const label = f.querySelector('span')
          const value = f.querySelector('select')
          return (label ? label.textContent : '?') + '=' +
            (value && value.selectedIndex >= 0 ? value.options[value.selectedIndex].textContent : '?')
        }),
        sheet: !!document.querySelector('.aspect-sheet')
      }))
    }, 47000)
    // Open the "Custom…" menu entry the way a pick would: set the option, fire React's change.
    setTimeout(function () {
      const sels = document.querySelectorAll('.inspector select')
      const aspect = sels[sels.length - 1]
      if (aspect) {
        aspect.value = '__custom'
        aspect.dispatchEvent(new Event('change', { bubbles: true }))
      }
    }, 48500)
    setTimeout(function () {
      const sheet = document.querySelector('.aspect-sheet')
      const field = sheet ? sheet.querySelector('.sheet-res, .sheet-error') : null
      const inputs = sheet
        ? Array.from(sheet.querySelectorAll('input')).map(function (i) { return i.value })
        : []
      console.log('[shot] projcustom ' + JSON.stringify({
        open: !!sheet,
        title: sheet ? textOf('.aspect-sheet h2') : null,
        fields: inputs,
        value: field ? field.textContent : null
      }))
    }, 49000)
    setTimeout(function () {
      const buttons = sheetButtons()
      const cancel = buttons.find(function (b) { return b.textContent === 'Cancel' })
      if (cancel) cancel.click()
    }, 50500)
    setTimeout(function () { void Promise.resolve(s.addText()) }, 51500)
    setTimeout(function () {
      const t = activeTimeline()
      console.log('[shot] addtext ' + JSON.stringify({
        clips: clipCount(),
        tracks: t ? t.tracks.length : 0,
        sel: fresh().selection,
        undo: fresh().snapshot ? fresh().snapshot.undoActionName : null,
        head: textOf('.insp-title strong')
      }))
    }, 52500)
    setTimeout(function () { window.palmier.undo() }, 54000)
    setTimeout(function () {
      const t = activeTimeline()
      console.log('[shot] textrestore ' + JSON.stringify({
        clips: clipCount(),
        tracks: t ? t.tracks.length : 0,
        baseline: baseline,
        baselineTracks: baselineTracks,
        sel: fresh().selection
      }))
    }, 55000)

    // Media panel drop zone: a synthetic Explorer-style drag (files, no media id). The
    // payload File carries no native path, so the expected outcome is the handler running
    // and reporting that honestly — which is what proves the zone is wired end to end.
    setTimeout(function () {
      const list = document.querySelector('.media-list')
      const probeFile = new File(['x'], 'probe.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(probeFile)
      const ev = new DragEvent('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'dataTransfer', { value: dt })
      const dispatched = list ? list.dispatchEvent(ev) : false
      console.log('[shot] dropzone ' + JSON.stringify({
        wired: !!list,
        prevented: !dispatched,
        hasPathField: 'path' in probeFile,
        directPath: probeFile.path || '',
        viaWebUtils: (function () {
          try { return window.palmier.getPathForFile(probeFile) || '' }
          catch (e) { return 'throw' }
        })(),
        toast: (function () { const t = document.querySelector('.toast span'); return t ? t.textContent : null })()
      }))
    }, 56000)

    // ---- Wave 2 staging: the toolbar's tool modes, a Razor cut, a Trim/slip drag, the
    // ripple chevron menu and the key table. Every document edit made below is walked
    // back, so each capture shows one feature on top of the same baseline.
    setTimeout(function () {
      const b = document.querySelector('.ripple-toggle')
      if (b) b.click()
    }, 57500)
    setTimeout(function () {
      const m = document.querySelector('.ripple-menu-wrap .ctx-menu')
      const items = m ? Array.from(m.querySelectorAll('.ctx-item')) : []
      console.log('[shot] ripplemenu ' + JSON.stringify({
        open: !!m,
        items: items.map(function (c) {
          return c.textContent + (c.classList.contains('checked') ? ' [checked]' : '')
        }),
        store: fresh().rippleMarkers
      }))
    }, 58200)
    // Close it again so it does not float over the Razor captures (+63 s).
    setTimeout(function () {
      const b = document.querySelector('.ripple-toggle')
      if (b) b.click()
    }, 60000)

    // The widest clip in lane 0 — the only one whose midpoint is safely clear of the
    // snap points (clip edges, second boundaries) that would swallow the cut.
    const widestClip = function () {
      const lane = document.querySelectorAll('.tl-lane')[0]
      const els = lane ? Array.from(lane.querySelectorAll('.tl-clip')) : []
      let best = null
      for (let i = 0; i < els.length; i++) {
        const r = els[i].getBoundingClientRect()
        if (!best || r.width > best.width) best = { el: els[i], width: r.width }
      }
      return best ? best.el : null
    }
    const clipEl = function (id) {
      return document.querySelector('.tl-clip[data-clip="' + (id || '') + '"]')
    }
    // isSlipEligible — image and text clips have no bounded source and a multicam
    // member would drift from its group, so the slip search skips both and only takes a
    // clip the lanes are actually drawing (the drag is dispatched on its element).
    const slipCandidate = function () {
      const t = activeTimeline()
      if (!t) return null
      for (let ti = 0; ti < t.tracks.length; ti++) {
        const clips = t.tracks[ti].clips
        for (let i = 0; i < clips.length; i++) {
          const c = clips[i]
          if (c.durationFrames < 9) continue
          if (c.mediaType === 'image' || c.mediaType === 'text' || c.multicamGroupId) continue
          if (!clipEl(c.id)) continue
          return c
        }
      }
      return null
    }
    // The slip target can sit on any track, so look it up the same way.
    const findSlipClip = function () {
      const t = activeTimeline()
      if (!t) return null
      for (let ti = 0; ti < t.tracks.length; ti++) {
        const c = t.tracks[ti].clips.find(function (x) { return x.id === slipId })
        if (c) return c
      }
      return null
    }
    // Undo until the lane reads back the baseline. A linked slip or a multi-track
    // ripple delete lands one history entry per partner/track, so a fixed undo count
    // drifts — count the entries instead, and stop hard at the cap so a run can never
    // walk back into history this script did not create.
    const undoUntil = function (want, max, done) {
      const step = function (n) {
        if (clipCount() === want) { done(n); return }
        if (n >= max) { done(-1); return }
        Promise.resolve(window.palmier.undo())
          .then(function () { setTimeout(function () { step(n + 1) }, 120) })
      }
      step(0)
    }
    const point = function (el, fx) {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width * (fx || 0.5), y: r.top + r.height * 0.5 }
    }

    // Razor: turn the tool on, hover a clip (the guide line the click will cut on) …
    setTimeout(function () {
      const tools = document.querySelectorAll('.tool-group .btn')
      if (tools[1]) tools[1].click()
    }, 61000)
    setTimeout(function () {
      const el = widestClip()
      if (el) {
        const p = point(el, 0.5)
        el.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true, cancelable: true, clientX: p.x, clientY: p.y
        }))
      }
    }, 61400)
    setTimeout(function () {
      // Read a beat later: the guide is a React state update, not a synchronous DOM
      // write, so querying it in the hover's own tick always comes back null.
      const guide = document.querySelector('.tl-razor')
      console.log('[shot] razor ' + JSON.stringify({
        tool: fresh().toolMode,
        guide: guide ? guide.style.left : null
      }))
    }, 61800)
    // …then click it: one click, one cut.
    setTimeout(function () {
      const el = widestClip()
      if (el) {
        const p = point(el, 0.5)
        el.dispatchEvent(new MouseEvent('mousedown', {
          bubbles: true, cancelable: true, button: 0, clientX: p.x, clientY: p.y
        }))
        el.dispatchEvent(new MouseEvent('mouseup', {
          bubbles: true, cancelable: true, button: 0, clientX: p.x, clientY: p.y
        }))
      }
    }, 64000)
    setTimeout(function () {
      console.log('[shot] razorsplit ' + JSON.stringify({
        clips: clipCount(),
        baseline: baseline,
        tool: fresh().toolMode,
        undo: fresh().snapshot ? fresh().snapshot.undoActionName : null
      }))
    }, 64800)
    // Walk the split back and hand the cursor to Pointer before the slip run.
    setTimeout(function () {
      window.palmier.undo()
      const tools = document.querySelectorAll('.tool-group .btn')
      if (tools[0]) tools[0].click()
    }, 67000)

    // Trim: give a clip source headroom exactly the way a user would (Trim Start to
    // Playhead), then switch on the Trim tool for the slip drag.
    let slipId = null
    let slipType = ''
    let trimBefore = 0
    let startBefore = 0
    setTimeout(function () {
      const clip = slipCandidate()
      if (!clip) {
        console.log('[shot] slip noclip')
        return
      }
      slipId = clip.id
      slipType = clip.mediaType
      trimBefore = clip.trimStartFrame
      startBefore = clip.startFrame
      const st = fresh()
      st.select([clip.id])
      st.setPlayhead(clip.startFrame + Math.max(2, Math.floor(clip.durationFrames / 3)))
      const ae = document.activeElement
      if (ae && ae.blur) ae.blur()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true, cancelable: true }))
    }, 68000)
    setTimeout(function () {
      const t = activeTimeline()
      const clip = findSlipClip()
      const tools = document.querySelectorAll('.tool-group .btn')
      if (tools[2]) tools[2].click()
      console.log('[shot] sliptrim ' + JSON.stringify({
        id: slipId,
        type: slipType,
        trimBefore: trimBefore,
        trimAfter: clip ? clip.trimStartFrame : null,
        tool: fresh().toolMode
      }))
    }, 68800)
    // Grab the body and drag it 40 px right — inside the headroom Trim Start just made.
    setTimeout(function () {
      const el = clipEl(slipId)
      if (!el) return
      const p = point(el, 0.4)
      el.__slipPt = p
      el.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, button: 0, clientX: p.x, clientY: p.y
      }))
    }, 69500)
    setTimeout(function () {
      const el = clipEl(slipId)
      if (!el || !el.__slipPt) return
      el.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, cancelable: true,
        clientX: el.__slipPt.x + 40, clientY: el.__slipPt.y
      }))
    }, 69700)
    // Mid-drag read: the badge proves the slip gesture actually started — an ineligible
    // clip (image/text/multicam) refuses it instead, which shows up here as null — and
    // twoUp proves the viewer's two-up came up with it (it needs a video source, so an
    // audio-only clip that slips still reports no panes).
    setTimeout(function () {
      const badge = document.querySelector('.tl-slip-badge')
      const clip = findSlipClip()
      const toast = document.querySelector('.toast')
      const two = document.querySelector('.preview-two-up')
      const chips = document.querySelectorAll('.preview-two-up .two-up-chip')
      console.log('[shot] slipdrag ' + JSON.stringify({
        badge: badge ? badge.textContent : null,
        twoUp: two ? chips.length : null,
        twoUpText: two ? (two.textContent || '').slice(0, 64) : null,
        type: clip ? clip.mediaType : null,
        trim: clip ? clip.trimStartFrame : null,
        toast: toast ? toast.textContent : null
      }))
    }, 70000)
    // The capture at +70.5 s lands mid-drag, so the slip badge is on screen.
    setTimeout(function () {
      const el = clipEl(slipId)
      if (!el || !el.__slipPt) return
      el.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, cancelable: true,
        clientX: el.__slipPt.x + 40, clientY: el.__slipPt.y
      }))
    }, 71500)
    setTimeout(function () {
      const t = activeTimeline()
      const clip = findSlipClip()
      console.log('[shot] slip ' + JSON.stringify({
        trimBefore: trimBefore,
        trimAfter: clip ? clip.trimStartFrame : null,
        moved: clip ? clip.startFrame : null,
        tool: fresh().toolMode
      }))
    }, 72300)
    // Walk back until the clip reads exactly as it started: a linked slip lands one
    // history entry per partner, and Trim Start to Playhead can be a move plus a trim,
    // so a fixed count leaves the clip half-restored. Cursor home to Pointer either way.
    setTimeout(function () {
      const report = function (n, ok) {
        const clip = findSlipClip()
        const tools = document.querySelectorAll('.tool-group .btn')
        if (tools[0]) tools[0].click()
        console.log('[shot] sliprestore ' + JSON.stringify({
          undone: n,
          restored: ok,
          trim: clip ? clip.trimStartFrame : null,
          wantTrim: trimBefore,
          start: clip ? clip.startFrame : null,
          wantStart: startBefore,
          clips: clipCount(),
          baseline: baseline,
          tool: fresh().toolMode
        }))
      }
      const step = function (n) {
        const clip = findSlipClip()
        const ok = !!clip && clip.trimStartFrame === trimBefore &&
          clip.startFrame === startBefore && clipCount() === baseline
        if (ok) { report(n, true); return }
        if (n >= 4) { report(n, false); return }
        Promise.resolve(window.palmier.undo())
          .then(function () { setTimeout(function () { step(n + 1) }, 120) })
      }
      step(0)
    }, 73000)

    // Key table. Everything synchronous lands in one line; the marker round trip (an IPC
    // edit plus two undos) is walked a step at a time so each state is read after it
    // has actually arrived.
    setTimeout(function () {
      const ae = document.activeElement
      if (ae && ae.blur) ae.blur()
      const press = function (key, opts) {
        const o = Object.assign({ key: key, bubbles: true, cancelable: true }, opts || {})
        window.dispatchEvent(new KeyboardEvent('keydown', o))
      }
      const out = {}
      press('c'); out.toolC = fresh().toolMode
      press('t'); out.toolT = fresh().toolMode
      press('v'); out.toolV = fresh().toolMode
      const ph0 = fresh().playhead
      press('ArrowRight'); out.step = fresh().playhead - ph0
      press('ArrowRight', { shiftKey: true }); out.skip = fresh().playhead - ph0
      fresh().setPlayhead(ph0)
      press(' ', { code: 'Space' }); out.playOn = fresh().playing
      press(' ', { code: 'Space' }); out.playOff = fresh().playing
      press('a', { ctrlKey: true }); out.selectAll = fresh().selection.length
      press('a', { shiftKey: true }); out.forwardAll = fresh().selection.length
      press('Escape'); out.escapeSel = fresh().selection.length
      out.escapeTool = fresh().toolMode
      out.clips = clipCount()
      out.baseline = baseline
      console.log('[shot] keys ' + JSON.stringify(out))
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'm', bubbles: true, cancelable: true
      }))
    }, 75500)
    setTimeout(function () {
      const m = activeTimeline()
      console.log('[shot] keysM ' + JSON.stringify({ added: m ? m.markers.length : null }))
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'z', ctrlKey: true, bubbles: true, cancelable: true
      }))
    }, 77000)
    setTimeout(function () {
      const m = activeTimeline()
      console.log('[shot] keysUndo ' + JSON.stringify({ markers: m ? m.markers.length : null }))
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true
      }))
    }, 77800)
    setTimeout(function () {
      const m = activeTimeline()
      console.log('[shot] keysRedo ' + JSON.stringify({ markers: m ? m.markers.length : null }))
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'z', ctrlKey: true, bubbles: true, cancelable: true
      }))
    }, 78600)
    setTimeout(function () {
      const m = activeTimeline()
      console.log('[shot] keysDone ' + JSON.stringify({
        markers: m ? m.markers.length : null,
        clips: clipCount(),
        baseline: baseline,
        tool: fresh().toolMode
      }))
    }, 79400)

    // Refusal path: Trim on a multicam member explains itself instead of slipping, and
    // changes nothing. No undo needed — there is no edit to walk back.
    setTimeout(function () {
      const t = activeTimeline()
      let mc = null
      if (t) {
        for (let ti = 0; ti < t.tracks.length && !mc; ti++) {
          const clips = t.tracks[ti].clips
          for (let i = 0; i < clips.length; i++) {
            if (clips[i].multicamGroupId && clipEl(clips[i].id)) { mc = clips[i]; break }
          }
        }
      }
      if (!mc) {
        console.log('[shot] slipmc none')
        return
      }
      fresh().select([mc.id])
      const tools = document.querySelectorAll('.tool-group .btn')
      if (tools[2]) tools[2].click()
      const el = clipEl(mc.id)
      const p = point(el, 0.5)
      el.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, button: 0, clientX: p.x, clientY: p.y
      }))
      el.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, cancelable: true, button: 0, clientX: p.x, clientY: p.y
      }))
      setTimeout(function () {
        const toast = document.querySelector('.toast')
        console.log('[shot] slipmc ' + JSON.stringify({
          toast: toast ? toast.textContent : null,
          badge: !!document.querySelector('.tl-slip-badge'),
          tool: fresh().toolMode
        }))
        const btns = document.querySelectorAll('.tool-group .btn')
        if (btns[0]) btns[0].click()
        window.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape', bubbles: true, cancelable: true
        }))
      }, 400)
    }, 80000)

    // Delete and Ripple Delete straight off the key table (case 51), each walked back
    // to the baseline. Escape first so a marker left selected by an earlier probe
    // cannot take priority over the clips this is measuring.
    setTimeout(function () {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true
      }))
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'a', ctrlKey: true, bubbles: true, cancelable: true
      }))
      const n0 = clipCount()
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Delete', shiftKey: true, bubbles: true, cancelable: true
      }))
      setTimeout(function () {
        console.log('[shot] ripplekey ' + JSON.stringify({
          selected: n0,
          after: clipCount(),
          baseline: baseline,
          undo: fresh().snapshot ? fresh().snapshot.undoActionName : null
        }))
        undoUntil(baseline, 4, function (n) {
          console.log('[shot] rippleundo ' + JSON.stringify({
            undone: n, clips: clipCount(), baseline: baseline
          }))
        })
      }, 800)
    }, 81500)
    setTimeout(function () {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'a', ctrlKey: true, bubbles: true, cancelable: true
      }))
      const n0 = clipCount()
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Delete', bubbles: true, cancelable: true
      }))
      setTimeout(function () {
        console.log('[shot] deletekey ' + JSON.stringify({
          selected: n0,
          after: clipCount(),
          baseline: baseline,
          undo: fresh().snapshot ? fresh().snapshot.undoActionName : null
        }))
        undoUntil(baseline, 4, function (n) {
          console.log('[shot] deleteundo ' + JSON.stringify({
            undone: n,
            clips: clipCount(),
            baseline: baseline,
            sel: fresh().selection.length
          }))
          window.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', bubbles: true, cancelable: true
          }))
        })
      }, 800)
    }, 84000)

    // Escape mid-drag: onCancelTimelineDrag has to fire *before* the app's key handler
    // clears the selection, and a drag released afterwards must commit nothing. The clip
    // needs slip headroom first (the same Q the slip test used) or there is no badge to
    // cancel, and the badge is a React render — so it is read a beat after each event,
    // never in the tick that produced it. Everything that Q does is walked back at the end.
    let escPre = null
    let escQ = 0
    setTimeout(function () {
      const clip = slipCandidate()
      if (!clip) {
        console.log('[shot] escedrag none')
        return
      }
      slipId = clip.id
      escPre = { trim: clip.trimStartFrame, start: clip.startFrame }
      fresh().select([clip.id])
      fresh().setPlayhead(clip.startFrame + Math.max(2, Math.floor(clip.durationFrames / 3)))
      const ae = document.activeElement
      if (ae && ae.blur) ae.blur()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true, cancelable: true }))
      setTimeout(function () {
        const tools = document.querySelectorAll('.tool-group .btn')
        if (tools[2]) tools[2].click()
        const el = clipEl(slipId)
        if (!el) {
          console.log('[shot] escedrag noelement')
          return
        }
        const p = point(el, 0.4)
        el.__escPt = p
        el.dispatchEvent(new MouseEvent('mousedown', {
          bubbles: true, cancelable: true, button: 0, clientX: p.x, clientY: p.y
        }))
      }, 600)
    }, 86500)
    setTimeout(function () {
      const el = clipEl(slipId)
      if (el && el.__escPt) {
        el.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true, cancelable: true,
          clientX: el.__escPt.x + 40, clientY: el.__escPt.y
        }))
      }
      const clip = findSlipClip()
      escQ = clip ? clip.trimStartFrame : -1
    }, 87400)
    setTimeout(function () {
      const started = !!document.querySelector('.tl-slip-badge')
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true
      }))
      setTimeout(function () {
        console.log('[shot] escedrag ' + JSON.stringify({
          started: started,
          badgeAfterEscape: !!document.querySelector('.tl-slip-badge'),
          tool: fresh().toolMode,
          sel: fresh().selection.length
        }))
        const el2 = clipEl(slipId)
        if (el2 && el2.__escPt) {
          el2.dispatchEvent(new MouseEvent('mouseup', {
            bubbles: true, cancelable: true, button: 0,
            clientX: el2.__escPt.x + 40, clientY: el2.__escPt.y
          }))
        }
        setTimeout(function () {
          const clip = findSlipClip()
          console.log('[shot] esccommit ' + JSON.stringify({
            trimAfterQ: escQ,
            trimNow: clip ? clip.trimStartFrame : null,
            committed: !!clip && clip.trimStartFrame !== escQ,
            clips: clipCount(),
            baseline: baseline
          }))
          // Walk back only what this probe created (the Q trim), to its recorded values.
          // With no slip candidate there is nothing recorded — and nothing to undo — so
          // the walk stops before it reads the record (or steps back someone else's edit).
          const step = function (n) {
            if (!escPre) {
              console.log('[shot] escrestore ' + JSON.stringify({
                undone: 0,
                restored: true,
                trim: null,
                wantTrim: null,
                start: null,
                wantStart: null,
                clips: clipCount(),
                baseline: baseline,
                tool: fresh().toolMode
              }))
              return
            }
            const c = findSlipClip()
            const ok = !!c && c.trimStartFrame === escPre.trim && c.startFrame === escPre.start
            if (ok || n >= 4) {
              console.log('[shot] escrestore ' + JSON.stringify({
                undone: n,
                restored: ok,
                trim: c ? c.trimStartFrame : null,
                wantTrim: escPre.trim,
                start: c ? c.startFrame : null,
                wantStart: escPre.start,
                clips: clipCount(),
                baseline: baseline,
                tool: fresh().toolMode
              }))
              return
            }
            Promise.resolve(window.palmier.undo())
              .then(function () { setTimeout(function () { step(n + 1) }, 120) })
          }
          step(0)
        }, 500)
      }, 250)
    }, 87700)

    // Wave 4 — the workspace itself. Each LayoutPreset's tree, a divider drag with the
    // split frame it writes back, the agent column arriving as the root split's first
    // item, and a panel toggle. Every step is a structural read taken after React has
    // landed, so the waits between them are what make the comparisons meaningful.
    setTimeout(function () {
      const press = function (key, opts) {
        const o = Object.assign({ key: key, bubbles: true, cancelable: true }, opts || {})
        window.dispatchEvent(new KeyboardEvent('keydown', o))
      }
      const rect = function (sel) {
        const e = document.querySelector(sel)
        if (!e) return null
        const r = e.getBoundingClientRect()
        return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]
      }
      const read = function () {
        const root = document.querySelector('.preset-root')
        const pane = document.querySelector('.timeline-pane')
        return {
          preset: root ? root.className.replace('preset-root ', '') : null,
          toolbarInPane: !!(pane && pane.querySelector('.toolbar')),
          toolbarTop: !!document.querySelector('.app > .toolbar'),
          dividers: document.querySelectorAll('.divider').length,
          agent: rect('.agent-panel'),
          media: rect('.media-panel'),
          preview: rect('.preview'),
          inspector: rect('.inspector'),
          pane: rect('.timeline-pane')
        }
      }
      const drag = function (sel, dx) {
        const d = document.querySelector(sel)
        if (!d) return false
        const r = d.getBoundingClientRect()
        const o = { bubbles: true, cancelable: true, pointerId: 1 }
        const x = Math.round(r.x) + (dx < 0 ? r.width : 0)
        const y = Math.round(r.y) + (dx < 0 ? r.height : 0)
        d.dispatchEvent(new PointerEvent('pointerdown',
          Object.assign({ clientX: x, clientY: y }, o)))
        window.dispatchEvent(new PointerEvent('pointermove',
          Object.assign({ clientX: x + dx, clientY: y }, o)))
        window.dispatchEvent(new PointerEvent('pointerup',
          Object.assign({ clientX: x + dx, clientY: y }, o)))
        return true
      }
      const base = read()
      press('2', { ctrlKey: true })
      setTimeout(function () {
        const media = read()
        const mediaW = media.media ? media.media[2] : 0
        drag('.preset-media .divider.v', 40)
        setTimeout(function () {
          const dragged = read()
          // Put the frame back where the probe found it, so the next run starts clean.
          drag('.preset-media .divider.v', -40)
          setTimeout(function () {
            const undragged = read()
            press('3', { ctrlKey: true })
            setTimeout(function () {
              const vertical = read()
              press('a', { ctrlKey: true, altKey: true })
              setTimeout(function () {
                const agent = read()
                press('0', { ctrlKey: true })
                setTimeout(function () {
                  const noMedia = read()
                  press('0', { ctrlKey: true })
                  setTimeout(function () {
                    const backOn = read()
                    press('a', { ctrlKey: true, altKey: true })
                    press('1', { ctrlKey: true })
                    setTimeout(function () {
                      const final = read()
                      console.log('[shot] layout ' + JSON.stringify({
                        base: base,
                        media: media,
                        dragWanted: mediaW + 40,
                        dragged: dragged,
                        undragged: undragged,
                        vertical: vertical,
                        agent: agent,
                        noMedia: noMedia,
                        backOn: backOn,
                        final: final
                      }))
                    }, 450)
                  }, 450)
                }, 450)
              }, 450)
            }, 450)
          }, 450)
        }, 450)
      }, 450)
    }, 95000)

    // Wave 5 — the track header column (#15): the colour strip, the reorder grip, the
    // three buttons (keyframe dimmed until #14), the column's own width handle, a row's
    // height edge and the inline rename. Every gesture is a round trip — back where it
    // started before mouse-up/Escape — so the probe cancels its own commits and the
    // document it reads last is the one it read first. The four staged shots fire while a
    // gesture is deliberately held open: taller row, swapped rows, name field, wide column.
    setTimeout(function () {
      const scroller = document.querySelector('.tl-scroll')
      const inner = document.querySelector('.tl-inner')
      const rows = function () {
        // Track rows only — the ruler shares the .tl-row class and would answer first.
        return Array.prototype.slice.call(
          document.querySelectorAll('.tl-inner > .tl-row:not(.tl-ruler-row)')
        )
      }
      const heights = function () {
        return rows().map(function (r) { return Math.round(r.getBoundingClientRect().height) })
      }
      const headWidth = function () {
        if (!scroller) return 0
        return Math.round(parseFloat(getComputedStyle(scroller).getPropertyValue('--head')) || 0)
      }
      const names = function () {
        return rows().map(function (r) {
          const n = r.querySelector('.tl-rename') || r.querySelector('.tl-track-name')
          return n ? n.textContent : null
        })
      }
      const send = function (el, type, x, y) {
        if (!el) return false
        el.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y
        }))
        return true
      }
      const docOf = function () {
        const t = activeTimeline()
        if (!t) return null
        return t.tracks.map(function (tr) {
          return [tr.id, tr.name, tr.displayHeight, tr.muted ? 1 : 0, tr.hidden ? 1 : 0,
            tr.syncLocked ? 1 : 0].join('|')
        })
      }
      const first = rows()[0] || null
      const strip = first ? first.querySelector('.tl-strip') : null
      const grip = first ? first.querySelector('.tl-grip') : null
      const edge = first ? first.querySelector('.tl-head-height') : null
      const zone = document.querySelector('.tl-zone')
      const zr = zone ? zone.getBoundingClientRect() : null
      const ir = inner ? inner.getBoundingClientRect() : null
      const start = {
        head: headWidth(),
        heights: heights(),
        names: names(),
        tracks: rows().length,
        stripW: strip ? Math.round(strip.getBoundingClientRect().width) : null,
        stripColor: strip ? getComputedStyle(strip).backgroundColor : null,
        grip: grip ? grip.textContent : null,
        buttons: first
          ? Array.prototype.slice.call(first.querySelectorAll('.tl-track-actions .icon')).map(function (b) {
              return (b.disabled ? '[dim] ' : '') + (b.title || b.textContent)
            })
          : [],
        // "trackY(at: firstAudioIndex) - rulerHeight" — where the audio zone begins.
        zoneTop: zr && ir ? Math.round(zr.top - ir.top) : null,
        doc: docOf()
      }
      const out = { base: start }
      const rowTop = first ? Math.round(first.getBoundingClientRect().top) : 0
      const r0 = start.heights[0] || 0
      const er = edge ? edge.getBoundingClientRect() : null
      const ex = er ? Math.round(er.left + 4) : 40

      // ---- (1) row height: +60px, held for the shot, then back to the stored height.
      send(edge, 'mousedown', ex, rowTop + r0)
      send(scroller, 'mousemove', ex, rowTop + r0 + 60)
      setTimeout(function () {
        out.tall = heights()[0]
        setTimeout(function () {
          send(scroller, 'mousemove', ex, rowTop + r0)
          setTimeout(function () {
            out.heightBack = heights()[0]
            send(scroller, 'mouseup', ex, rowTop + r0)

            // ---- (2) grip: drag row 0 onto row 1, hold the swap, put it back, release.
            const row0 = rows()[0]
            const g0 = row0 ? row0.querySelector('.tl-grip') : null
            const gr = g0 ? g0.getBoundingClientRect() : null
            const gx = gr ? Math.round(gr.left + 6) : ex
            const y0 = row0 ? Math.round(row0.getBoundingClientRect().top) : rowTop
            const row1 = rows()[1]
            const y1 = row1 ? Math.round(row1.getBoundingClientRect().top) : y0
            send(g0, 'mousedown', gx, y0 + 6)
            send(scroller, 'mousemove', gx, y1 + 6)
            setTimeout(function () {
              out.swapped = names()
              setTimeout(function () {
                const back0 = rows()[0]
                const yBack = back0 ? Math.round(back0.getBoundingClientRect().top) : y0
                send(scroller, 'mousemove', gx, yBack + 6)
                setTimeout(function () {
                  out.swappedBack = names()
                  send(scroller, 'mouseup', gx, yBack + 6)

                  // ---- (3) double-click the label → the inline field; Escape restores.
                  const label = rows()[0] ? rows()[0].querySelector('.tl-track-name') : null
                  send(label, 'dblclick', gx, y0 + 6)
                  setTimeout(function () {
                    out.renameOpen = !!document.querySelector('.tl-inner .tl-rename')
                    setTimeout(function () {
                      const field = document.querySelector('.tl-inner .tl-rename')
                      if (field) {
                        field.dispatchEvent(new KeyboardEvent('keydown', {
                          key: 'Escape', bubbles: true, cancelable: true
                        }))
                      }
                      setTimeout(function () {
                        out.renameClosed = !document.querySelector('.tl-inner .tl-rename')

                        // ---- (4) the column's width handle: +40px, hold, then back.
                        const w0 = rows()[0] ? rows()[0].querySelector('.tl-head-width') : null
                        const wr = w0 ? w0.getBoundingClientRect() : null
                        const wx = wr ? Math.round(wr.left + 3) : 40
                        const wy = wr ? Math.round(wr.top + 8) : rowTop
                        send(w0, 'mousedown', wx, wy)
                        send(scroller, 'mousemove', wx + 40, wy)
                        setTimeout(function () {
                          out.headWide = headWidth()
                          setTimeout(function () {
                            send(scroller, 'mousemove', wx, wy)
                            setTimeout(function () {
                              out.headBack = headWidth()
                              send(scroller, 'mouseup', wx, wy)
                              setTimeout(function () {
                                out.final = {
                                  head: headWidth(),
                                  heights: heights(),
                                  names: names(),
                                  doc: docOf()
                                }
                                out.unchanged =
                                  JSON.stringify(start.doc) === JSON.stringify(out.final.doc)
                                console.log('[shot] head ' + JSON.stringify(out))
                              }, 300)
                            }, 300)
                          }, 350)
                        }, 300)
                      }, 300)
                    }, 500)
                  }, 350)
                }, 300)
              }, 450)
            }, 350)
          }, 350)
        }, 450)
      }, 300)
    }, 99000)

    // #18 — TimelineTabBar round trip: reveal → create → activate → Tab/Shift+Tab cycle →
    // inline rename field → per-tab context menu → overflow menu → close a tab (closing must
    // NOT delete the timeline) → hide the strip → undo back to the baseline. The beats are a
    // flat list of [delay from the previous beat, action], so every state is read before the
    // next action runs, and each action waits for React to have rendered what follows it.
    setTimeout(function () {
      const st = window.__palmierStore
      const dOf = function () { return st.getState().snapshot.doc }
      const snap = function () {
        const d = dOf()
        const tabs = Array.prototype.slice.call(document.querySelectorAll('.tl-tab'))
        const field = document.querySelector('.tl-tab-rename')
        const menu = document.querySelector('.tl-tabbar > .ctx-menu')
        const more = document.querySelector('.tl-tabbar-more-menu')
        return {
          strip: !!document.querySelector('.tl-tabbar'),
          tabs: tabs.map(function (t) {
            return t.textContent + (t.getAttribute('aria-selected') === 'true' ? ' [active]' : '')
          }),
          toggle: (document.querySelector('.tabs-btn') || {}).title || null,
          rename: field ? field.value : null,
          menu: menu
            ? Array.prototype.slice.call(menu.querySelectorAll('.ctx-item')).map(function (c) {
                return c.textContent + (c.disabled ? ' [disabled]' : '') + (c.className.indexOf('danger') >= 0 ? ' [danger]' : '')
              })
            : null,
          more: more
            ? Array.prototype.slice.call(more.querySelectorAll('.ctx-item')).map(function (c) {
                return c.textContent + (c.disabled ? ' [disabled]' : '')
              })
            : null,
          active: st.getState().activeTimelineId,
          expanded: st.getState().timelineTabsExpanded,
          count: d.timelines.length,
          open: (d.openTimelineIds || []).length,
          names: d.timelines.map(function (t) { return t.name })
        }
      }
      const tap = function (sel) {
        const el = document.querySelector(sel)
        if (el) el.click()
        return !!el
      }
      // Hand the override back to null first: the panel walk above left it false, and the
      // round trip has to end exactly where it started to prove nothing leaked.
      st.getState().setTimelineTabsExpanded(null)
      const baseDoc = JSON.parse(JSON.stringify(dOf()))
      const base = {
        active: st.getState().activeTimelineId,
        expanded: st.getState().timelineTabsExpanded
      }
      const out = {
        base: {
          count: baseDoc.timelines.length,
          open: (baseDoc.openTimelineIds || []).length,
          expanded: base.expanded,
          names: baseDoc.timelines.map(function (t) { return t.name })
        }
      }
      const dblClickSecond = function () {
        // A real double-click clicks first: it activates, then opens the field.
        const second = document.querySelectorAll('.tl-tab')[1]
        if (!second) return
        second.click()
        second.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      }
      const openSecondContextMenu = function () {
        const tab = document.querySelectorAll('.tl-tab')[1]
        if (!tab) return
        const r = tab.getBoundingClientRect()
        tab.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, clientX: r.left + 24, clientY: r.top + 6
        }))
      }
      const escape = function () {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      }
      // Tab only counts with focus inside the pane — this build's stand-in for
      // focusedPanel == .timeline — so put it there the way a pointer press would.
      const tabKey = function (shift) {
        const pane = document.querySelector('.timeline-pane')
        if (!pane) return
        if (pane.focus) pane.focus()
        pane.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Tab', shiftKey: !!shift, bubbles: true, cancelable: true
        }))
      }
      const steps = [
        [450, function () { out.hidden = snap(); tap('.tabs-btn') }],
        [450, function () { out.shown = snap(); tap('.tl-tab-add') }],
        [650, function () {
          out.created = snap()
          out.undoLabel = (fresh().snapshot || {}).undoActionName || null
          const first = document.querySelectorAll('.tl-tab')[0]
          if (first) first.click()
        }],
        [800, function () { out.activated = snap(); tabKey(false) }],
        [500, function () { out.tabKey = snap(); tabKey(true) }],
        [500, function () { out.shiftTabKey = snap(); dblClickSecond() }],
        [500, function () {
          out.renameOpen = snap()
          const field = document.querySelector('.tl-tab-rename')
          if (field) {
            field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          }
        }],
        [450, function () { out.renameClosed = snap(); openSecondContextMenu() }],
        [450, function () { out.menu = snap() }],
        [1200, function () { escape() }],
        [450, function () { tap('.tl-tabbar-more .tl-tab-icon') }],
        [450, function () { out.moreState = snap() }],
        [500, function () { escape() }],
        [400, function () {
          const openTab = document.querySelectorAll('.tl-tab')[1]
          const close = openTab ? openTab.querySelector('.tl-tab-close') : null
          if (close) close.click()
        }],
        [600, function () {
          out.closed = snap()
          tap('.tabs-btn')
          st.getState().setTimelineTabsExpanded(null)
          void window.palmier.undo()
        }],
        [700, function () {
          out.final = snap()
          out.checks = {
            revealed: out.shown.strip === true && out.shown.expanded === true,
            created: out.created.count === 2 && out.created.tabs.length === 2,
            createdActive: out.created.active !== base.active,
            activated: out.activated.active === base.active,
            tabKey:
              out.tabKey.active === out.created.active &&
              out.tabKey.active !== out.activated.active,
            tabBack: out.shiftTabKey.active === base.active,
            renameOpen: out.renameOpen.rename === 'Timeline 2',
            renameEscaped: out.renameClosed.rename === null,
            menu: out.menu.menu !== null && out.menu.menu.length === 5,
            overflow:
              out.moreState.more !== null && out.moreState.more.length === 2 &&
              out.moreState.more[0].indexOf('disabled') >= 0 &&
              out.moreState.more[1].indexOf('disabled') < 0,
            closedNotDeleted:
              out.closed.count === 2 && out.closed.open === 1 &&
              out.closed.tabs.length === 1 && out.closed.active === base.active,
            hiddenAgain: out.final.strip === false && out.final.expanded === null
          }
          out.unchanged =
            out.final.count === out.base.count &&
            out.final.open === out.base.open &&
            out.final.expanded === out.base.expanded &&
            out.final.active === base.active &&
            !out.final.strip &&
            JSON.stringify(out.final.names) === JSON.stringify(out.base.names) &&
            Object.keys(out.checks).every(function (k) { return out.checks[k] })
          console.log('[shot] tabs ' + JSON.stringify(out))
        }]
      ]
      let stepIndex = 0
      const next = function () {
        if (stepIndex >= steps.length) return
        const step = steps[stepIndex]
        stepIndex += 1
        setTimeout(function () {
          step[1]()
          next()
        }, step[0])
      }
      next()
    }, 104000)

    // #9 — the preview surface: a real scrub across the strip (press / move / release),
    // the press that names the panel, and the backtick key filling the workspace with it.
    // The capture main takes at 126.5 s lands while maximized; Escape restores the tree
    // and the receipt is logged.
    setTimeout(function () {
      const st = function () { return window.__palmierStore.getState() }
      const out = {}
      const ae = document.activeElement
      if (ae && ae.blur) ae.blur()
      const bar = document.querySelector('.preview-scrub')
      const rect = bar ? bar.getBoundingClientRect() : null
      out.scrub = 'missing'
      if (bar && rect && rect.width > 0) {
        out.span = Number(bar.getAttribute('aria-valuemax'))
        const y = rect.top + rect.height / 2
        const fire = function (type, x, move) {
          bar.dispatchEvent(new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 7,
            button: move ? undefined : 0,
            buttons: move ? 1 : 0,
            clientX: x,
            clientY: y
          }))
        }
        const before = st().playhead
        fire('pointerdown', rect.left + rect.width * 0.75, false)
        fire('pointermove', rect.left + rect.width * 0.75, true)
        const at75 = st().playhead
        fire('pointermove', rect.left + rect.width * 0.1, true)
        fire('pointerup', rect.left + rect.width * 0.1, false)
        out.scrub = {
          before: before,
          at75: at75,
          after: st().playhead,
          idle: st().scrubbing === false,
          playing: st().playing
        }
      }
      out.focused = st().focusedPanel
      out.transport = document.querySelectorAll('.preview-transport .tr-btn').length
      const tc = document.querySelector('.timecode')
      out.timecode = tc ? tc.textContent : null
      // The press above already named the preview panel; this is the raw backtick from
      // EditorWindowController keyCode 50 arriving through the renderer's own key table.
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: String.fromCharCode(96), bubbles: true, cancelable: true
      }))
      setTimeout(function () {
        const roots = ['.media-panel', '.preview', '.inspector', '.timeline-pane', '.agent-panel']
        out.maximized = st().maximizedPanel
        out.dom = {
          max: !!document.querySelector('.preset-root.preset-max'),
          present: roots.filter(function (sel) { return !!document.querySelector(sel) }),
          ring: !!document.querySelector('.panel-focused')
        }
        const moved = typeof out.scrub === 'object' &&
          out.scrub.before !== out.scrub.at75 && out.scrub.after < out.scrub.at75
        out.check = {
          scrubbed: typeof out.scrub === 'object'
            ? (out.span > 1 ? moved && out.scrub.idle && !out.scrub.playing : out.scrub.idle)
            : false,
          focused: out.focused === 'preview',
          transport: out.transport === 5,
          timecode: typeof out.timecode === 'string' && out.timecode.indexOf(' / ') >= 0,
          maximized: out.maximized === 'preview',
          alone: out.dom.max === true &&
            out.dom.present.length === 1 && out.dom.present[0] === '.preview',
          ring: out.dom.ring === true
        }
        // The capture main schedules at 126500 lands inside this gap — the workspace
        // still holds only the preview panel — and Escape (Swift case 53's maximize
        // slot) puts the tree back before the receipt is logged.
        setTimeout(function () {
          window.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', bubbles: true, cancelable: true
          }))
          setTimeout(function () {
            out.restored = st().maximizedPanel === null &&
              !document.querySelector('.preset-root.preset-max') &&
              !!document.querySelector('.timeline-pane') &&
              st().focusedPanel === 'preview'
            out.unchanged = Object.keys(out.check).every(function (k) { return out.check[k] }) &&
              out.restored
            console.log('[shot] preview ' + JSON.stringify(out))
          }, 400)
        }, 1600)
      }, 400)
    }, 125000)

    // #7 — timeline wheel gestures: Option+scroll and a trackpad pinch (which Chromium hands
    // us as a Ctrl+wheel) both zoom to the cursor through applyZoom, plain scroll stays with
    // the lanes' own scroller, and the scale clamps at both ends. The anchor is
    // proved by measuring where the frame that was under the pointer lands afterwards — zero
    // drift means that frame is the one that stayed put. main's capture at 129.1 s lands in
    // the hold below, on a timeline the gestures themselves zoomed into.
    setTimeout(function () {
      ;(async function () {
        const st = function () { return window.__palmierStore.getState() }
        const lanes = document.querySelector('.tl-scroll')
        const out = {}
        if (!lanes) {
          console.log('[shot] wheel missing')
          return
        }
        const settle = function () {
          return new Promise(function (done) {
            requestAnimationFrame(function () { requestAnimationFrame(done) })
          })
        }
        const fire = function (deltaY, mods) {
          const ev = new WheelEvent('wheel', Object.assign({
            bubbles: true,
            cancelable: true,
            deltaY: deltaY,
            clientX: out.vx,
            clientY: out.vy
          }, mods || {}))
          // dispatchEvent answers false when a listener took the default action away.
          return lanes.dispatchEvent(ev) === false
        }
        const head = function () { return parseFloat(lanes.style.getPropertyValue('--head')) || 160 }
        const localX = function () { return out.vx - lanes.getBoundingClientRect().left }
        const frameAt = function () {
          return Math.max(0, (lanes.scrollLeft + localX() - head()) / st().zoom)
        }
        const driftOf = function (f) {
          const x = lanes.getBoundingClientRect().left + head() + f * st().zoom - lanes.scrollLeft
          return Math.round((x - out.vx) * 100) / 100
        }
        const rect = lanes.getBoundingClientRect()
        out.vx = Math.round(rect.left + rect.width * 0.5)
        out.vy = Math.round(rect.top + rect.height * 0.4)
        out.zoomBefore = st().zoom
        out.scrollBefore = lanes.scrollLeft
        // A wide scale with a mid-document scroll leaves room in both directions, so neither
        // clamp can hide behind the other.
        st().setZoom(24)
        await settle()
        lanes.scrollLeft = 800
        // A — Option+scroll, one notch in.
        const f0 = frameAt()
        out.altCancelled = fire(-100, { altKey: true })
        await settle()
        out.zoomA = st().zoom
        out.driftA = driftOf(f0)
        // B — the pinch chord (Ctrl+wheel), one notch back out.
        const f1 = frameAt()
        out.pinchCancelled = fire(100, { ctrlKey: true })
        await settle()
        out.zoomB = st().zoom
        out.driftB = driftOf(f1)
        // C — plain scroll must reach the scroller untouched.
        out.plainCancelled = fire(100, {})
        // D/E — both ends of max(minZoomScale, min(Zoom.max, zoom * factor)).
        st().setZoom(9999)
        out.ceil = st().zoom
        fire(-10000, { ctrlKey: true })
        await settle()
        out.clampHi = st().zoom === out.ceil
        st().setZoom(0.0001)
        out.floor = st().zoom
        fire(10000, { ctrlKey: true })
        await settle()
        out.clampLo = st().zoom === out.floor
        // F — the gesture again, for its own capture.
        st().setZoom(24)
        await settle()
        lanes.scrollLeft = 800
        const f2 = frameAt()
        fire(-100, { altKey: true })
        await settle()
        out.zoomC = st().zoom
        out.driftC = driftOf(f2)
        await new Promise(function (done) { setTimeout(done, 900) })
        st().setZoom(out.zoomBefore)
        lanes.scrollLeft = out.scrollBefore
        await settle()
        out.restored = st().zoom === out.zoomBefore && lanes.scrollLeft === out.scrollBefore
        out.dpr = window.devicePixelRatio
        out.check = {
          altZoom: Math.abs(out.zoomA - 24 * Math.exp(0.4)) < 0.001,
          // One notch back out is exp(-0.4): deltaY 100 / 10 * Zoom.scrollSensitivity.
          pinchZoom: Math.abs(out.zoomB - out.zoomA * Math.exp(-0.4)) < 0.001,
          zoomed: Math.abs(out.zoomC - 24 * Math.exp(0.4)) < 0.001,
          // The anchor itself is exact; what is left over is Chromium snapping the scroll
          // offset down to a whole *device* pixel (1 / dpr CSS px), which is the same
          // backing-scale quantisation AppKit's setBoundsOrigin lands on.
          anchored: Math.abs(out.driftA) < 1 && Math.abs(out.driftB) < 1 &&
            Math.abs(out.driftC) < 1,
          owned: out.altCancelled === true && out.pinchCancelled === true &&
            out.plainCancelled === false,
          clamps: out.clampHi === true && out.clampLo === true,
          restored: out.restored === true
        }
        out.unchanged = Object.keys(out.check).every(function (k) { return out.check[k] })
        console.log('[shot] wheel ' + JSON.stringify(out))
      })()
    }, 128000)

    // #14 — the keyframe UI: a visual track's ◆ opens its lanes (header cell + a body of
    // segments and diamonds), the lane strip stamps / steps / slides keyframes, an audio
    // track's ◆ stamps volume, and the Inspector's rail does the same beside its fields —
    // with the animation-aware write, so editing a live property lands as a keyframe under
    // the playhead instead of clearing the track. Everything the beat adds it takes away
    // again, so unchanged compares the document to what it started with. main's capture
    // at 155 s lands after this, on the lanes left open with the playhead on a keyframe.
    setTimeout(function () {
      ;(async function () {
        const st = function () { return window.__palmierStore.getState() }
        const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms) }) }
        const out = {}
        const doc0 = JSON.stringify(st().snapshot ? st().snapshot.doc : null)
        const tl = (st().snapshot.doc.timelines.find(function (t) { return t.id === st().activeTimelineId })
          || st().snapshot.doc.timelines[0])
        // Track rows only: the ruler and the lanes are tl-row elements too.
        const rows = function () {
          return Array.from(
            document.querySelectorAll('.tl-inner .tl-row:not(.tl-ruler-row):not(.tl-lane-row)')
          )
        }
        const buttonOf = function (row) {
          if (!row) return null
          return Array.from(row.querySelectorAll('.tl-track-actions .icon')).find(function (b) {
            return (b.textContent || '').indexOf(String.fromCharCode(0x25c6)) !== -1
          }) || null
        }
        const laneRows = function () { return Array.from(document.querySelectorAll('.tl-lane-row')) }
        const laneNamed = function (name) {
          return laneRows().find(function (r) {
            const el = r.querySelector('.tl-lane-name')
            return el && (el.textContent || '').trim() === name
          }) || null
        }
        const stripBtn = function (name, idx) {
          const lane = laneNamed(name)
          if (!lane) return null
          return lane.querySelectorAll('.tl-lane-head .kf-strip button')[idx] || null
        }
        const diamondAt = function (clipId, frame) {
          return Array.from(document.querySelectorAll('.tl-lane-body .tl-kf')).find(function (el) {
            return el.dataset.clip === clipId && Number(el.dataset.frame) === frame
          }) || null
        }
        const pointer = function (el, type, x, y) {
          if (!el) return
          el.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, pointerId: 1, button: 0,
            buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y
          }))
        }
        // Every write replaces the document wholesale, so the read helpers re-resolve it
        // each time — a captured timelines[0] would keep handing back the pre-edit clip.
        const liveTl = function () {
          const s = st()
          return (s.snapshot.doc.timelines.find(function (t) { return t.id === s.activeTimelineId })
            || s.snapshot.doc.timelines[0])
        }
        const clipsOf = function () { return liveTl().tracks.flatMap(function (t) { return t.clips }) }
        const clipOf = function (id) { return clipsOf().find(function (c) { return c.id === id }) || null }
        const relsOf = function (id, prop) {
          const c = clipOf(id)
          const track = c ? c[prop + 'Track'] : null
          return track ? track.keyframes.map(function (k) { return k.frame }) : []
        }
        const fieldNamed = function (name) {
          return Array.from(document.querySelectorAll('.inspector .field')).find(function (f) {
            const l = f.querySelector('label > span')
            return l && (l.textContent || '').trim() === name
          }) || null
        }
        const inspDiamond = function () {
          const f = fieldNamed('Opacity')
          return f ? f.querySelector('.kf-diamond') : null
        }
        // Doc reads lag the click by one IPC round trip, and a beat's first write is the
        // slowest — poll instead of guessing a fixed delay so an assertion fails because
        // the feature is wrong, not because the snapshot had not arrived yet.
        const until = async function (fn, ms) {
          const t0 = Date.now()
          const limit = ms || 1600
          while (Date.now() - t0 < limit) {
            if (fn()) return true
            await wait(80)
          }
          return fn()
        }
        const byFrame = function (a, b) { return a - b }
        const eqRels = function (id, prop, want) {
          const got = relsOf(id, prop).slice().sort(byFrame)
          const w = want.slice().sort(byFrame)
          return got.length === w.length && w.every(function (f, i) { return got[i] === f })
        }
        const addRel = function (arr, f) { return arr.indexOf(f) === -1 ? arr.concat([f]) : arr }
        const dropRel = function (arr, f) { return arr.filter(function (x) { return x !== f }) }

        // Two things the beat's assumptions need: a clip the Inspector edits like Swift's
        // clip branch (a text/caption clip renders no Compositing section, so it would
        // have no Opacity field for the rail to sit beside), and a clip laneTarget
        // resolves to at every frame the strip stamps — Swift's laneTarget is
        // first-match too, so an earlier clip covering the same frames would take the
        // write instead. Clips with an empty opacity track come first: the beat's own
        // stamps have to be removable again for unchanged to mean anything.
        const ownerOf = function (track, frame) {
          return track.clips.find(function (o) {
            return frame >= o.startFrame && frame < o.startFrame + o.durationFrames
          }) || null
        }
        const cands = []
        tl.tracks.filter(function (t) { return t.type !== 'audio' }).forEach(function (t) {
          t.clips.filter(function (c) {
            return c.durationFrames >= 12 && c.mediaType !== 'text' && c.mediaType !== 'caption'
          }).forEach(function (c) { cands.push({ track: t, clip: c }) })
        })
        cands.sort(function (a, b) {
          const ae = a.clip.opacityTrack && a.clip.opacityTrack.keyframes.length ? 1 : 0
          const be = b.clip.opacityTrack && b.clip.opacityTrack.keyframes.length ? 1 : 0
          if (ae !== be) return ae - be
          return b.clip.durationFrames - a.clip.durationFrames
        })
        let pick = null
        for (let ci = 0; ci < cands.length && !pick; ci++) {
          const cand = cands[ci]
          const ownerOk = [0, 5, 10].every(function (rel) {
            const o = ownerOf(cand.track, cand.clip.startFrame + rel)
            return !o || o.id === cand.clip.id
          })
          if (ownerOk) pick = cand
        }
        const c0 = pick ? pick.clip : null
        const vid = pick ? pick.track : null
        const aud = tl.tracks.find(function (t) { return t.type === 'audio' && t.clips.length }) || null
        const a0 = aud
          ? aud.clips.slice().sort(function (a, b) {
              const av = a.volumeTrack ? a.volumeTrack.keyframes.length : 0
              const bv = b.volumeTrack ? b.volumeTrack.keyframes.length : 0
              return av - bv
            })[0]
          : null
        if (!vid || !aud || !c0 || !a0 || c0.durationFrames < 12 || !rows().length) {
          console.log('[shot] keyframe missing')
          return
        }
        const vIdx = tl.tracks.indexOf(vid)
        const aIdx = tl.tracks.indexOf(aud)
        const dur = c0.durationFrames
        const rels = []
        ;[0, 5, 10, 20, 30, Math.floor(dur / 3), Math.floor(dur / 2), dur - 1].forEach(function (v) {
          if (v >= 0 && v < dur && rels.indexOf(v) === -1) rels.push(v)
        })
        if (rels.length < 3) { console.log('[shot] keyframe missing'); return }
        const F1 = c0.startFrame + rels[0]
        const F2 = c0.startFrame + rels[1]
        const F3 = c0.startFrame + rels[2]
        const A0 = a0.startFrame
        let shift = Math.min(10, dur - 1 - rels[0])
        while (shift > 0 && rels.indexOf(rels[0] + shift) !== -1) shift--
        // What c0's opacity track (and a0's volume track) holds before the beat touches
        // it: every assertion below is this set plus or minus the frame it just added,
        // so a project that already carries keyframes still reads truthfully.
        let exp = relsOf(c0.id, 'opacity')
        let expA = relsOf(a0.id, 'volume')
        out.k0 = exp
        out.k0v = expA
        const absFrames = function () {
          const track = liveTl().tracks[vIdx]
          return (track ? track.clips : []).flatMap(function (c) {
            return c.opacityTrack ? c.opacityTrack.keyframes.map(function (k) { return c.startFrame + k.frame }) : []
          }).sort(function (a, b) { return a - b })
        }
        const drag = function (fromFrame, delta) {
          return new Promise(function (done) {
            const el = diamondAt(c0.id, fromFrame)
            const body = el ? el.closest('.tl-lane-body') : null
            if (!el || !body) { done(false); return }
            const r = el.getBoundingClientRect()
            const x0 = r.left + r.width / 2
            const y0 = r.top + r.height / 2
            pointer(el, 'pointerdown', x0, y0)
            pointer(body, 'pointermove', x0 + delta, y0)
            setTimeout(function () {
              pointer(body, 'pointerup', x0 + delta, y0)
              setTimeout(function () { done(true) }, 350)
            }, 140)
          })
        }

        // ---- (1) the header's ◆ opens the track's lanes
        const vBtn = buttonOf(rows()[vIdx])
        out.vBtn = !!vBtn
        if (vBtn) vBtn.click()
        await wait(380)
        out.laneCount = laneRows().length
        out.labels = laneRows().map(function (r) {
          const el = r.querySelector('.tl-lane-name')
          return el ? (el.textContent || '').trim() : ''
        })
        const ORDER = ['Position', 'Scale', 'Rotation', 'Opacity', 'Blur', 'Crop']
        out.labelsOrdered = out.labels.length > 0 && out.labels.every(function (l, i) {
          const at = ORDER.indexOf(l)
          return at !== -1 && (i === 0 || at > ORDER.indexOf(out.labels[i - 1]))
        })
        // A video clip carries Crop, so its track's lanes run the full visualLaneOrder.
        out.cropLane = out.labels.indexOf('Crop') !== -1
        out.lanes24 = out.laneCount > 0 && laneRows().every(function (r) {
          return Math.round(r.getBoundingClientRect().height) === 24
        })
        out.segments = document.querySelectorAll('.tl-lane-body .tl-lane-seg').length
        out.diamonds = document.querySelectorAll('.tl-lane-body .tl-kf').length
        out.headerActive = !!vBtn && vBtn.className.indexOf('is-on') !== -1
        const amber = laneNamed('Opacity') ? laneNamed('Opacity').querySelector('.tl-lane-strip') : null
        out.amberStrip = amber ? getComputedStyle(amber).backgroundColor === 'rgb(242, 153, 51)' : false

        // ---- (2) the lane strip stamps under the playhead. The diamond itself says
        // which way the click goes: ◆ means the playhead is on a keyframe (the click
        // drops it), ◇ means it is not (the click stamps one).
        out.opacityLane = !!laneNamed('Opacity')
        st().setPlayhead(F1)
        await wait(220)
        const valueEl = laneNamed('Opacity') ? laneNamed('Opacity').querySelector('.tl-lane-value') : null
        out.valueText = valueEl ? (valueEl.textContent || '').trim() : ''
        out.valueOk = !!out.valueText && out.valueText !== String.fromCharCode(0x2014)
        const stripGlyph = function (name) {
          const b = stripBtn(name, 1)
          return b ? (b.textContent || '').trim() : ''
        }
        const ON = String.fromCharCode(0x25c6)
        const b1 = stripBtn('Opacity', 1)
        out.onKeyBefore1 = stripGlyph('Opacity') === ON
        if (b1) b1.click()
        exp = out.onKeyBefore1 ? dropRel(exp, rels[0]) : addRel(exp, rels[0])
        await until(function () { return eqRels(c0.id, 'opacity', exp) })
        out.stamp1 = !!b1 && eqRels(c0.id, 'opacity', exp)
        st().setPlayhead(F2)
        await wait(220)
        const on2 = stripGlyph('Opacity') === ON
        const b2 = stripBtn('Opacity', 1)
        if (b2) b2.click()
        exp = on2 ? dropRel(exp, rels[1]) : addRel(exp, rels[1])
        await until(function () { return eqRels(c0.id, 'opacity', exp) })
        out.stamp2 = !!b2 && eqRels(c0.id, 'opacity', exp)

        // ---- (3) stepping: prev / next walk the whole track's keyframes
        st().setPlayhead(F2)
        await wait(180)
        const before = absFrames().filter(function (f) { return f < st().playhead })
        const wantPrev = before.length ? Math.max.apply(null, before) : null
        const bPrev = stripBtn('Opacity', 0)
        if (bPrev) bPrev.click()
        await wait(320)
        out.navPrev = wantPrev !== null && st().playhead === wantPrev
        const afterNav = absFrames().filter(function (f) { return f > st().playhead })
        const wantNext = afterNav.length ? Math.min.apply(null, afterNav) : null
        const bNext = stripBtn('Opacity', 2)
        if (bNext) bNext.click()
        await wait(320)
        out.navNext = wantNext !== null && st().playhead === wantNext

        // ---- (4) a diamond click seeks to its frame and selects its clip
        st().select([])
        st().setPlayhead(F3)
        await wait(260)
        out.kStep4 = relsOf(c0.id, 'opacity')
        const hit = diamondAt(c0.id, F1)
        out.diamondFound = !!hit
        // The doc's keyframes and the diamonds drawn for them must agree — if the track
        // holds frame F1 there is a diamond there, and if it does not there is none.
        out.diamondAgrees = !!hit === (out.kStep4.indexOf(rels[0]) !== -1)
        if (hit) {
          const r = hit.getBoundingClientRect()
          pointer(hit, 'pointerdown', r.left + r.width / 2, r.top + r.height / 2)
          pointer(hit, 'pointerup', r.left + r.width / 2, r.top + r.height / 2)
        }
        await wait(340)
        out.diamondSeek = st().playhead === F1 && st().selection.length === 1 &&
          st().selection[0] === c0.id

        // ---- (5) dragging a diamond slides it one frame-set at a time, then back —
        // each release is one set_keyframes, so the round trip has to leave the track
        // exactly as it was (same frames, same values, one undo entry each way).
        if (shift > 0 && await drag(F1, shift * st().zoom)) {
          exp = dropRel(exp, rels[0]).concat([rels[0] + shift]).sort(byFrame)
          await until(function () { return eqRels(c0.id, 'opacity', exp) })
          out.moveAway = eqRels(c0.id, 'opacity', exp)
          const backOk = await drag(F1 + shift, -shift * st().zoom)
          exp = dropRel(exp, rels[0] + shift).concat([rels[0]]).sort(byFrame)
          await until(function () { return eqRels(c0.id, 'opacity', exp) })
          out.moveBack = backOk && eqRels(c0.id, 'opacity', exp)
        }
        out.moved = out.moveAway === true && out.moveBack === true

        // ---- (6) the Inspector's rail stamps and drops beside the field
        st().select([c0.id])
        st().setPlayhead(F3)
        await wait(460)
        const glyph = function () { const b = inspDiamond(); return b ? (b.textContent || '').trim() : '' }
        out.inspGlyphOff = glyph() === String.fromCharCode(0x25c7)
        const i0 = inspDiamond()
        const inspOn0 = glyph() === ON
        if (i0) i0.click()
        exp = i0 ? (inspOn0 ? dropRel(exp, rels[2]) : addRel(exp, rels[2])) : exp
        await until(function () { return eqRels(c0.id, 'opacity', exp) })
        out.inspStamp = !!i0 && eqRels(c0.id, 'opacity', exp)
        await wait(140)
        out.inspGlyphOn = glyph() === ON
        const i1 = inspDiamond()
        const inspOn1 = glyph() === ON
        if (i1) i1.click()
        exp = i1 ? (inspOn1 ? dropRel(exp, rels[2]) : addRel(exp, rels[2])) : exp
        await until(function () { return eqRels(c0.id, 'opacity', exp) })
        out.inspDrop = !!i1 && eqRels(c0.id, 'opacity', exp)

        // ---- (7) the animation-aware write: a live track takes the edit as a keyframe
        st().setPlayhead(F2)
        await wait(360)
        const field = fieldNamed('Opacity')
        const num = field ? field.querySelector('input.field-num') : null
        if (num) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(num, '0.42')
          num.dispatchEvent(new Event('input', { bubbles: true }))
          await wait(140)
          num.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
          await wait(460)
        }
        const opRows = function () {
          const c = clipOf(c0.id)
          return c && c.opacityTrack ? c.opacityTrack.keyframes : []
        }
        const rowsMatch = function () {
          return opRows().map(function (k) { return k.frame }).sort(byFrame).join(',') ===
            exp.slice().sort(byFrame).join(',')
        }
        await until(rowsMatch)
        const rows2 = opRows()
        out.animWrite = !!num && rowsMatch() &&
          !!rows2.find(function (k) { return k.frame === rels[1] && Math.abs(k.value - 0.42) < 0.001 })
        out.fieldValue = num ? Number(num.value) : null

        // ---- (8) clear the track again — back to exactly what it held on its own
        st().setPlayhead(F2)
        await wait(240)
        const g1 = stripGlyph('Opacity') === ON
        const d1 = stripBtn('Opacity', 1)
        if (d1) d1.click()
        exp = d1 ? (g1 ? dropRel(exp, rels[1]) : addRel(exp, rels[1])) : exp
        await until(function () { return eqRels(c0.id, 'opacity', exp) })
        st().setPlayhead(F1)
        await wait(240)
        const g2 = stripGlyph('Opacity') === ON
        const d2 = stripBtn('Opacity', 1)
        if (d2) d2.click()
        exp = d2 ? (g2 ? dropRel(exp, rels[0]) : addRel(exp, rels[0])) : exp
        await until(function () { return eqRels(c0.id, 'opacity', exp) })
        out.trackCleared = eqRels(c0.id, 'opacity', out.k0)

        // ---- (9) closing the lanes, then the audio track's volume ◆
        const vClose = buttonOf(rows()[vIdx])
        if (vClose) vClose.click()
        await wait(320)
        out.lanesClosed = laneRows().length === 0
        st().setPlayhead(A0)
        await wait(240)
        const a1 = buttonOf(rows()[aIdx])
        out.audioBtn = !!a1
        const aOn1 = !!a1 && a1.className.indexOf('is-on') !== -1
        if (a1) a1.click()
        expA = aOn1 ? dropRel(expA, 0) : addRel(expA, 0)
        await until(function () { return eqRels(a0.id, 'volume', expA) })
        await wait(140)
        out.audioStamp = !!a1 && eqRels(a0.id, 'volume', expA) &&
          (a1.className.indexOf('is-on') !== -1) !== aOn1
        const a2 = buttonOf(rows()[aIdx])
        const aOn2 = !!a2 && a2.className.indexOf('is-on') !== -1
        if (a2) a2.click()
        expA = aOn2 ? dropRel(expA, 0) : addRel(expA, 0)
        await until(function () { return eqRels(a0.id, 'volume', expA) })
        await wait(140)
        out.audioDrop = !!a2 && eqRels(a0.id, 'volume', expA) &&
          (a2.className.indexOf('is-on') !== -1) !== aOn2 &&
          eqRels(a0.id, 'volume', out.k0v)

        // ---- (10) reopen, and settle on a keyframe for the capture
        const vOpen = buttonOf(rows()[vIdx])
        if (vOpen) vOpen.click()
        await wait(360)
        out.lanesReopened = laneRows().length
        st().select([c0.id])
        st().setPlayhead(F1)
        await wait(500)
        out.resting = st().playhead === F1 && st().selection[0] === c0.id && laneRows().length > 0
        // Everything the beat stamped it unstamped, so the document has to come back to
        // byte-for-byte what it was — poll the last write out before comparing.
        await until(function () { return JSON.stringify(st().snapshot.doc) === doc0 })
        out.unchanged = JSON.stringify(st().snapshot.doc) === doc0
        out.final = relsOf(c0.id, 'opacity')
        out.finalv = relsOf(a0.id, 'volume')
        // ---- (11) frame the shot. The pane is only tall enough for the lanes on their
        // own, and the track row above them carries the ◆ that opened the whole block, so
        // drag the preview/timeline divider up the way a user would (the same synthetic
        // pointer the divider probe uses — Divider's listeners live on window), center
        // the block, and put the split back 2.5 s after main's capture so the saved size
        // is the one the app opened with.
        const sc = document.querySelector('.tl-scroll')
        const div = document.querySelector('.divider.h')
        const divTop0 = div ? div.getBoundingClientRect().top : null
        // Bring an element to the middle of its own scroll container without touching any
        // other scroller (scrollIntoView would walk every ancestor, the window included).
        const centerIn = function (el) {
          if (!el) return false
          let n = el.parentElement
          while (n && n.scrollHeight <= n.clientHeight + 1) n = n.parentElement
          if (!n) return false
          const r = el.getBoundingClientRect()
          const nr = n.getBoundingClientRect()
          n.scrollTop += (r.top + r.height / 2) - (nr.top + nr.height / 2)
          return true
        }
        // 90 px is the smallest grow that fits the 36 px track row plus six 24 px lanes
        // (the block is 180 px, the pane starts at 166) while leaving the preview row
        // tall enough that only the Inspector needs a nudge to show its rail.
        if (div) {
          const dx = div.getBoundingClientRect().left + 4
          const y0 = div.getBoundingClientRect().top + 1
          pointer(div, 'pointerdown', dx, y0)
          pointer(window, 'pointermove', dx, y0 - 90)
          pointer(window, 'pointerup', dx, y0 - 90)
          await wait(340)
          out.dividerMoved = Math.round(divTop0 - div.getBoundingClientRect().top)
        }
        centerIn(fieldNamed('X'))
        await wait(240)
        out.inspRailInView = (function () {
          const f = fieldNamed('X')
          const b = f ? f.querySelector('.kf-diamond') : null
          if (!b) return false
          const r = b.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight
        })()
        const lanesAll = laneRows()
        if (sc && lanesAll.length) {
          const r0 = lanesAll[0].getBoundingClientRect()
          const rN = lanesAll[lanesAll.length - 1].getBoundingClientRect()
          const sr = sc.getBoundingClientRect()
          sc.scrollTop += (r0.top + rN.bottom) / 2 - (sr.top + sr.height / 2)
          await wait(260)
          const r0b = lanesAll[0].getBoundingClientRect()
          const rNb = lanesAll[lanesAll.length - 1].getBoundingClientRect()
          const sb = sc.getBoundingClientRect()
          out.laneInView = r0b.top >= sb.top - 1 && rNb.bottom <= sb.bottom + 1
          const hr = rows()[vIdx] ? rows()[vIdx].getBoundingClientRect() : null
          out.headerInView = !!hr && hr.top >= sb.top - 1 && hr.bottom <= sb.bottom + 1
        }
        setTimeout(function () {
          const d = document.querySelector('.divider.h')
          if (!d || divTop0 === null) { console.log('[shot] divider restore skipped'); return }
          const down = divTop0 - d.getBoundingClientRect().top
          if (down < 1) { console.log('[shot] divider restore no-op'); return }
          const cx = d.getBoundingClientRect().left + 4
          const cy = d.getBoundingClientRect().top + 1
          pointer(d, 'pointerdown', cx, cy)
          pointer(window, 'pointermove', cx, cy + down)
          pointer(window, 'pointerup', cx, cy + down)
          console.log('[shot] divider restore ' + Math.round(down))
        }, Math.max(2500, 186000 - performance.now()))
        console.log('[shot] keyframe ' + JSON.stringify(out))
      })()
    }, 131000)

    return 'staged clip=' + (clip?.id ?? 'none') +
      ' tab=' + (tabs.length >= 2 ? 'index' : 'none') +
      ' markers=' + ((tl?.markers ?? []).length) +
      ' export@14s mediaMenu@22.5s tlMenu@30s proj@46.5s text@51.5s drop@56s' +
      ' tools@58s razor@63s slip@70.5s keys@75.5s layout@95s head@99s tabs@104s~113.6s' +
      ' help@115.5s~124s preview@125s~127.4s wheel@128s~129.4s keyframe@131s~141s'
  })()`
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1680,
    height: 1040,
    // The floor is derived, not guessed: with the agent column open the workspace must hold
    // agent 240 + divider 1 + media 352 + 1 + preview 400 + 1 + inspector 300 = 1295 of
    // content, plus the frame. Below this the window could not show its own panels at their
    // `Layout.*Min` values (macOS gets the same sum from AppKit's minimumThickness).
    minWidth: 1340,
    minHeight: 720,
    backgroundColor: '#0d0e11',
    title: 'Palmier Pro',
    icon: appIconPath(),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  })

  // The launch surface is Home (see `homeWin`), so the editor shows itself only when there is
  // something to show: a project is open, or staging is photographing it — PALMIER_SHOT's
  // fixed capture timeline belongs to the editor and must not land on a window that never
  // appeared. A Home card calls `showEditor()` explicitly the moment it opens a project.
  win.once('ready-to-show', () => {
    if (win && !win.isDestroyed() && (store.projectPath || process.env.PALMIER_SHOT)) win.show()
  })

  // `NSWindow.willClose` on the document window → Home comes back. The window is ordered out
  // rather than destroyed, exactly like the original's `windowControllers.forEach { orderOut }`,
  // so the hidden web contents keeps answering MCP `capture_frame` round-trips.
  win.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    if (win && !win.isDestroyed()) win.hide()
    showHome()
  })

  // Renderer console lands in the dev log — a silent webview error is otherwise
  // invisible when the UI fails to mount.
  forwardRendererConsole(win)

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // Dev aid (PALMIER_SHOT=1): dump window screenshots to tmp/ so the UI can be
  // inspected without a human driving the mouse.
  if (process.env.PALMIER_SHOT) {
    const outDir = path.join(app.getAppPath(), 'tmp')
    fs.mkdirSync(outDir, { recursive: true })
    let shots = 0
    let lastShot = 0
    let timer: NodeJS.Timeout | null = null
    // A store change also schedules a capture, and those raced the staged ones: they took
    // the `ui-NN` slot a staged capture was about to write and ate its 2.5 s throttle
    // window (a documented capture silently vanished). Staging holds them off until its
    // own last capture is in.
    let stagedUntil = 0
    const shoot = (force = false, attempt = 0, n?: number, target?: BrowserWindow): void => {
      // `win` is mutable, so narrowing wouldn't survive the callbacks — copy it, and let a
      // second window (Help, Home) be the one photographed when staging asks for it. The cap
      // is a runaway guard for store-change captures, not a tour limit: the staged run
      // currently fills ui-01…ui-40 (the folder-browse frame last) and leaves headroom for
      // the mcp-smoke tail after it.
      const w = target ?? win
      if (!w || w.isDestroyed() || shots >= 44) return
      let num = n
      if (num === undefined) {
        // freshly reloaded pages have no compositor surface yet — throttle only new
        // requests, retries bypass the throttle so they aren't swallowed by it.
        if (!force && Date.now() - lastShot < 2500) return
        lastShot = Date.now()
        num = ++shots
      }
      const file = path.join(outDir, `ui-${String(num).padStart(2, '0')}.png`)
      void w.webContents
        .capturePage()
        .then((img) => {
          if (img.isEmpty() && attempt < 5) {
            setTimeout(() => shoot(force, attempt + 1, num, target), 700)
            return
          }
          if (img.isEmpty()) {
            console.warn(
              `[shot] empty frame (min=${w.isMinimized()} vis=${w.isVisible()} ` +
              `focused=${w.isFocused()} loaded=${!w.webContents.isLoadingMainFrame()})`
            )
            return
          }
          fs.writeFileSync(file, img.toPNG())
          console.log(`[shot] ${file}`)
        })
        .catch((e) => {
          if (attempt < 5) {
            setTimeout(() => shoot(force, attempt + 1, num, target), 700)
            return
          }
          console.warn(
            `[shot] failed: ${(e as Error)?.message} ` +
            `(min=${w.isMinimized()} vis=${w.isVisible()} focused=${w.isFocused()} ` +
            `loaded=${!w.webContents.isLoadingMainFrame()})`
          )
        })
    }
    /** A staged capture: fired at a fixed offset, never dropped by the throttle. */
    const stagedShoot = (ms: number): void => {
      stagedUntil = Math.max(stagedUntil, Date.now() + ms + 4000)
      setTimeout(() => shoot(true), ms)
    }
    /** Hold store-change captures off for `ms` without scheduling one of your own. */
    const stagedHold = (ms: number): void => {
      stagedUntil = Math.max(stagedUntil, Date.now() + ms + 4000)
    }
    /**
     * The same, for the Help window (its two panes are their own web contents). It keeps
     * the `shots` sequence, so Help's captures land as the next `ui-NN` after the editor's.
     */
    const stagedShootWin = (ms: number): void => {
      stagedUntil = Math.max(stagedUntil, Date.now() + ms + 4000)
      setTimeout(() => {
        const h = helpWin
        if (!h || h.isDestroyed()) return
        shoot(true, 0, undefined, h)
      }, ms)
    }
    /**
     * …and for the Home window. It closes the tour: its beat raises Home over the editor, so
     * the capture lands on the window the app actually opens to. Extending `stagedUntil` here
     * also holds store-change captures off through the beat — including the project a card
     * opens at the very end, which would otherwise take a `ui-NN` slot of its own.
     */
    const stagedShootHome = (ms: number): void => {
      stagedUntil = Math.max(stagedUntil, Date.now() + ms + 4000)
      setTimeout(() => {
        const h = homeWin
        if (!h || h.isDestroyed()) return
        shoot(true, 0, undefined, h)
      }, ms)
    }
    /**
     * The folder-browse beat's tail, run from main (so it needs no second injected script):
     * the probe deliberately ends with a folder holding a moved asset, because that is the
     * frame worth photographing — this puts both back afterwards. The asset moves first,
     * because deleting a folder cascades: whatever is still inside it would go too.
     */
    const restoreBrowse = async (): Promise<void> => {
      try {
        const folder = (store.manifest.folders ?? []).find(
          (f) => (f.name === 'Browse Renamed' || f.name === 'Browse Probe') && !f.parentFolderId
        )
        if (!folder) {
          console.log('[shot] folderrestore nothing to undo')
          return
        }
        const inside = (store.manifest.entries ?? [])
          .filter((e) => e.folderId === folder.id)
          .map((e) => e.id)
        if (inside.length) {
          const back = await executeTool('organize_media', { moves: [{ items: inside }] }, 'manual')
          if (back.isError) {
            console.warn(`[shot] folderrestore move failed: ${back.text}`)
            return
          }
        }
        const del = await executeTool('organize_media', { deletes: [folder.name] }, 'manual')
        console.log(
          `[shot] folderrestored back=${inside.length} folder=${del.isError ? 'still there' : 'gone'}`
        )
      } catch (e) {
        console.warn(`[shot] folderrestore failed: ${(e as Error)?.message}`)
      }
    }
    const schedule = (): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        if (Date.now() < stagedUntil) return
        shoot()
      }, 1200)
    }
    win.webContents.on('did-finish-load', () => {
      stagedShoot(3000)
      stagedShoot(9000)
      // Stage the panels a screenshot can't otherwise reach (Inspector selection and
      // the marker editor both need mouse input), then capture them.
      setTimeout(() => {
        const w = win
        if (!w || w.isDestroyed()) return
        void w.webContents
          .executeJavaScript(stageUiForShot())
          .catch((e) => console.warn('[shot] stage failed:', (e as Error)?.message))
          .then((res) => {
            if (typeof res === 'string') console.log(`[shot] stage: ${res}`)
            // Markers, then each panel tab the staging script walks through. The offsets
            // keep every capture clear of the 2.5 s throttle.
            stagedShoot(600)
            stagedShoot(4000)
            stagedShoot(8000)
            stagedShoot(12000)
            // …then the Export sheet's three destinations (staged at +14 s / +17 s / +20 s).
            stagedShoot(15000)
            stagedShoot(18000)
            stagedShoot(21000)
            // …and the media tile context menu + its Move-to-Folder flyout (staged at +22.5 s).
            stagedShoot(24000)
            // …and the timeline clip menu, the reopened Paste/Paste Settings menu, and the
            // empty-lane menu over a gap (staged at +30 s / +36 s / +41.7 s).
            stagedShoot(31000)
            stagedShoot(37000)
            stagedShoot(42700)
            stagedShoot(47500)
            stagedShoot(49500)
            stagedShoot(53000)
            stagedShoot(56500)
            // …and Wave 2: the ripple chevron menu, Razor with its guide line, the cut
            // it makes, the slip drag mid-flight, and the restored timeline (staged at
            // +57.5 s / +61 s / +64 s / +69.5 s / +73 s).
            stagedShoot(59000)
            stagedShoot(63000)
            stagedShoot(66000)
            stagedShoot(70500)
            stagedShoot(74500)
            // …and Wave 4: the Media preset mid-drag, the Vertical preset with the agent
            // column open, and the workspace restored to Default (all staged by the
            // layout probe at +95 s).
            stagedShoot(95800)
            stagedShoot(96900)
            stagedShoot(98700)
            // …and Wave 5: a grown row, the swapped rows mid-grip-drag, the inline name
            // field, and the header column 40px wider (all held open by the head probe).
            stagedShoot(99500)
            stagedShoot(100500)
            stagedShoot(101600)
            stagedShoot(102700)
            // …and #18: the tab strip with two timelines on it, a tab's context menu, and
            // the strip gone again — all three staged by the tabs probe at +104 s.
            stagedShoot(105350)
            stagedShoot(109000)
            // …and the round trip back to baseline: strip hidden, one timeline again.
            stagedShoot(114000)
            // …and a structural probe of the Media tab once the walk lands back on it.
            setTimeout(() => {
              const w2 = win
              if (!w2 || w2.isDestroyed()) return
              const probe =
                '(() => {\n' +
                ' const mp = document.querySelector(".media-panel")\n' +
                ' const kids = mp ? Array.from(mp.children).map(function (c) {\n' +
                '   return (c.className || c.tagName) + ""\n' +
                ' }) : []\n' +
                ' const on = document.querySelector(".mp-tab.on")\n' +
                ' return JSON.stringify({\n' +
                '  section: on ? on.textContent : null,\n' +
                '  children: kids,\n' +
                '  assets: document.querySelectorAll(".media-item").length,\n' +
                '  footer: !!document.querySelector(".panel-foot"),\n' +
                '  strip: !!document.querySelector(".tl-tabbar"),\n' +
                '  tabs: Array.from(document.querySelectorAll(".tl-tab"))\n' +
                '    .map(function (t) {\n' +
                '      return t.textContent + (t.getAttribute("aria-selected") === "true" ? " [active]" : "")\n' +
                '    }),\n' +
                '  menu: Array.from(document.querySelectorAll(".tl-tabbar .ctx-menu .ctx-item"))\n' +
                '    .map(function (c) { return c.textContent + (c.disabled ? " [disabled]" : "") })\n' +
                ' })\n' +
                '})()'
              void w2.webContents
                .executeJavaScript(probe)
                .then((r) => {
                  if (typeof r === 'string') console.log(`[shot] dom ${r}`)
                })
                .catch((e) => console.warn(`[shot] dom failed: ${(e as Error)?.message}`))
            }, 12500)
            // …and a structural probe of the Export sheet while it is up.
            setTimeout(() => {
              const w3 = win
              if (!w3 || w3.isDestroyed()) return
              const exportProbe =
                '(() => {\n' +
                ' const sheet = document.querySelector(".export-dialog")\n' +
                ' if (!sheet) return "no sheet"\n' +
                ' const txt = function (sel) {\n' +
                '   const e = sheet.querySelector(sel); return e ? e.textContent : null\n' +
                ' }\n' +
                ' return JSON.stringify({\n' +
                '  dest: Array.from(document.querySelectorAll(".ex-dest-btn")).map(function (d) {\n' +
                '    return d.textContent + (d.classList.contains("on") ? " *" : "")\n' +
                '  }),\n' +
                '  rows: Array.from(sheet.querySelectorAll(".ex-row")).map(function (r) {\n' +
                '    return r.textContent\n' +
                '  }),\n' +
                '  summary: txt(".ex-summary"),\n' +
                '  button: txt(".ex-bar-actions .primary"),\n' +
                '  queue: txt(".ex-log-head b"),\n' +
                '  empty: !!sheet.querySelector(".ex-empty")\n' +
                ' })\n' +
                '})()'
              void w3.webContents
                .executeJavaScript(exportProbe)
                .then((r) => {
                  if (typeof r === 'string') console.log(`[shot] export ${r}`)
                })
                .catch((e) => console.warn(`[shot] export failed: ${(e as Error)?.message}`))
            }, 15500)
            // …and a structural probe of the media tile context menu while it is open.
            setTimeout(() => {
              const w4 = win
              if (!w4 || w4.isDestroyed()) return
              const mediaProbe =
                '(() => {\n' +
                ' const m = document.getElementById("media-ctx-menu")\n' +
                ' if (!m) return "no media menu"\n' +
                ' return JSON.stringify({\n' +
                '  items: Array.from(m.children).map(function (c) { return c.textContent }),\n' +
                '  sub: Array.from(m.querySelectorAll(".ctx-sub .ctx-item")).map(function (c) {\n' +
                '    return c.textContent + (c.disabled ? " [disabled]" : "")\n' +
                '  }),\n' +
                '  ai: m.querySelector(".ctx-item.disabled") ? m.querySelector(".ctx-item.disabled").textContent : null,\n' +
                '  flyout: (function () {\n' +
                '    const s = m.querySelector(".ctx-sub")\n' +
                '    return s ? s.style.display : null\n' +
                '  })()\n' +
                ' })\n' +
                '})()'
              void w4.webContents
                .executeJavaScript(mediaProbe)
                .then((r) => {
                  if (typeof r === 'string') console.log(`[shot] media ${r}`)
                })
                .catch((e) => console.warn(`[shot] media failed: ${(e as Error)?.message}`))
            }, 23500)
            // …then the Extract Audio round-trip: new asset in the panel + file on disk.
            setTimeout(() => {
              const w5 = win
              if (!w5 || w5.isDestroyed()) return
              const extractProbe =
                '(() => {\n' +
                ' const names = Array.from(document.querySelectorAll(".mi-name"))\n' +
                '   .map(function (n) { return n.getAttribute("title") || n.textContent })\n' +
                ' return window.palmier.appPaths().then(function (p) {\n' +
                '  const dir = p.storageDir + "/extracted"\n' +
                '  const cands = [dir + "/smoke (audio).m4a", dir + "/smoke (audio) 2.m4a",\n' +
                '    dir + "/smoke (audio) 3.m4a"]\n' +
                '  const check = function (i) {\n' +
                '   if (i >= cands.length) return Promise.resolve(null)\n' +
                '   return window.palmier.exists(cands[i]).then(function (ok) {\n' +
                '    return ok ? cands[i] : check(i + 1)\n' +
                '   })\n' +
                '  }\n' +
                '  return check(0).then(function (f) {\n' +
                '   return JSON.stringify({\n' +
                '    names: names,\n' +
                '    imported: names.some(function (n) { return n.indexOf("smoke (audio)") === 0 }),\n' +
                '    file: f\n' +
                '   })\n' +
                '  })\n' +
                ' })\n' +
                '})()'
              void w5.webContents
                .executeJavaScript(extractProbe)
                .then((r) => {
                  if (typeof r === 'string') console.log(`[shot] extract ${r}`)
                })
                .catch((e) => console.warn(`[shot] extract failed: ${(e as Error)?.message}`))
            }, 27000)
            // Wave 3, staged last (every other probe has finished, so its menus can't
            // collide): the media tile grid end to end — geometry and artwork, the four
            // selection modes (plain / ctrl / shift / marquee over empty space), the tile
            // menu for one selected asset vs. several, the empty-space menu, the ⋯ menu
            // with a real Create Matte round trip, and the thumbnail-size presets. The
            // panel opens with a single asset, so the probe borrows two of this machine's
            // extracted-audio files first — that is what makes ctrl/shift selection and
            // the multi-target menu real — then puts the library back exactly as found.
            setTimeout(() => {
              const w6 = win
              if (!w6 || w6.isDestroyed()) return
              const gridProbe = `(() => {
                const labelOf = function (c) {
                  var out = ''
                  for (var i = 0; i < c.childNodes.length; i++) {
                    var n = c.childNodes[i]
                    if (n.nodeType === 3) out += n.nodeValue
                  }
                  return out.trim()
                }
                const menuItems = function (id) {
                  var m = document.getElementById(id)
                  if (!m) return null
                  return Array.from(m.children).map(function (c) {
                    return labelOf(c) + (c.disabled || c.classList.contains('disabled')
                      ? ' [disabled]' : '')
                  })
                }
                const qa = function (sel, root) {
                  return Array.from((root || document).querySelectorAll(sel))
                }
                const sleep = function (ms) {
                  return new Promise(function (r) { setTimeout(r, ms) })
                }
                const fire = function (el, type, o) {
                  if (!el) return false
                  return el.dispatchEvent(new MouseEvent(type, Object.assign(
                    { bubbles: true, cancelable: true, button: 0 }, o)))
                }
                const closePopups = function () {
                  document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
                }
                const grid = document.querySelector('.media-grid')
                if (!grid) return Promise.resolve('no grid')
                const store = function () { return window.__palmierStore.getState() }
                const names = function () {
                  return qa('.mi-name', grid).map(function (n) {
                    return n.getAttribute('title')
                  })
                }
                return (async function () {
                  const out = {}
                  const base = names()
                  out.base = base
                  // Two extra assets, so the selection modes have something to select.
                  try {
                    const p = await window.palmier.appPaths()
                    const cands = [
                      p.storageDir + '/extracted/smoke (audio).m4a',
                      p.storageDir + '/extracted/smoke (audio) 2.m4a',
                      p.storageDir + '/extracted/smoke (audio) 3.m4a'
                    ]
                    const added = []
                    for (let i = 0; i < cands.length && added.length < 2; i++) {
                      if (base.length + added.length >= 3) break
                      if (!(await window.palmier.exists(cands[i]))) continue
                      const r = await store().run('import_media', {
                        source: { path: cands[i] },
                        name: 'Grid probe ' + (added.length + 1)
                      })
                      if (r) added.push(cands[i])
                      await sleep(200)
                    }
                    out.imported = added.length
                  } catch (e) { out.importErr = String((e && e.message) || e) }
                  closePopups()
                  await sleep(150)

                  const tiles = qa('.media-item', grid)
                  const at = function (i) {
                    return tiles[Math.min(Math.max(i, 0), tiles.length - 1)]
                  }
                  const selCount = function () {
                    return qa('[data-selected]', grid).length
                  }
                  out.tiles = tiles.length
                  if (!tiles.length) return JSON.stringify(out)

                  try {
                    const t0 = tiles[0]
                    const tr = t0.getBoundingClientRect()
                    const th = t0.querySelector('.mi-thumb').getBoundingClientRect()
                    const nameEl = t0.querySelector('.mi-name')
                    out.grid = {
                      gridW: grid.clientWidth,
                      tileW: Math.round(tr.width),
                      thumbH: Math.round(th.height),
                      ratio: Math.round((th.height / th.width) * 1000) / 1000,
                      art: qa('.mi-video, .mi-img', grid).length,
                      artSrc: qa('.mi-video[src], .mi-img[src]', grid).length,
                      dur: qa('.mi-dur', grid).length,
                      capsule: qa('.mi-tl', grid).length,
                      ai: qa('.mi-ai', grid).length,
                      icons: qa('.mi-icon', grid).length,
                      name: nameEl ? {
                        title: nameEl.getAttribute('title'),
                        shown: nameEl.textContent
                      } : null
                    }
                    // replacing, toggling, range …
                    fire(at(0), 'click')
                    await sleep(100)
                    out.selPlain = selCount()
                    fire(at(1), 'click', { ctrlKey: true })
                    await sleep(100)
                    out.selCtrl = selCount()
                    fire(at(2), 'click', { shiftKey: true })
                    await sleep(100)
                    out.selShift = selCount()
                    // … and the marquee, started in the grid's left padding.
                    const gr = grid.getBoundingClientRect()
                    const r0 = tiles[0].getBoundingClientRect()
                    const mx = r0.left + r0.width * 0.9
                    const my = r0.top + r0.height * 0.5
                    fire(grid, 'mousedown', { clientX: gr.left + 3, clientY: r0.top + 6 })
                    window.dispatchEvent(new MouseEvent('mousemove', {
                      bubbles: true, clientX: mx, clientY: my
                    }))
                    await sleep(100)
                    window.dispatchEvent(new MouseEvent('mouseup', {
                      bubbles: true, clientX: mx, clientY: my
                    }))
                    await sleep(100)
                    out.selMarquee = selCount()
                  } catch (e) { out.selErr = String((e && e.message) || e) }

                  try {
                    // The tile menu for one selected asset …
                    fire(at(0), 'click')
                    await sleep(100)
                    const r0 = at(0).getBoundingClientRect()
                    fire(at(0), 'contextmenu', { clientX: r0.left + 20, clientY: r0.top + 10 })
                    await sleep(160)
                    out.ctxSingle = menuItems('media-ctx-menu')
                    closePopups()
                    await sleep(100)
                    // … and for several (Rename / AI Edit are single-tile only).
                    fire(at(1), 'click', { ctrlKey: true })
                    await sleep(100)
                    out.selMulti = selCount()
                    fire(at(0), 'contextmenu', { clientX: r0.left + 20, clientY: r0.top + 10 })
                    await sleep(160)
                    out.ctxMulti = menuItems('media-ctx-menu')
                    closePopups()
                    await sleep(100)
                    // Empty space: New Folder + Import Media…
                    const gr = grid.getBoundingClientRect()
                    const rr = at(0).getBoundingClientRect()
                    fire(grid, 'contextmenu', { clientX: gr.left + 4, clientY: rr.top + 6 })
                    await sleep(160)
                    out.bgMenu = menuItems('media-bg-menu')
                    closePopups()
                    await sleep(100)
                  } catch (e) { out.menuErr = String((e && e.message) || e) }

                  try {
                    // The ⋯ menu …
                    const moreBtn = document.querySelector('[aria-label="More media actions"]')
                    if (moreBtn) moreBtn.click()
                    await sleep(160)
                    out.more = menuItems('media-more-menu')
                    // … and Create Matte: read the sheet, then really run it — the PNG is
                    // written, import_media files it, one undo puts the library back.
                    const matteBtn = qa('#media-more-menu .ctx-item')
                      .find(function (b) { return b.textContent === 'Create Matte' })
                    if (matteBtn) matteBtn.click()
                    await sleep(240)
                    const sheet = document.querySelector('.matte-sheet')
                    out.matte = sheet ? {
                      rows: qa('.matte-row', sheet).map(function (r) { return r.textContent }),
                      create: qa('.matte-create', sheet).map(function (b) { return b.textContent })
                    } : null
                    const before = names()
                    const create = sheet ? sheet.querySelector('.matte-create') : null
                    if (create) create.click()
                    await sleep(1500)
                    const after = names()
                    out.matteMade = {
                      added: after.filter(function (n) { return before.indexOf(n) < 0 }),
                      sheetGone: !document.querySelector('.matte-sheet')
                    }
                    const toast = document.querySelector('.toast')
                    out.toast = toast ? toast.textContent : null
                    out.matteUndo = await window.palmier.undo()
                    await sleep(700)
                    out.matteRestored = names().length === before.length
                  } catch (e) { out.matteErr = String((e && e.message) || e) }

                  try {
                    // Thumbnail size: Large, then back to Small.
                    const zoomBtn = document.querySelector('[aria-label="View"]')
                    const preset = async function (label) {
                      if (zoomBtn) zoomBtn.click()
                      await sleep(160)
                      const item = qa('#media-zoom-menu .ctx-item')
                        .find(function (b) { return b.textContent.indexOf(label) >= 0 })
                      if (item) item.click()
                      await sleep(240)
                      return Math.round(at(0).getBoundingClientRect().width)
                    }
                    out.tileWLarge = await preset('Large')
                    out.tileWSmall = await preset('Small')
                  } catch (e) { out.zoomErr = String((e && e.message) || e) }

                  // Put the library back exactly as it was found.
                  try {
                    closePopups()
                    fire(at(0), 'click')
                    await sleep(120)
                    out.selFinal = selCount()
                    let undone = 0
                    for (let i = 0; i < 6 && names().length > base.length; i++) {
                      await window.palmier.undo()
                      undone++
                      await sleep(500)
                    }
                    out.undone = undone
                    out.restored = names().length === base.length
                    out.finalNames = names()
                  } catch (e) { out.restoreErr = String((e && e.message) || e) }

                  return JSON.stringify(out)
                })()
              })()`
              void w6.webContents
                .executeJavaScript(gridProbe)
                .then((r) => {
                  if (typeof r === 'string') console.log(`[shot] grid ${r}`)
                })
                .catch((e) => console.warn(`[shot] grid failed: ${(e as Error)?.message}`))
            }, 90000)
            // …and #11: the Help window — Shortcuts, then MCP with its Manual setup
            // disclosure opened, a structural probe of both (including a menu chord making
            // the round trip through main), and the window closed again. Both panes get
            // their own capture; the editor's last shot follows once Help is gone.
            setTimeout(() => showHelp('shortcuts'), 115500)
            stagedShootWin(117500)
            setTimeout(() => {
              const h = helpWin
              if (!h || h.isDestroyed()) return
              h.webContents.send('help:show', 'mcp')
            }, 118500)
            stagedShootWin(120000)
            setTimeout(() => {
              const h = helpWin
              if (!h || h.isDestroyed()) return
              const helpProbe = `(() => {
                const txt = (sel) => { const e = document.querySelector(sel); return e ? e.textContent : null }
                const out = {}
                const tab = (name) => Array.from(document.querySelectorAll('.help-tab')).find(
                  (t) => (t.textContent || '').indexOf(name) >= 0
                )
                out.tabs = Array.from(document.querySelectorAll('.help-tab')).map((t) => t.textContent)
                out.active = txt('.help-tab.active')
                // The window was switched to MCP for its capture, so ask for Shortcuts the
                // way the sidebar would, read that pane, then come back for the MCP half.
                const sc = tab('Shortcuts')
                if (sc) sc.click()
                return new Promise((resolve) => {
                  setTimeout(() => {
                    out.activeShortcuts = txt('.help-tab.active')
                    out.title = txt('.help-title')
                    out.groups = Array.from(document.querySelectorAll('.help-shortcut-title')).map((g) => g.textContent)
                    out.rows = document.querySelectorAll('.help-row').length
                    out.off = document.querySelectorAll('.help-row.off').length
                    out.legend = txt('.help-legend')
                    out.first = Array.from(document.querySelectorAll('.help-row')).slice(0, 2).map((r) => r.textContent)
                    const mcp = tab('MCP')
                    if (mcp) mcp.click()
                    setTimeout(() => {
                    out.afterSwitch = txt('.help-tab.active')
                    out.titleAfter = txt('.help-title')
                    out.mcpGroups = Array.from(document.querySelectorAll('.help-group-title')).map(
                      (g) => g.textContent
                    )
                    out.endpoint = txt('.help-endpoint')
                    out.agents = Array.from(document.querySelectorAll('.help-agent-name')).map((a) => a.textContent)
                    const btn = document.querySelector('.help-agent .help-link')
                    out.agentBtn = btn ? btn.textContent + (btn.disabled ? ' [disabled]' : '') : null
                    out.copyBtns = document.querySelectorAll('.help-copy').length
                    out.manualBefore = !!document.querySelector('.help-manual')
                    const disc = document.querySelector('.help-disclosure')
                    if (disc) disc.click()
                    setTimeout(async () => {
                      out.manualOpen = !!document.querySelector('.help-manual')
                      out.codes = Array.from(document.querySelectorAll('.help-code')).map(
                        (c) => (c.textContent || '').replace(/\\s+/g, ' ').slice(0, 44)
                      )
                      // The Help window has no store: its keys go to main and come back out
                      // as the menu action the printed hint names (and null when nothing
                      // claims the chord).
                      out.chord = await window.palmier.helpKey('ctrl+s')
                      out.chordUnknown = await window.palmier.helpKey('ctrl+shift+f9')
                      resolve(JSON.stringify(out))
                    }, 320)
                    }, 320)
                  }, 320)
                })
              })()`
              void h.webContents
                .executeJavaScript(helpProbe)
                .then((r) => {
                  if (typeof r === 'string') console.log(`[shot] help ${r}`)
                })
                .catch((e) => console.warn(`[shot] help failed: ${(e as Error)?.message}`))
            }, 121500)
            setTimeout(() => {
              const h = helpWin
              if (h && !h.isDestroyed()) h.close()
            }, 122600)
            stagedShoot(124000)
            // #9's own capture: the page beat maximizes the preview at 125 s and Escape
            // puts the tree back at 127.8 s, so this frame lands while one panel fills
            // the workspace (scrub strip and transport still in it).
            stagedShoot(126500)
            // #7's capture: the wheel beat starts at 128 s and holds the zoom the gestures
            // themselves reached (24 → ≈35.8 px/frame) until 129.3 s, so this frame lands
            // mid-hold — ruler and lanes at the anchored scale.
            stagedShoot(129100)
            // #14's capture: the keyframe beat starts at 143 s (12 s staging offset +
            // its own 131 s) and settles at ~151.4 s with the video track's lanes open,
            // the playhead on a keyframe and the clip selected — lane cells, diamonds
            // and the Inspector rail all in one frame. The extra slack is the beat's
            // own polling: every doc assertion waits for the write to land instead of
            // guessing a fixed delay, so the tail can run long on a busy machine.
            stagedShoot(170000)
            // …and #12: Home — the window this app opens to (the original launches into
            // `HomeWindowController` and restores no document). It raises over the editor at
            // 190 s, is structurally probed as `[shot] home` at 191.5 s — the sidebar rows
            // with the honest reason behind each one that is off, the grid, the search that
            // filters and clears, select mode, a card's context menu and the delete
            // confirmation, which is cancelled and an open project's refusal, which is
            // acknowledged: nothing is deleted — photographed at 193 s, and then at 194.5 s
            // the probe's neighbour clicks a card, so the editor comes back with that
            // project: the round trip Home exists for. `stagedShootHome` also holds the
            // store-change captures off until the card's project has loaded, so neither
            // step can take a `ui-NN` slot from the other.
            const homeProbe = `(() => {
  const out = { cards: 0 }
  const qa = (s) => [...document.querySelectorAll(s)]
  const txt = (el) => ((el && el.textContent) || '').trim()
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (fn, ms) => {
    const t0 = Date.now()
    const limit = ms || 8000
    for (;;) {
      let v = null
      try { v = fn() } catch (e) { v = null }
      if (v) return v
      if (Date.now() - t0 > limit) return null
      await sleep(80)
    }
  }
  const fire = (el, type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
  const setValue = (el, v) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const modalText = () => ({
    title: txt(document.querySelector('.home-modal-title')),
    message: txt(document.querySelector('.home-modal-msg')),
    actions: qa('.home-modal-actions .home-capsule').map((b) => txt(b) + ':' + b.getAttribute('data-action'))
  })
  const dismiss = async () => {
    const b = document.querySelector('.home-modal-actions .home-capsule')
    if (b) fire(b, 'click')
    await sleep(100)
    return !document.querySelector('.home-modal')
  }
  return (async () => {
    await until(() => (qa('[data-card]').length > 0 ? true : null))
    out.cards = qa('[data-card]').length
    out.openCards = qa('[data-card][data-open="1"]').length
    out.missingCards = qa('[data-card][data-accessible="0"]').length
    out.title = txt(document.querySelector('.home-title'))
    out.section = txt(document.querySelector('.home-section-title'))
    out.rows = qa('[data-label]').map((r) => ({
      label: r.getAttribute('data-label'),
      off: r.getAttribute('aria-disabled') === 'true',
      why: r.getAttribute('title')
    }))
    const first = document.querySelector('[data-card]')
    out.firstCard = first
      ? { name: first.getAttribute('data-name'), date: txt(first.querySelector('.home-card-date')) }
      : null
    out.newCard = qa('.home-newcard').length
    out.empty = txt(document.querySelector('.home-empty'))

    // search: expand, filter to nothing (the original's 'No projects found'), clear, Escape
    const sbtn = document.querySelector('.home-search-btn')
    if (sbtn) {
      fire(sbtn, 'click')
      const input = await until(() => document.querySelector('.home-search-input'))
      if (input) {
        setValue(input, 'zzz-no-such-project')
        await sleep(150)
        out.searchFiltered = qa('[data-card]').length
        out.searchEmpty = txt(document.querySelector('.home-empty'))
        const clear = document.querySelector('.home-search-clear')
        if (clear) fire(clear, 'click')
        await sleep(150)
        out.searchRestored = qa('[data-card]').length
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        await sleep(100)
        out.searchCollapsed = !!document.querySelector('.home-search-btn')
      }
    }

    // select mode: enter, pick one card, read the Delete label, leave with Done
    const sel = document.querySelector('[data-action="select"]')
    if (sel) {
      fire(sel, 'click')
      await sleep(120)
      out.selectChecks = qa('.home-check').length
      const card = document.querySelector('[data-card]')
      if (card) { fire(card, 'click'); await sleep(120) }
      out.selectOn = qa('.home-check.on').length
      out.deleteLabel = txt(document.querySelector('[data-action="delete"]'))
      const done = document.querySelector('[data-action="done"]')
      if (done) fire(done, 'click')
      await sleep(120)
      out.afterDone = qa('.home-check').length + '/' + qa('[data-action="select"]').length
    }

    // a card's context menu (a project that is not the open one, so Delete is reachable)
    const target = document.querySelector('[data-card][data-accessible="1"][data-open="0"]') ||
      document.querySelector('[data-card][data-accessible="1"]')
    if (target) {
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 220 }))
      await sleep(120)
      out.menu = qa('.home-menu .ctx-item').map(txt)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await sleep(100)
      out.menuClosed = !document.querySelector('.home-menu')
    }

    // deleting the open project is refused before any prompt (the original's
    // 'Close X before deleting.')
    const openTrash = document.querySelector('[data-card][data-open="1"] .home-card-trash')
    if (openTrash) {
      fire(openTrash, 'click')
      const m = await until(() => document.querySelector('.home-modal'))
      out.openRefusal = m ? modalText() : null
      out.refusalDismissed = await dismiss()
    }

    // …and the real confirmation on a project that is not open: read it, cancel it, and
    // prove the grid is untouched afterwards.
    const trash = document.querySelector('[data-card][data-accessible="1"][data-open="0"] .home-card-trash')
    if (trash) {
      fire(trash, 'click')
      const m = await until(() => document.querySelector('.home-modal'))
      out.confirm = m ? modalText() : null
      out.confirmCancelled = await dismiss()
      out.cardsAfterCancel = qa('[data-card]').length
    }
    return out
  })()
})()`
            /**
             * `MediaTab`'s folder browse — the flat grid this build started with, walking the
             * original's drill-in: create at Library, stand in it (crumbs + count), move an
             * asset and watch the count follow, rename the folder by path, step up, open it
             * again by double-click, and read `FolderTileView`'s three-item menu. It ends
             * *standing at Library with the folder still holding the asset*, so the capture
             * lands on a real folder tile; main takes the two moves back afterwards.
             */
            const folderProbe = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (fn, ms = 5000) => {
    const end = Date.now() + ms
    for (;;) {
      const v = fn()
      if (v) return v
      if (Date.now() > end) return null
      await sleep(70)
    }
  }
  const qa = (s) => [...document.querySelectorAll(s)]
  const fire = (el, type, init) =>
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...(init || {}) }))
  const store = window.__palmierStore
  if (!store) return { error: 'no store exposed' }
  // The context row only exists while the panel is mounted — say so plainly rather than
  // reporting empty crumbs that read like a feature that never rendered.
  if (!document.querySelector('.media-grid')) return { error: 'media panel not mounted' }
  const run = (name, args) => store.getState().run(name, args)
  const snap = () => store.getState().snapshot
  const rootFolder = (name) =>
    (snap()?.manifest.folders ?? []).find((f) => f.name === name && !f.parentFolderId) || null
  const crumbs = () => qa('.mc-chip').map((c) => c.textContent)
  const count = () => (document.querySelector('.mc-count') || {}).textContent || ''
  const out = {}

  // Idempotent: a staged run that died mid-beat leaves its folder — and maybe its asset —
  // behind, and deleting a folder cascades, so anything inside goes back to Library first.
  const stale = rootFolder('Browse Probe') || rootFolder('Browse Renamed')
  if (stale) {
    const inside = (snap()?.manifest.entries ?? [])
      .filter((e) => e.folderId === stale.id)
      .map((e) => e.id)
    if (inside.length) await run('organize_media', { moves: [{ items: inside }] })
    await run('organize_media', { deletes: [stale.name] })
    await until(() => !rootFolder(stale.name))
  }
  store.getState().setCurrentFolder(null)
  await sleep(60)
  out.crumbsLibrary = crumbs()

  // 1. Create at Library — the path New Folder would ask for.
  const made = await run('organize_media', { createFolders: ['Browse Probe'] })
  const folder = await until(() => rootFolder('Browse Probe'))
  out.create = !!made && !!folder
  if (!folder) return out

  // 2. Stand in it: the context row follows the store, and an empty folder draws nothing
  //    (the empty state belongs to the library).
  store.getState().setCurrentFolder(folder.id)
  await sleep(90)
  out.crumbsIn = crumbs()
  out.countIn = count()
  out.emptyInFolder = qa('.panel-empty').length
  out.tilesInFolder = qa('[data-asset], [data-folder]').length

  // 3. Move the first asset in and watch the count and the grid follow it.
  const asset = (snap()?.manifest.entries ?? [])[0]
  out.asset = asset ? asset.name : null
  if (asset) {
    await run('organize_media', { moves: [{ items: [asset.id], into: 'Browse Probe' }] })
    out.moved = !!(await until(() => {
      const e = (snap()?.manifest.entries ?? []).find((x) => x.id === asset.id)
      return !!(e && e.folderId === folder.id)
    }))
    await sleep(90)
    out.countAfterMove = count()
    out.tilesAfterMove = qa('[data-asset]').length
  }

  // 4. Rename — folders are addressed by path, the chip re-reads the document.
  await run('organize_media', { renames: [{ item: 'Browse Probe', name: 'Browse Renamed' }] })
  out.renamed = !!(await until(() => crumbs().indexOf('Browse Renamed') >= 0))
  out.crumbsRenamed = crumbs()

  // 5. Step up — Ctrl+Up's store action. Back at Library: one folder tile, badge = contents.
  store.getState().mediaNavigateUp()
  await sleep(90)
  out.crumbsUp = crumbs()
  out.folderTile = (() => {
    const t = document.querySelector('[data-folder]')
    if (!t) return null
    const b = t.querySelector('.mi-badge')
    return { title: t.getAttribute('title'), badge: b ? b.textContent : null }
  })()

  // 6. Double-click the tile — its own handler drills in; then up again for the capture.
  const tile = document.querySelector('[data-folder]')
  if (tile) {
    fire(tile, 'dblclick')
    out.dblclick = !!(await until(() => crumbs().length === 2))
    store.getState().mediaNavigateUp()
    await sleep(80)
  }

  // 7. FolderTileView's menu — Open / Rename / Delete, and it closes on an outside press.
  const tile2 = document.querySelector('[data-folder]')
  if (tile2) {
    fire(tile2, 'contextmenu', { button: 2 })
    const menu = await until(() => document.getElementById('media-folder-menu'))
    out.folderMenu = menu
      ? [...menu.querySelectorAll('.ctx-item')].map((b) => b.textContent.trim())
      : null
    if (menu) {
      fire(document.body, 'mousedown')
      await sleep(70)
      out.menuClosed = !document.getElementById('media-folder-menu')
    }
  }
  out.crumbsFinal = crumbs()
  out.countFinal = count()
  out.tilesFinal = qa('[data-folder]').length
  return out
})()`
            // Nothing in this beat may be photographed by a store change: hold captures
            // off through the card click that opens a project (which reloads the document).
            stagedHold(230000)
            setTimeout(() => showHome(), 190000)
            // The probe's own polling decides how long it takes, so everything after it is
            // *chained* rather than timed: the capture then lands on Home at rest instead of
            // racing the search field, Select mode or the delete prompt, and the card is
            // clicked with the grid back where the probe found it.
            setTimeout(() => {
              const started = Date.now()
              const run = (): void => {
                const h = homeWin
                if (!h || h.isDestroyed()) return
                if (h.webContents.isLoadingMainFrame()) {
                  if (Date.now() - started < 15000) setTimeout(run, 250)
                  else console.warn('[shot] home never finished loading')
                  return
                }
                void h.webContents
                  .executeJavaScript(homeProbe)
                  .catch((e) => {
                    console.warn(`[shot] home failed: ${(e as Error)?.message}`)
                    return null
                  })
                  .then((r) => {
                    if (r !== null) console.log(`[shot] home ${JSON.stringify(r)}`)
                    stagedShootHome(400)
                    setTimeout(() => {
                      const w = homeWin
                      if (!w || w.isDestroyed()) return
                      void w.webContents
                        .executeJavaScript(
                          `(() => {
                            const cards = [...document.querySelectorAll('[data-card][data-accessible="1"]')]
                            const card = cards.find((c) => c.getAttribute('data-open') === '0') || cards[0]
                            if (!card) return 'no accessible card'
                            card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
                            return 'clicked ' + card.getAttribute('data-name')
                          })()`
                        )
                        .then((v) => { if (typeof v === 'string') console.log(`[shot] homeopen ${v}`) })
                        .catch((e) => console.warn(`[shot] homeopen failed: ${(e as Error)?.message}`))
                    }, 1500)
                    setTimeout(() => {
                      console.log(
                        `[shot] homeroundtrip editor=${win && !win.isDestroyed() ? win.isVisible() : 'gone'} ` +
                        `home=${homeWin && !homeWin.isDestroyed() ? homeWin.isVisible() : 'gone'} ` +
                        `project=${store.projectName}`
                      )
                    }, 4000)
                  })
              }
              run()
            }, 191500)
            // Last beat: the media panel's folder browse. By now the home card click has put
            // the editor back in front with a project open, so there is a library to walk —
            // and the probe's completion, not the clock, decides when the capture is taken.
            setTimeout(() => {
              const started = Date.now()
              const runFolder = (): void => {
                const w = win
                if (!w || w.isDestroyed()) return
                if (w.webContents.isLoadingMainFrame()) {
                  if (Date.now() - started < 15000) setTimeout(runFolder, 250)
                  else console.warn('[shot] folder never finished loading')
                  return
                }
                void w.webContents
                  .executeJavaScript(folderProbe)
                  .catch((e) => {
                    console.warn(`[shot] folder failed: ${(e as Error)?.message}`)
                    return null
                  })
                  .then((r) => {
                    if (r !== null) console.log(`[shot] folder ${JSON.stringify(r)}`)
                    stagedShoot(600)
                    setTimeout(() => void restoreBrowse(), 2500)
                  })
              }
              runFolder()
            }, 205000)
          })
      }, 12000)
    })
    store.on('change', schedule)
  }

  win.on('closed', () => { win = null })
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

interface DialogOptions {
  filters?: { name: string; extensions: string[] }[]
  multiSelections?: boolean
  defaultPath?: string
  properties?: string[]
}

/** `MediaManifestEntry.source` → absolute path (null for a project-relative source
 *  while no project package is on disk). */
function mediaFilePath(source: MediaSource, projectPath: string | null): string | null {
  if ('external' in source) return source.external.absolutePath
  if (!projectPath) return null
  return path.join(projectPath, source.project.relativePath)
}

// ---------------------------------------------------------------------------
// Application menu — the port of `MainMenu.swift`.
//
// The menu bar lives in the main process (Electron owns the OS menu), but every item it
// fires is forwarded to the renderer, where `runAction` executes the same command the
// toolbar button and the key use — one code path per command, so the menu can never
// disagree with the button that does the same job.
//
// No item carries an `accelerator`. Electron fires those *before* the renderer sees the
// key, which would steal Ctrl+Z/X/C/V/A/S from the text fields the original explicitly
// lets keep them (`EditorWindowController.isTextInputFocused` returns early for them)
// *and* double-fire against this build's own handlers. The hints are written into the
// labels instead, and the renderer binds every key behind its own focus guard.
// ---------------------------------------------------------------------------

let menuItems = new Map<string, MenuItem>()
/** The built menu, kept so the Help window can be given the same instance (see below). */
let builtMenu: Menu | null = null
/** The language the current bar was built in — see the `i18n:lang` rebuild below. */
let menuBuiltLang: LanguageId | null = null
/** Last enablement line pushed by the renderer — logged once per change under PALMIER_SHOT. */
let lastMenuState = ''
let lastLoggedPreset: string | undefined

/**
 * Menu items whose action is only sensible *in* the editor: while Home is up the editor is
 * hidden, and these open a dialog parented to it or write into it. Raising it first means a
 * menu click never acts on a window nobody can see — Home steps back the way `presentHome`
 * would have ordered the document's windows forward.
 */
const RAISES_EDITOR = new Set<MenuActionId>(['newProject', 'openProject', 'importMedia', 'settings'])

function forwardMenuAction(id: MenuActionId): void {
  const w = win
  if (!w || w.isDestroyed()) return
  // `NSWindow.toggleFullScreen(_:)` is a window operation, so main runs it directly —
  // the renderer's Ctrl+F reaches the same toggle through `app:fullScreen`.
  if (id === 'fullScreen') {
    w.setFullScreen(!w.isFullScreen())
    return
  }
  if (RAISES_EDITOR.has(id) && !w.isVisible()) showEditor()
  w.webContents.send('menu:action', id)
}

/** `AppMenu.about` — About lives in main: version and licence, no IPC round trip. */
async function showAbout(): Promise<void> {
  const icon = appIconPath()
  await dialog.showMessageBox({
    type: 'none',
    title: 'About Palmier Pro',
    message: 'Palmier Pro for Windows',
    detail:
      `Version ${app.getVersion()}\n\n` +
      'An independent Windows video editor with MCP control, built on Electron and React.\n\n' +
      '© 2026 the Palmier Windows authors. Application code is MIT-licensed. ' +
      'Bundled FFmpeg and ffprobe remain under their own licences (GPL-3.0-or-later).',
    buttons: ['OK'],
    noLink: true,
    icon: icon ? nativeImage.createFromPath(icon) : undefined
  })
}

/** Renderer console → dev log. Both windows route through this so an error is never silent. */
function forwardRendererConsole(w: BrowserWindow): void {
  const forwardConsole = (...args: unknown[]): void => {
    const ev = (args[0] ?? {}) as { message?: string; level?: number; sourceId?: string; line?: number }
    const message = typeof ev.message === 'string' ? ev.message : (args[2] as string)
    const level = typeof ev.level === 'number' ? ev.level : (args[1] as number)
    const line = typeof ev.line === 'number' ? ev.line : (args[3] as number)
    const sourceId = typeof ev.sourceId === 'string' ? ev.sourceId : (args[4] as string)
    console.log(`[renderer] ${message}${sourceId ? ` (${sourceId}:${line})` : ''}${level ? ` [${level}]` : ''}`)
  }
  // Electron changed the listener signature across majors; both shapes are handled.
  ;(w.webContents as unknown as { on: (name: string, fn: (...a: unknown[]) => void) => void })
    .on('console-message', forwardConsole)
  w.webContents.on('render-process-gone', (_e, details) => {
    console.error(`[renderer] gone: ${details.reason} (exit ${details.exitCode})`)
  })
}

/**
 * The Help window (`HelpWindowController.singleton` + `show(tab:)` in Swift) — one extra
 * BrowserWindow on the same bundle, `?win=help` picking the pane. Showing it raises the
 * window and hands it a pane; the pane swap arrives over IPC the way the controller
 * replaces its `rootView`, so `MCP Instructions` lands on MCP even while Shortcuts shows.
 * Closing drops the reference and the next ask builds a fresh window (the controller's
 * `isReleasedWhenClosed` default).
 */
function helpLoad(w: BrowserWindow, tab: HelpTab): void {
  windowLoad(w, { win: 'help', tab, mcpPort: String(mcpServer.port) })
}

/** Every secondary window loads the same bundle; `?win=` picks which root it renders. */
function windowLoad(w: BrowserWindow, query: Record<string, string>): void {
  const base = process.env.ELECTRON_RENDERER_URL
  if (base) {
    const url = new URL(base)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    void w.loadURL(url.toString())
  } else {
    void w.loadFile(path.join(__dirname, '../renderer/index.html'), { query })
  }
}

function showHelp(tab: HelpTab = 'shortcuts'): void {
  if (helpWin && !helpWin.isDestroyed()) {
    helpWin.webContents.send('help:show', tab)
    helpWin.show()
    helpWin.focus()
    return
  }
  // `HelpWindowController`'s contentRect (900×560) and minSize (820×520), centred, single
  // instance. The original's translucent titlebar and hidden title are macOS-only; this is
  // the same window on Windows chrome.
  const w = new BrowserWindow({
    width: 900,
    height: 560,
    minWidth: 820,
    minHeight: 520,
    center: true,
    show: false,
    backgroundColor: '#0d0e11',
    title: 'Help',
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  })
  helpWin = w
  w.on('closed', () => {
    if (helpWin === w) helpWin = null
  })
  w.once('ready-to-show', () => {
    if (!w.isDestroyed()) {
      w.show()
      w.focus()
    }
  })
  // On Windows the application menu is per-window: the second window does not inherit it,
  // so the Help window gets the same built menu (its Help items then re-open this window).
  if (builtMenu) w.setMenu(builtMenu)
  forwardRendererConsole(w)
  helpLoad(w, tab)
}

// ---------------------------------------------------------------------------
// Home window — `HomeWindowController` + `AppState.showHome`, the browser this app
// opens to instead of the last project.
// ---------------------------------------------------------------------------

/**
 * `HomeWindowController.shared.showWindow(nil)` — one Home window, `AppTheme.Window.homeDefault`
 * 1200×800 over a 760×480 floor, centred, `isReleasedWhenClosed`-style: it is rebuilt after it
 * closes. Like Help it is a second renderer on the same bundle with no store of its own, so it
 * can neither start the MCP listeners twice nor touch the document directly — every action it
 * fires comes back over `home:*` IPC and lands in main's `EditorStore`.
 */
function ensureHomeWindow(): BrowserWindow {
  if (homeWin && !homeWin.isDestroyed()) return homeWin
  const w = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 760,
    minHeight: 480,
    center: true,
    show: false,
    backgroundColor: '#0d0e11',
    title: 'Palmier Pro',
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  })
  homeWin = w
  w.on('closed', () => {
    if (homeWin === w) homeWin = null
    // Windows quits when its last window is gone. The editor usually survives *behind* Home
    // (hidden, still holding the document), so `window-all-closed` alone would never notice.
    if (quitting) return
    if (!BrowserWindow.getAllWindows().some((x) => !x.isDestroyed() && x.isVisible())) app.quit()
  })
  w.once('ready-to-show', () => {
    if (!w.isDestroyed()) {
      w.show()
      w.focus()
    }
  })
  if (builtMenu) w.setMenu(builtMenu)
  forwardRendererConsole(w)
  windowLoad(w, { win: 'home' })
  return w
}

/**
 * `AppState.showHome()` — the outgoing project is written and registered first (the original
 * autosaves inside `presentHome`), then its window is ordered out and Home comes forward. The
 * document itself stays loaded: the original keeps it in `openProjects` with `activeProject`
 * cleared, so Home is another window in the same session, not a different one.
 */
function showHome(): void {
  if (store.projectPath) {
    flushSave()
    try {
      registerCurrentProject()
    } catch (e) {
      console.warn('[home] register failed:', (e as Error)?.message)
    }
  }
  const existed = !!homeWin && !homeWin.isDestroyed()
  const h = ensureHomeWindow()
  if (win && !win.isDestroyed()) win.hide()
  if (!existed) return // a window that has never painted raises itself on `ready-to-show`
  h.show()
  h.focus()
  if (!h.webContents.isLoadingMainFrame()) h.webContents.send('home:show')
}

/**
 * Home▸ open a project: the package binds and the editor window comes forward while Home
 * steps back — this port's stand-in for the original presenting the document's
 * `windowControllers` and ordering Home's out.
 */
function showEditor(): void {
  if (homeWin && !homeWin.isDestroyed()) homeWin.hide()
  if (!win || win.isDestroyed()) createWindow()
  if (win) {
    win.show()
    win.focus()
  }
}

/** Printed menu hints (`Save  Ctrl+S`) → the item they name, for the Help window's keys. */
const accelChords = new Map<string, MenuActionId>()

function buildAppMenu(): void {
  const act = (id: MenuActionId, label: string): MenuItemConstructorOptions => ({
    id,
    label,
    click: () => forwardMenuAction(id)
  })
  // `MainMenuBuilder` prints its hint in the label (`Save  Ctrl+S`); only the text part
  // is an `L10n.string` key — the hint stays verbatim, and `chordFromLabel` reads it
  // back out after the two spaces, so chords keep working in every language.
  const mh = (key: string, hint: string): string => `${mt(key)}  ${hint}`

  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Palmier Pro',
      submenu: [
        { id: 'about', label: mt('About Palmier Pro'), click: () => void showAbout() },
        { type: 'separator' },
        act('settings', mh('Settings…', 'Ctrl+,')),
        { type: 'separator' },
        act('quit', mh('Quit Palmier Pro', 'Ctrl+Q'))
      ]
    },
    {
      label: mt('File'),
      submenu: [
        act('newProject', mh('New', 'Ctrl+N')),
        act('newFolder', mh('New Folder', 'Ctrl+Shift+N')),
        act('openProject', mh('Open…', 'Ctrl+O')),
        { type: 'separator' },
        act('save', mh('Save', 'Ctrl+S')),
        act('saveAs', mh('Save As…', 'Ctrl+Shift+S')),
        { type: 'separator' },
        act('importMedia', mh('Import Media…', 'Ctrl+I')),
        { type: 'separator' },
        act('export', mh('Export…', 'Ctrl+E'))
      ]
    },
    {
      label: mt('Edit'),
      submenu: [
        act('undo', mh('Undo', 'Ctrl+Z')),
        act('redo', mh('Redo', 'Ctrl+Shift+Z')),
        { type: 'separator' },
        act('cut', mh('Cut', 'Ctrl+X')),
        act('copy', mh('Copy', 'Ctrl+C')),
        act('paste', mh('Paste', 'Ctrl+V')),
        act('selectAll', mh('Select All', 'Ctrl+A')),
        { type: 'separator' },
        act('selectForwardTrack', mh('Select Forward on Track', 'A')),
        act('selectForwardAll', mh('Select Forward on All Tracks', 'Shift+A')),
        { type: 'separator' },
        act('splitAtPlayhead', mh('Split at Playhead', 'Ctrl+K')),
        act('trimStart', mh('Trim Start to Playhead', 'Q')),
        act('trimEnd', mh('Trim End to Playhead', 'W')),
        { type: 'separator' },
        act('delete', mh('Delete', 'Backspace')),
        act('rippleDelete', mh('Ripple Delete', 'Shift+Backspace')),
        {
          id: 'toggleRippleMarkers',
          type: 'checkbox',
          label: mt('Ripple Timeline Markers'),
          // The checkmark comes back from the renderer (`menu:state`), which knows the
          // setting the ripple engine actually reads.
          click: () => forwardMenuAction('toggleRippleMarkers')
        }
      ]
    },
    {
      // `MainMenu.swift.viewMenu()` — panel toggles, Layout ▸, and full screen. The
      // hints ride in the labels because the renderer owns every accelerator (see above).
      label: mt('View'),
      submenu: [
        {
          id: 'toggleMediaPanel',
          type: 'checkbox',
          label: mh('Media Panel', 'Ctrl+0'),
          click: () => forwardMenuAction('toggleMediaPanel')
        },
        {
          id: 'toggleInspectorPanel',
          type: 'checkbox',
          label: mh('Inspector Panel', 'Ctrl+Alt+0'),
          click: () => forwardMenuAction('toggleInspectorPanel')
        },
        {
          id: 'toggleAgentPanel',
          type: 'checkbox',
          label: mh('Agent Panel', 'Ctrl+Alt+A'),
          click: () => forwardMenuAction('toggleAgentPanel')
        },
        { type: 'separator' },
        // `EditorWindowController.toggleMaximizePanelAction` — checkmark while a panel
        // fills the workspace, enabled whenever a pointer press could name one (the
        // agent column is excluded). The ` key reaches it from the renderer.
        {
          id: 'maximizePanel',
          type: 'checkbox',
          label: mh('Maximize Focused Panel', '`'),
          click: () => forwardMenuAction('maximizePanel')
        },
        { type: 'separator' },
        {
          label: mt('Layout'),
          submenu: [
            {
              id: 'layoutDefault',
              type: 'radio',
              label: mh('Default', 'Ctrl+1'),
              click: () => forwardMenuAction('layoutDefault')
            },
            {
              id: 'layoutMedia',
              type: 'radio',
              label: mh('Media', 'Ctrl+2'),
              click: () => forwardMenuAction('layoutMedia')
            },
            {
              id: 'layoutVertical',
              type: 'radio',
              label: mh('Vertical', 'Ctrl+3'),
              click: () => forwardMenuAction('layoutVertical')
            }
          ]
        },
        { type: 'separator' },
        {
          id: 'fullScreen',
          label: mh('Enter Full Screen', 'Ctrl+F'),
          click: () => forwardMenuAction('fullScreen')
        }
      ]
    },
    {
      // `MainMenu.swift.helpMenu()` — Help sits last, as in the original, and its two
      // windows are main's job (like About and Quit), so the items carry no `id`: nothing
      // in the menu pushes state to them, and their printed hints must not join the chord
      // table the Help window forwards through. Tutorial and Send Feedback are the two
      // things this port cannot honestly do (the tour isn't built, and feedback goes out
      // through the original's account backend), so they ship disabled with the reason in
      // their tooltip instead of being wired to a guess — this port's existing rule for
      // menu items whose backend is missing.
      label: mt('Help'),
      submenu: [
        {
          label: mt('Tutorial'),
          enabled: false,
          toolTip: 'The feature tour is not in this build yet (see the README roadmap).'
        },
        { type: 'separator' },
        {
          label: mh('Keyboard Shortcuts', 'Ctrl+Shift+/'),
          click: () => showHelp('shortcuts')
        },
        // The toolbar's old MCP pill lives here now: an informational row names the
        // endpoint, and the item below opens the same pane the pill used to advertise.
        // No id — informational labels never join the chord table.
        {
          label: `MCP Server · 127.0.0.1:${mcpServer.port}`,
          enabled: false
        },
        {
          label: mt('MCP Instructions'),
          click: () => showHelp('mcp')
        },
        { type: 'separator' },
        {
          label: mt('Send Feedback…'),
          enabled: false,
          toolTip: 'The original posts feedback through its account backend; this port has none.'
        }
      ]
    }
  ]

  const menu = Menu.buildFromTemplate(template)
  menuItems = new Map()
  accelChords.clear()
  const walk = (m: Menu): void => {
    for (const item of m.items) {
      if (item.id) menuItems.set(item.id, item)
      // The Help window keys off the hint printed in the label (`chordFromLabel`): only
      // live items that forward to the renderer can be claimed, never a disabled guess.
      if (item.id && item.enabled !== false) {
        const chord = chordFromLabel(item.label)
        if (chord) accelChords.set(chord, item.id as MenuActionId)
      }
      if (item.submenu) walk(item.submenu)
    }
  }
  walk(menu)
  builtMenu = menu
  Menu.setApplicationMenu(menu)
  menuBuiltLang = activeUiLanguage()

  // capturePage() only photographs the web contents, so the native bar reports itself:
  // one line per top-level menu with every item label and checkmark.
  if (process.env.PALMIER_SHOT) {
    for (const top of menu.items) {
      const labels = (top.submenu?.items ?? [])
        .filter((i) => i.type !== 'separator')
        .map((i) => i.label + (i.type === 'checkbox' ? (i.checked ? ' [x]' : ' [ ]') : ''))
      console.log(`[shot] menuBar ${top.label}: ${labels.join(' | ')}`)
    }
  }
}

/** Enablement + checkmarks — the renderer owns selection/clipboard, main owns undo. */
function applyMenuState(state: MenuState): void {
  const enable = (id: string, on: boolean): void => {
    const item = menuItems.get(id)
    if (item) item.enabled = on
  }
  enable('undo', state.canUndo)
  enable('redo', state.canRedo)
  for (const id of [
    'cut', 'copy', 'delete', 'rippleDelete', 'selectForwardTrack', 'selectForwardAll',
    'splitAtPlayhead', 'trimStart', 'trimEnd'
  ]) {
    enable(id, state.hasSelection)
  }
  enable('paste', state.canPaste)
  const markers = menuItems.get('toggleRippleMarkers')
  if (markers) markers.checked = state.rippleTimelineMarkers

  // View menu: three panel checkmarks and the `Layout ▸` radio group.
  const check = (id: string, on: boolean): void => {
    const item = menuItems.get(id)
    if (item) item.checked = on
  }
  check('toggleMediaPanel', state.mediaPanelVisible)
  check('toggleInspectorPanel', state.inspectorPanelVisible)
  check('toggleAgentPanel', state.agentPanelVisible)
  // `toggleMaximizePanelAction` — checked while maximized, and named for a panel that
  // can be maximized (the agent column never can).
  check('maximizePanel', !!state.maximizedPanel)
  enable('maximizePanel',
    !!state.maximizedPanel || (!!state.focusedPanel && state.focusedPanel !== 'agent'))
  // The radio group is order-sensitive: assigning `checked = false` makes Chromium re-pick
  // the group's checked item, and it lands on the last one — so a "clear the ones that are
  // off" pass ends with Vertical marked no matter what the preset is. Clear the group
  // first, then let the *active* item be the last assignment, which is the one that sticks.
  const activeLayout = state.layoutPreset === 'media' ? 'layoutMedia'
    : state.layoutPreset === 'vertical' ? 'layoutVertical' : 'layoutDefault'
  check('layoutDefault', false)
  check('layoutMedia', false)
  check('layoutVertical', false)
  check(activeLayout, true)

  if (process.env.PALMIER_SHOT && state.layoutPreset !== lastLoggedPreset) {
    lastLoggedPreset = state.layoutPreset
    console.log(`[shot] menuin preset=${String(state.layoutPreset)} → ${activeLayout}`)
  }

  if (process.env.PALMIER_SHOT) {
    const view = [...menuItems.entries()]
      .map(([id, it]) => `${id}=${it.enabled ? 1 : 0}${it.checked ? '*' : ''}`)
      .join(' ')
    if (view !== lastMenuState) {
      lastMenuState = view
      console.log(`[shot] menuState ${view}`)
    }
  }
}

/**
 * File-menu project commands run through `manage_project` — the same tool an agent
 * call uses, so a menu open/create lands in the same registry and the same session
 * target instead of growing a second code path.
 */
async function projectFromTool(args: Record<string, unknown>): Promise<ProjectActionResult> {
  const out = await executeTool('manage_project', args, 'manual')
  if (out.isError) return { ok: false, error: out.text }
  // A project is open now, so the editor is the window that should be showing. Without this
  // an open from Home (or from an agent while Home is up) would leave the session behind a
  // window the user cannot see — the original presents the document window on every open.
  if ((args.action === 'open' || args.action === 'create') && win && !win.isDestroyed() && !win.isVisible()) {
    showEditor()
  }
  return { ok: true, name: store.projectName, ...(store.projectPath ? { path: store.projectPath } : {}) }
}

function registerIpc(): void {
  ipcMain.handle('doc:get', () => editorSnapshot())

  ipcMain.handle('tool:invoke', async (_event, name: string, args: Record<string, unknown>) => {
    const label = String(name)
    const started = Date.now()
    console.log(`[tool] → ${label}`)
    try {
      // The renderer is the in-app UI: its exports are `manual` source (no system
      // notification), exactly like the Export sheet in the original.
      const result = await executeTool(label, args ?? {}, 'manual')
      console.log(`[tool] ← ${label} ${Date.now() - started}ms${result.isError ? ' ERROR' : ''}`)
      return result
    } catch (e) {
      console.log(`[tool] ← ${label} ${Date.now() - started}ms THREW`)
      return { text: (e as Error)?.message || String(e), isError: true }
    }
  })

  ipcMain.on('frame:result', (_event, payload: { requestId: string; dataUrl?: string; error?: string }) => {
    handleFrameResult(payload ?? { requestId: '' })
  })

  ipcMain.on('renderer:ready', (event) => {
    markRendererReady(event.sender.id)
  })

  ipcMain.on('textLayer:result', (_event, payload) => {
    handleTextLayerResult(payload ?? { requestId: '' })
  })

  ipcMain.handle('dialog:openFiles', async (_e, options: DialogOptions) => {
    const res = await dialog.showOpenDialog(win!, {
      properties: (options?.properties as any) ?? (options?.multiSelections ? ['openFile', 'multiSelections'] : ['openFile']),
      filters: options?.filters,
      defaultPath: options?.defaultPath
    })
    return res.canceled ? [] : res.filePaths
  })

  ipcMain.handle('dialog:openDirectory', async (_e, options: DialogOptions) => {
    const res = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: options?.defaultPath
    })
    return res.canceled ? [] : res.filePaths
  })

  ipcMain.handle('dialog:saveFile', async (_e, options: { filters?: DialogOptions['filters']; defaultPath?: string }) => {
    const res = await dialog.showSaveDialog(win!, {
      filters: options?.filters,
      defaultPath: options?.defaultPath
    })
    return res.canceled ? null : res.filePath ?? null
  })

  ipcMain.handle('app:paths', () => ({
    storageDir: storageDir(),
    documentsDir: app.getPath('documents'),
    downloadsDir: app.getPath('downloads')
  }))

  ipcMain.handle('shell:openPath', async (_e, target: string) => {
    const res = await shell.openPath(String(target))
    return res
  })

  ipcMain.handle('shell:showItem', (_e, target: string) => {
    shell.showItemInFolder(String(target))
    return true
  })

  ipcMain.handle('fs:exists', (_e, target: string) => fs.existsSync(String(target)))

  /**
   * Export-sheet housekeeping. The original's sheet reads `ExportQueue` directly and its
   * "Clear Finished"/"Dismiss" buttons call queue methods that no MCP tool exposes
   * (`manage_exports` is list/cancel only, as in Swift), so these live on their own channel.
   * `jobId` given → drop that one finished row; omitted → drop every finished row.
   */
  ipcMain.handle('exports:clear', (_e, jobId?: string | null) => {
    const queue = getExportQueue()
    return jobId ? (queue.removeJob(String(jobId)) ? 1 : 0) : queue.clearFinished()
  })

  /** The Export sheet's queue snapshot (`ExportView` reads the queue in-process on macOS). */
  ipcMain.handle('exports:list', () => sheetRows())

  // ExportView.computePalmierSummary — how many external files the package copies, how
  // many are missing, and how big it will be. Computed from the same manifest the
  // `palmier` exporter walks, so the estimate and the export agree.
  ipcMain.handle('export:summary', () => {
    let collect = 0
    let missing = 0
    let bytes = 0
    for (const entry of store.manifest.entries) {
      const target = mediaFilePath(entry.source, store.projectPath)
      let size: number | null = null
      if (target) {
        try {
          const st = fs.statSync(target)
          if (st.isFile()) size = st.size
        } catch {
          /* missing on disk */
        }
      }
      if (size === null) {
        missing += 1
        continue
      }
      if ('external' in entry.source) collect += 1
      bytes += size
    }
    return { collect, missing, bytes }
  })

  // Undo/redo live outside the MCP tool list (the agent only gets `undo`), but they
  // walk the same shared history.
  ipcMain.handle('doc:undo', () => {
    const action = store.undo()
    if (action) broadcastDocChange(editorSnapshot())
    return { done: !!action, action }
  })

  ipcMain.handle('doc:redo', () => {
    const action = store.redo()
    if (action) broadcastDocChange(editorSnapshot())
    return { done: !!action, action }
  })

  ipcMain.handle('media:url', (_e, mediaRef: string) => {
    const ref = String(mediaRef)
    try {
      const entry = store.asset(ref)
      return mediaUrlFor(store.resolveSource(entry))
    } catch {
      // Not a manifest id — allow a raw filesystem path (LUT files, for instance).
      const expanded = ref.startsWith('~') ? path.join(os.homedir(), ref.slice(1)) : ref
      if (path.isAbsolute(expanded) && fs.existsSync(expanded)) return mediaUrlFor(expanded)
      // Nested timelines (mediaRef === timeline id) have no file to serve.
      return null
    }
  })

  // Reveal-in-Explorer / Copy Path on a media tile — the same resolution `media:url` does,
  // but handed back as a filesystem path instead of a protocol URL.
  ipcMain.handle('media:path', (_e, mediaRef: string) => {
    try {
      return store.resolveSource(store.asset(String(mediaRef)))
    } catch {
      return null
    }
  })

  // Subtitle preview tab - `SubtitleFileParser.parseFile(at:)`: the parsed cue list
  // for one subtitle asset, using the same parser the caption tools read files with.
  // UI-only IPC like `media:path`; the MCP surface stays at 50.
  ipcMain.handle('media:cues', (_e, mediaRef: string) => {
    try {
      const file = store.resolveSource(store.asset(String(mediaRef)))
      return parseSubtitles(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  })

  // Timeline clip waveform — `MediaVisualCache.generateWaveform`: a dense envelope plus
  // the whole-file dead-air runs for one media file (UI-only IPC like `media:path`; the
  // MCP surface stays at 50). null when the asset has no decodable audio.
  ipcMain.handle('media:waveform', async (_e, mediaRef: string) => {
    try {
      const file = store.resolveSource(store.asset(String(mediaRef)))
      return await waveformDataFor(file)
    } catch {
      return null
    }
  })

  // Scrub-audio PCM window — `ScrubAudioEngine.decodeWindow`: a 2 s, 48 kHz stereo
  // slice of one media file for the renderer's grain cache (UI-only IPC like
  // `media:waveform`; the MCP surface stays at 50). `denoised` reads the cached
  // denoise bake for the wet lane of a blended grain instead of the source file.
  ipcMain.handle('media:audioWindow', async (_e, mediaRef: string, startSec: number, seconds: number, denoised?: boolean) => {
    try {
      const ref = String(mediaRef)
      const file = store.resolveSource(store.asset(ref))
      const source = denoised ? cachedDenoisedPath(file, ref) : file
      // No wet bake on disk → the denoised lane stays silent (the grain plays dry),
      // which the renderer reads as "no audio" for that namespaced lane only.
      if (!source) return { noAudio: true }
      return await decodeAudioWindow(
        source,
        Math.max(0, Number(startSec) || 0),
        Math.min(30, Math.max(0.01, Number(seconds) || 2))
      )
    } catch {
      return null
    }
  })

  // Voice-denoise bake — `AudioEnhancer.denoisedAudio(for:mediaRef:)` +
  // `cachedDenoisedURL` (UI-only IPC like `media:audioWindow`; the MCP surface stays
  // at 50). A cache hit is a plain stat; otherwise ffmpeg bakes the wet file. null on
  // failure (no audio track, decode error) — the renderer memoizes that per mediaRef
  // like `EditorViewModel.denoiseFailed` and the Inspector shows the retry hint.
  ipcMain.handle('media:denoiseBake', async (_e, mediaRef: string) => {
    try {
      const ref = String(mediaRef)
      const file = store.resolveSource(store.asset(ref))
      const cached = cachedDenoisedPath(file, ref)
      if (cached) return { path: cached, cached: true }
      return { path: await bakeDenoised(file, ref), cached: false }
    } catch {
      return null
    }
  })

  // `Extract Audio` on a media tile — `EditorViewModel.extractAudio(from:)`. The original
  // has no MCP tool for it either, so this stays a UI-only IPC: ffmpeg writes
  // "<name> (audio).m4a" under <storage>/extracted and the panel imports the result with
  // the ordinary `import_media` tool, keeping the library change in the shared undo history.
  ipcMain.handle('media:extractAudio', async (_e, mediaRef: string) => {
    try {
      const entry = store.asset(String(mediaRef))
      if (entry.type !== 'video') throw new Error('only video assets have an audio track')
      if (entry.hasAudio === false) throw new Error('this asset has no audio track')
      if (entry.generationStatus) throw new Error('this asset is still generating')
      const src = store.resolveSource(entry)
      if (!fs.existsSync(src)) throw new Error('media file not on disk')
      const outDir = path.join(storageDir(), 'extracted')
      fs.mkdirSync(outDir, { recursive: true })
      const base = `${entry.name} (audio)`
      let dest = path.join(outDir, `${base}.m4a`)
      for (let n = 2; fs.existsSync(dest); n++) dest = path.join(outDir, `${base} ${n}.m4a`)
      const res = await runFfmpeg(
        ['-y', '-i', src, '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', dest],
        { timeoutMs: 15 * 60 * 1000 }
      )
      if (res.code !== 0 || !fs.existsSync(dest)) {
        const tail = res.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' ')
        throw new Error(tail || `ffmpeg exited ${res.code}`)
      }
      return { ok: true, path: dest, name: path.basename(dest, '.m4a') }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // `Create Matte` in the media panel's ⋯ menu — `EditorViewModel.createMatte(hex:aspect:)`.
  // The original fills a CoreGraphics context and commits the PNG into the project's media
  // folder; here the renderer draws the same solid colour on a canvas (it knows the timeline
  // size for the readout) and this handler writes the bytes under <storage>/mattes with the
  // original's `matte-<8 hex>.png` filename. The panel then imports it through the ordinary
  // `import_media` tool, so the library change lands in the shared undo history like any
  // other import. No MCP tool: the surface stays at 50.
  ipcMain.handle('media:createMatte', (_e, pngB64: string) => {
    try {
      const data = Buffer.from(String(pngB64 ?? ''), 'base64')
      if (!data.length) throw new Error('could not render the matte image')
      const outDir = path.join(storageDir(), 'mattes')
      fs.mkdirSync(outDir, { recursive: true })
      const dest = path.join(outDir, `matte-${Math.random().toString(16).slice(2, 10)}.png`)
      fs.writeFileSync(dest, data)
      return { ok: true as const, path: dest }
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // Clip paste — `EditorViewModel.pasteClips(atTrack:atFrame:)`. The original has no MCP
  // tool for copy/paste either, so this rides its own channel and lands in the shared undo
  // history as "Paste Clip(s)".
  ipcMain.handle('timeline:pasteClips', (_e, payload: { entries?: ClipboardClip[]; atTrack?: number; atFrame?: number }) => {
    try {
      const out = pasteClips(payload?.entries ?? [], Number(payload?.atTrack), Number(payload?.atFrame))
      if (out.clipIds.length) broadcastDocChange(editorSnapshot())
      return { ok: true as const, ...out }
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // Option+drag duplicate - `duplicateClipsToPositions`. UI-only like paste (the original's
  // MCP exposes no duplicate tool either); the clone is one "Duplicate Clip" undo step.
  ipcMain.handle(
    'timeline:duplicateClips',
    (_e, payload: { clipId?: string; toTrack?: number; toFrame?: number }) => {
      try {
        const out = duplicateClips(String(payload?.clipId ?? ''), Number(payload?.toTrack), Number(payload?.toFrame))
        if (out.clipIds.length) broadcastDocChange(editorSnapshot())
        return { ok: true as const, ...out }
      } catch (e) {
        return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )

  // Shift+edge ripple trim - `rippleTrimClip(clipId:edge:deltaFrames:propagateToLinked:)`.
  // UI-only like duplicate: one "Ripple Trim" undo step, tool surface stays at 50.
  ipcMain.handle(
    'timeline:rippleTrim',
    (
      _e,
      payload: { clipId?: string; edge?: string; deltaFrames?: number; propagateToLinked?: boolean }
    ) => {
      try {
        const out = rippleTrimClip({
          clipId: String(payload?.clipId ?? ''),
          edge: payload?.edge === 'left' ? 'left' : 'right',
          deltaFrames: Number(payload?.deltaFrames),
          propagateToLinked: payload?.propagateToLinked !== false
        })
        if (out.resizedClipIds.length || out.shiftedClips) broadcastDocChange(editorSnapshot())
        return { ok: true as const, ...out }
      } catch (e) {
        return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )

  // Track height - `EditorViewModel.setTrackHeight(trackIndex:height:)`. Dragging a header's
  // bottom edge edits a document field from a view gesture, so it gets its own undo step,
  // and the original's `manage_tracks` has no `displayHeight` either — which is why this
  // rides its own channel instead of widening the tool (the surface stays at 50).
  ipcMain.handle('timeline:setTrackHeight', (_e, payload: { trackId?: string; height?: number }) => {
    try {
      const trackId = String(payload?.trackId ?? '')
      const requested = Math.round(Number(payload?.height))
      if (!Number.isFinite(requested)) return { ok: false as const, error: 'height must be a number' }
      // `TrackSize.minHeight` … `TrackSize.maxHeight`, the same clamp `decodeTrack` applies.
      const height = Math.min(200, Math.max(32, requested))
      const timeline = store.activeTimeline()
      const index = timeline.tracks.findIndex((t) => t.id === trackId)
      if (index === -1) return { ok: false as const, error: `unknown track: ${trackId}` }
      if (timeline.tracks[index].displayHeight === height) return { ok: true as const, height }
      store.perform('Resize Track', () => {
        const track = store.activeTimeline().tracks.find((t) => t.id === trackId)
        if (track) track.displayHeight = height
      })
      broadcastDocChange(editorSnapshot())
      return { ok: true as const, height }
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // Timeline tab strip — `EditorViewModel+Timelines`: closing a tab only edits
  // `ProjectFile.openTimelineIds`, never the timeline behind it, and writes no undo entry
  // (tab state is document state, not history — `closeTimelineTab` registers nothing).
  ipcMain.handle('timeline:tabs', (_e, payload: { op?: string; timelineId?: string }) => {
    try {
      const op = String(payload?.op ?? '') as 'close' | 'closeOthers' | 'closeAll' | 'openAll'
      if (op !== 'close' && op !== 'closeOthers' && op !== 'closeAll' && op !== 'openAll') {
        return { ok: false as const, error: `unknown tab op: ${payload?.op}` }
      }
      const error = store.tabOp(op, payload?.timelineId)
      if (error) return { ok: false as const, error }
      broadcastDocChange(editorSnapshot())
      const doc = store.doc
      return {
        ok: true as const,
        openTimelineIds: doc.openTimelineIds ?? [],
        activeTimelineId: doc.activeTimelineId ?? null,
      }
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // Per-timeline view state (playhead / zoom / horizontal scroll) — UI-only like
  // `timeline:tabs`: it rides its own channel and writes no undo step. Main keeps the
  // persisted copy so MCP reads (`activeFrameOf`) and the saved `viewStates` agree
  // with the editor window.
  ipcMain.handle('timeline:viewState', (_e, payload: {
    timelineId?: string
    playheadFrame?: number
    zoom?: number
    scrollX?: number
  }) => {
    const timelineId = String(payload?.timelineId ?? '')
    if (!timelineId) return
    store.setViewState(timelineId, payload)
  })

  // ---- settings + in-app Agent (the port of AgentPane.swift / AgentService.swift)

  // The preload's one sync IPC (`i18n:lang`) — it runs before the bundle evaluates,
  // so `t()` is synchronous and static for the window's whole life, and this is
  // where the per-window boot language (`activeIdentifier`) gets frozen.
  ipcMain.on('i18n:lang', (e) => {
    const lang = activeUiLanguage()
    rememberBootLanguage(e.sender, lang)
    // A reload after a language pick is the port's `AppDelegate.restart()` (the
    // Settings ▸ General button reloads every window). The boot fetch sees the new
    // language here, so the bar rebuilds with it — menu and windows flip together,
    // exactly like the original's whole-app relaunch; picking a language alone never
    // touches the bar (the original's `requiresRestart` window stays old-language too).
    if (menuBuiltLang !== null && menuBuiltLang !== lang) buildAppMenu()
    e.returnValue = lang
  })
  ipcMain.handle('settings:get', (e) => {
    const { activeLanguage, systemLocale } = settingsLanguages(e.sender)
    return settingsView(activeLanguage, systemLocale)
  })
  ipcMain.handle('settings:set', (e, patch: SettingsPatch) => {
    updateSettings(patch ?? {})
    // A language pick does NOT touch the menu here: like the original's
    // `requiresRestart`, nothing flips until the restart reload, which rebuilds the
    // bar from the `i18n:lang` handler above.
    const { activeLanguage, systemLocale } = settingsLanguages(e.sender)
    return settingsView(activeLanguage, systemLocale)
  })

  // ---- Settings ▸ Storage (`StoragePane.swift`): count and clear the folders that
  // are genuinely temporary here. Transcripts rebuild per file on next analysis and
  // export-tmp is staging leftovers; `models` (the Whisper download), `chats`,
  // `extracted`, `mattes` and the registry/settings files are user data and stay.
  const CACHE_DIRS = ['transcripts', 'export-tmp']
  const storageInfo = (): { path: string; bytes: number } => {
    const root = storageDir()
    let bytes = 0
    for (const name of CACHE_DIRS) {
      const stack = [path.join(root, name)]
      while (stack.length) {
        const dir = stack.pop() as string
        let entries: fs.Dirent[]
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch { continue /* no folder yet — zero bytes */ }
        for (const e of entries) {
          const full = path.join(dir, e.name)
          if (e.isDirectory()) stack.push(full)
          else if (e.isFile()) {
            try { bytes += fs.statSync(full).size } catch { /* vanished mid-walk */ }
          }
        }
      }
    }
    return { path: root, bytes }
  }
  ipcMain.handle('storage:info', () => storageInfo())
  ipcMain.handle('storage:clearCache', () => {
    for (const name of CACHE_DIRS) {
      try { fs.rmSync(path.join(storageDir(), name), { recursive: true, force: true }) } catch { /* already gone */ }
    }
    return storageInfo()
  })

  // ---- Settings ▸ Agent ▸ Integrations (`AppState.setMCPEnabled`): persist the
  // preference, then start/stop the listener to match it in the same call.
  ipcMain.handle('mcp:status', () => ({ running: mcpServer.isRunning, port: mcpServer.port }))
  ipcMain.handle('mcp:setEnabled', (_e, enabled: boolean) => {
    updateSettings({ mcpEnabled: !!enabled })
    if (enabled) {
      if (!mcpServer.isRunning) void mcpServer.start()
    } else {
      try { mcpServer.stop() } catch { /* already stopped */ }
    }
    return { running: mcpServer.isRunning, port: mcpServer.port }
  })

  // ---- Settings ▸ Skills (`SkillStore` + `SkillCatalog`) — the pane's data and
  // actions. Status resolution mirrors `SkillCommunityState.resolve`.
  const skillsHome = os.homedir()
  const skillsDisplayPath = (p: string): string => (p.startsWith(skillsHome) ? `~${p.slice(skillsHome.length)}` : p)
  const skillStatus = (id: string): SkillStatus | null => {
    const skill = skillStore.byId(id)
    if (!skill) return null
    const installedSHA = skillStore.installed[id]
    if (!installedSHA) return 'local'
    if (skillStore.localSha(skill) !== installedSHA) return 'modified'
    const entry = skillCatalog.entry(id)
    if (entry && entry.sha !== installedSHA) return 'update'
    return 'upToDate'
  }
  const skillsState = (): SkillsStateView => ({
    installed: skillStore.skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      status: skillStatus(s.id) ?? 'local',
      origin: skillStore.origin(s.id),
      displayPath: skillsDisplayPath(path.dirname(s.path))
    })),
    community: skillCatalog.entries.map((e) => {
      const installed = skillStore.byId(e.id)
      return {
        id: e.id,
        name: e.name,
        description: e.description,
        status: skillStatus(e.id) ?? (installed ? 'local' : 'available'),
        installed: !!installed
      }
    }),
    isLoading: skillCatalog.isLoading,
    lastError: skillCatalog.lastError,
    template: NEW_SKILL_TEMPLATE,
    folder: skillStore.directory
  })

  ipcMain.handle('skills:state', () => skillsState())
  ipcMain.handle('skills:sync', async (): Promise<SkillsStateView> => {
    await performSkillSync()
    return skillsState()
  })
  ipcMain.handle('skills:read', (_e, id: string): string => {
    const skill = skillStore.byId(String(id))
    return skill ? skillStore.rawContents(skill) ?? '' : ''
  })
  ipcMain.handle('skills:create', (_e, raw: string): SkillCreateResult => {
    try {
      const id = skillStore.createSkill(String(raw ?? ''))
      return id ? { ok: true, id } : { ok: false, error: 'The document needs nonempty name and description fields in its frontmatter.' }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('skills:save', (_e, id: string, raw: string): SkillActionResult => {
    const skill = skillStore.byId(String(id))
    if (!skill) return { ok: false, error: 'Unknown skill.' }
    const okSave = skillStore.save(skill, String(raw ?? ''))
    return okSave ? { ok: true } : { ok: false, error: 'The document needs nonempty name and description fields in its frontmatter.' }
  })
  ipcMain.handle('skills:rename', (_e, id: string, name: string): SkillActionResult => {
    const skill = skillStore.byId(String(id))
    if (!skill) return { ok: false, error: 'Unknown skill.' }
    skillStore.rename(skill, String(name ?? ''))
    return { ok: true }
  })
  ipcMain.handle('skills:delete', (_e, id: string): SkillActionResult => {
    const skill = skillStore.byId(String(id))
    if (!skill) return { ok: false, error: 'Unknown skill.' }
    return { ok: skillStore.delete(skill) }
  })
  ipcMain.handle('skills:install', async (_e, id: string): Promise<SkillActionResult> => {
    const entry = skillCatalog.entry(String(id))
    if (!entry) return { ok: false, error: 'Unknown catalog entry.' }
    return { ok: await skillStore.install(entry) }
  })
  ipcMain.handle('skills:openFolder', () => { skillStore.openFolder() })
  ipcMain.handle('skills:reveal', (_e, id: string): void => {
    const skill = skillStore.byId(String(id))
    if (skill) skillStore.reveal(skill.path)
  })
  ipcMain.handle('skills:copyToAgent', (_e, id: string, agent: SkillExternalAgentId): SkillCopyResult => {
    const skill = skillStore.byId(String(id))
    if (!skill) return { ok: false, error: 'Unknown skill.' }
    const dest = skillStore.copy(skill, agent)
    return dest ? { ok: true, path: dest } : { ok: false, error: 'Copy failed.' }
  })

  // ---- application menu (see buildAppMenu above)
  ipcMain.on('menu:state', (_e, state: MenuState) => applyMenuState(state ?? ({} as MenuState)))
  ipcMain.on('app:quit', () => app.quit())
  // `AppDelegate.restart()` — the original relaunches the whole app so the menu bar
  // and every open window come back in the new language together; the port reloads
  // every live window instead (each one re-runs `i18n:lang`, which rebuilds the bar).
  ipcMain.on('app:reloadWindows', () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.reload()
    }
  })
  // `NSWindow.toggleFullScreen(_:)` — the View menu item runs it in main, the key runs
  // it from the renderer; both land here so there is one definition of "toggle".
  ipcMain.on('app:fullScreen', () => {
    const w = win
    if (w && !w.isDestroyed()) w.setFullScreen(!w.isFullScreen())
  })

  // ---- Help window (main owns it, like About and Quit)
  ipcMain.handle('help:open', (_e, tab?: string | null): boolean => {
    showHelp(tab === 'mcp' ? 'mcp' : 'shortcuts')
    return true
  })
  // The Help window has no store, so its keys arrive as chords and leave as the menu
  // action the printed hint names — one table, built from the labels themselves.
  ipcMain.handle('help:key', (_e, chord: string): string | null => {
    const id = accelChords.get(String(chord ?? ''))
    if (!id) return null
    if (process.env.PALMIER_SHOT) console.log(`[shot] helpkey ${chord} -> ${id}`)
    forwardMenuAction(id)
    return id
  })
  // `shell.openExternal` for the MCP pane's Cursor deep link — http(s) or cursor: only.
  ipcMain.handle('shell:openExternal', async (_e, url: string): Promise<string> => {
    const target = String(url ?? '')
    if (!/^(https?:|cursor:)/i.test(target)) return 'Only http(s) and cursor: links open here.'
    try {
      await shell.openExternal(target)
      return ''
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  })

  // ---- File menu: project lifecycle
  ipcMain.handle('project:new', async (_e, name?: string | null) => {
    flushSave() // the outgoing project keeps whatever it had pending
    const base = typeof name === 'string' && name.trim() ? name.trim() : 'Untitled Project'
    return projectFromTool({ action: 'create', name: uniqueProjectName(base) })
  })
  ipcMain.handle('project:open', async (_e, target: string) => {
    flushSave()
    return projectFromTool({ action: 'open', path: String(target ?? '') })
  })
  ipcMain.handle('project:save', (): ProjectActionResult => {
    if (!store.projectPath) {
      return { ok: false, error: 'This project has no package yet — use Save As…' }
    }
    try {
      flushSave() // already saved = no-op, still an honest "saved" answer
      return { ok: true, name: store.projectName, path: store.projectPath }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('project:saveAs', (_e, target: string): ProjectActionResult => {
    try {
      flushSave()
      const name = saveAsProject(String(target ?? ''))
      return { ok: true, name, ...(store.projectPath ? { path: store.projectPath } : {}) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  // The renderer asks this before a *user* placement (tile "+", tile drop, Explorer drop);
  // `proceed` may have silently adopted the first clip's settings, `mismatch` opens the
  // Clip Settings Mismatch sheet and the deferred `add_clips` follows the button chosen.
  // A failed check never blocks the drop — placement proceeds like it always did.
  ipcMain.handle('project:placementCheck', (_e, mediaRefs: unknown): ProjectSettingsPlacementCheck => {
    const refs = Array.isArray(mediaRefs) ? mediaRefs.filter((r): r is string => typeof r === 'string') : []
    try {
      return placementCheck(refs)
    } catch {
      return { action: 'proceed' }
    }
  })

  // ---- Home window: the registry as a browser. Every action lands in main, so the Home
  // renderer stays a second, store-less document exactly like Help (see `ensureHomeWindow`).
  ipcMain.handle('home:list', () => homeEntries())
  ipcMain.handle('home:open', (_e, target: string): Promise<ProjectActionResult> =>
    // The same `manage_project open` the menu uses — it raises the editor for us.
    projectFromTool({ action: 'open', path: String(target ?? '') })
  )
  ipcMain.handle('home:new', async (event): Promise<ProjectActionResult | null> => {
    // `NSSavePanel` in `createProjectInteractively`: the package is created *at* the chosen
    // path (the folder defaults to `Project.storageDirectory`), and the native dialog has
    // already asked about replacing a file of that name.
    const parent = BrowserWindow.fromWebContents(event.sender) ?? win ?? undefined
    const res = await dialog.showSaveDialog(parent as BrowserWindow, {
      title: 'New Project',
      defaultPath: path.join(storageDir(), `${uniqueProjectName('Untitled Project')}.palmier`),
      filters: [{ name: 'Palmier Project', extensions: ['palmier'] }],
      buttonLabel: 'Create'
    })
    if (res.canceled || !res.filePath) return null
    try {
      const opened = createProjectInteractive(res.filePath)
      showEditor()
      return { ok: true, name: store.projectName, path: opened }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('home:openDialog', async (event): Promise<ProjectActionResult | null> => {
    // `NSOpenPanel` → the folder dialog, because a `.palmier` package *is* a folder (the
    // same door `File ▸ Open…` uses).
    const parent = BrowserWindow.fromWebContents(event.sender) ?? win ?? undefined
    const res = await dialog.showOpenDialog(parent as BrowserWindow, {
      title: 'Open Palmier Project',
      properties: ['openDirectory']
    })
    const target = res.canceled ? '' : res.filePaths[0]
    if (!target) return null
    return projectFromTool({ action: 'open', path: target })
  })
  ipcMain.handle('home:remove', (_e, target: string): HomeProjectEntry[] => {
    removeRegistryEntry(String(target ?? ''))
    return homeEntries()
  })
  ipcMain.handle('home:delete', (_e, targets: string[]): Promise<HomeDeleteResult> =>
    trashProjects(Array.isArray(targets) ? targets : [])
  )
  ipcMain.handle('home:reveal', (_e, target: string): string => {
    const p = String(target ?? '')
    // `NSWorkspace.activateFileViewerSelecting` — Explorer opens on the package's parent.
    if (p && fs.existsSync(p)) shell.showItemInFolder(p)
    return p
  })

  // A package's thumbnail.jpg landing (save hook or Home backfill) re-lists the grid —
  // debounced so a burst of generations reads as one refresh.
  let thumbsTimer: NodeJS.Timeout | null = null
  thumbnails.on('written', () => {
    if (thumbsTimer) clearTimeout(thumbsTimer)
    thumbsTimer = setTimeout(() => {
      thumbsTimer = null
      if (homeWin && !homeWin.isDestroyed() && !homeWin.webContents.isLoadingMainFrame()) {
        homeWin.webContents.send('home:thumbs')
      }
    }, 400)
  })
  ipcMain.handle('home:settings', (): boolean => {
    // The port keeps settings inside the editor (the original's separate Settings window is
    // not ported), so Home hands over the window that can actually show the dialog.
    showEditor()
    forwardMenuAction('settings')
    return true
  })
  ipcMain.handle('agent:state', () => agentService.getState())
  ipcMain.handle('agent:new', () => {
    agentService.newSession()
  })
  ipcMain.handle('agent:select', (_e, id: string) => agentService.select(String(id)))
  ipcMain.handle('agent:delete', (_e, id: string) => agentService.delete(String(id)))
  ipcMain.handle('agent:send', (_e, text: string) => {
    // Fire and forget — the run streams progress over `agent:event`.
    void agentService.send(String(text))
  })
  ipcMain.handle('agent:cancel', () => agentService.cancel())
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

app.whenReady().then(async () => {
  // Windows groups taskbar buttons and routes notifications by AppUserModelID. Without it the
  // app borrows Electron's ID in dev and shows the wrong icon/name in the tray flyout.
  app.setAppUserModelId('io.palmier.pro.windows')
  registerIpc()
  registerMediaProtocol()
  buildAppMenu()

  // Agent progress → the chat panel (message deltas, tool status, errors).
  agentService.on((ev) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('agent:event', ev)
    }
  })

  store.on('change', () => {
    broadcastDocChange(editorSnapshot())
    scheduleAutosave()
    // A project that becomes open is a project the user should be looking at — whoever
    // asked for it. `AppState.openProject` presents the document window for a menu click, a
    // Home card and an MCP/agent call alike, and `AppState.closeProject` falls back to Home
    // when no project is left, so the windows follow the session instead of drifting from
    // it. (Re-opening the project that is *already* open has no transition to catch — the
    // `home:open` / menu paths call `showEditor()` themselves for that.)
    if (store.projectPath !== shownProjectPath) {
      shownProjectPath = store.projectPath
      if (store.projectPath) {
        if (win && !win.isDestroyed() && !win.isVisible()) showEditor()
      } else if (win && !win.isDestroyed() && win.isVisible()) {
        showHome()
      }
    }
  })

  // Export finished → system notification (agent-source jobs only; see notifications.ts).
  // `AppNotifications` reads `io.palmier.pro.notifications.enabled` at post time, so the
  // Settings ▸ General toggle takes effect immediately — no restart.
  getExportQueue().onJobFinish((job) => {
    if (getSettings().editor.notificationsEnabled) notifyExportFinished(job)
  })

  // Every queue change → the Export sheet's live rows (enqueue, progress, cancel).
  getExportQueue().onJobUpdate(() => {
    const rows = sheetRows()
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('exports:jobs', rows)
    }
  })

  // Launch surface: the original opens `HomeWindowController` from
  // `applicationDidFinishLaunching` and restores no document at all
  // (`applicationShouldOpenUntitledFile` returns false), so this build now opens to Home and
  // the editor window behind it stays hidden until a project is opened. PALMIER_SHOT is the
  // one exception: its fixed capture timeline starts on the editor, so staging restores the
  // last project and the editor raises itself (Home then gets its own beat at the end of the
  // tour, which is the only staged run that window exists for).
  const staged = !!process.env.PALMIER_SHOT
  if (staged) {
    try {
      const restored = restoreLastProject()
      if (restored) console.log(`[app] restored last project: ${restored}`)
    } catch (e) {
      console.warn('[app] project restore failed:', (e as Error)?.message)
    }
  }

  // `MCPService.isEnabledPreference` — the original checks the preference before it
  // starts the service ("mcp disabled in settings; not starting"), so a user who turned
  // MCP off keeps it off across launches.
  if (getSettings().editor.mcpEnabled) {
    await mcpServer.start()
  } else {
    console.log('[mcp] mcp disabled in settings; not starting')
  }

  // `AppDelegate.startSkillSync` — the skills folder was already scanned when the
  // singleton loaded; the launch sync refreshes the community catalog and runs the
  // auto-installs (fire-and-forget, exactly like the original's Task).
  void performSkillSync().catch((e) => console.error('[skills] launch sync failed:', (e as Error)?.message))

  createWindow()
  if (!staged) showHome()

  // Self-test: fake local provider → real tool loop → assert (see agent/smoke.ts).
  if (process.env.PALMIER_AGENT_SMOKE === '1') {
    setTimeout(() => {
      void runAgentSmoke().catch((e) => console.error('[agent-smoke] FAIL:', e))
    }, 2500)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// The port persists on a short debounce (the macOS app writes through Core Data), so a
// crash or a hard quit never costs more than a second of work.
let autosaveTimer: NodeJS.Timeout | null = null

function scheduleAutosave(): void {
  if (!store.dirty) return
  if (autosaveTimer) clearTimeout(autosaveTimer)
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null
    flushSave()
  }, 800)
}

function flushSave(): void {
  if (autosaveTimer) {
    clearTimeout(autosaveTimer)
    autosaveTimer = null
  }
  if (!store.projectPath || !store.dirty) return
  try {
    store.save()
  } catch (e) {
    console.error('autosave failed:', e)
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  // After this the window `close` handlers stop holding windows in (the editor's would
  // otherwise order itself out to Home on the way down, forever).
  quitting = true
  flushSave()
  try { mcpServer.stop() } catch { /* already stopped */ }
})
