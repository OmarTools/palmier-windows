/**
 * Preload — the only bridge between the sandboxed renderer and the main process.
 * Everything the UI can do is a document snapshot subscription, a tool invocation
 * (the same entry point MCP exposes) and the frame round-trip.
 */
import { contextBridge, ipcRenderer, webUtils, IpcRendererEvent } from 'electron'
import type { DocSnapshot, ExportJobRow, FrameRequest, PalmierApi, TextLayerRequest, ToolResult } from '@shared/api'
import { isLanguageId } from '@shared/languages'
import type { LanguageId } from '@shared/languages'

// The one sync IPC in the bridge: the window's UI language, fetched before the
// bundle evaluates so `i18n.t()` can be a static synchronous lookup for the
// window's whole life. A language change lands on the Settings ▸ General restart
// reload (the original's relaunch), which re-runs this line.
let uiLang: LanguageId = 'en'
try {
  const v: unknown = ipcRenderer.sendSync('i18n:lang')
  if (isLanguageId(v)) uiLang = v
} catch {
  // No main-side handler (or a hostile embedder) — English, which is also the
  // catalog-less fallback, so nothing else has to special-case this.
}

const api: PalmierApi = {
  getDoc: (): Promise<DocSnapshot> => ipcRenderer.invoke('doc:get'),
  undo: () => ipcRenderer.invoke('doc:undo'),
  redo: () => ipcRenderer.invoke('doc:redo'),

  onDocChanged: (cb): (() => void) => {
    const handler = (_e: IpcRendererEvent, snapshot: DocSnapshot) => cb(snapshot)
    ipcRenderer.on('doc:changed', handler)
    return () => ipcRenderer.removeListener('doc:changed', handler)
  },

  invokeTool: (name, args): Promise<ToolResult> => ipcRenderer.invoke('tool:invoke', name, args),

  onRenderFrame: (cb): (() => void) => {
    const handler = (_e: IpcRendererEvent, request: FrameRequest) => cb(request)
    ipcRenderer.on('render:frame', handler)
    return () => ipcRenderer.removeListener('render:frame', handler)
  },

  sendFrameResult: (payload) => ipcRenderer.send('frame:result', payload),

  rendererReady: () => ipcRenderer.send('renderer:ready'),

  onRenderTextLayer: (cb): (() => void) => {
    const handler = (_e: IpcRendererEvent, request: TextLayerRequest) => cb(request)
    ipcRenderer.on('render:textLayer', handler)
    return () => ipcRenderer.removeListener('render:textLayer', handler)
  },

  sendTextLayerResult: (payload) => ipcRenderer.send('textLayer:result', payload),

  openFiles: (options) => ipcRenderer.invoke('dialog:openFiles', options ?? {}),
  openDirectory: (options) => ipcRenderer.invoke('dialog:openDirectory', options ?? {}),
  saveFile: (options) => ipcRenderer.invoke('dialog:saveFile', options ?? {}),
  appPaths: () => ipcRenderer.invoke('app:paths'),
  openPath: (target) => ipcRenderer.invoke('shell:openPath', target),
  showItem: (target) => ipcRenderer.invoke('shell:showItem', target),
  exists: (target) => ipcRenderer.invoke('fs:exists', target),
  mediaUrl: (mediaRef) => ipcRenderer.invoke('media:url', mediaRef),
  mediaPath: (mediaRef) => ipcRenderer.invoke('media:path', mediaRef),
  mediaCues: (mediaRef) => ipcRenderer.invoke('media:cues', mediaRef),
  waveformData: (mediaRef) => ipcRenderer.invoke('media:waveform', mediaRef),
  audioWindow: (mediaRef, startSec, seconds, denoised) => ipcRenderer.invoke('media:audioWindow', mediaRef, startSec, seconds, denoised),
  denoiseBake: (mediaRef) => ipcRenderer.invoke('media:denoiseBake', mediaRef),
  // A drop from Explorer hands the renderer `File` objects; only preload can ask Electron
  // for their absolute path. Guarded: the bridge may refuse a non-cloneable argument.
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  extractAudio: (mediaRef) => ipcRenderer.invoke('media:extractAudio', mediaRef),
  createMatte: (pngB64) => ipcRenderer.invoke('media:createMatte', pngB64),
  placementCheck: (mediaRefs) => ipcRenderer.invoke('project:placementCheck', mediaRefs),
  pasteClips: (payload) => ipcRenderer.invoke('timeline:pasteClips', payload),
  duplicateClips: (payload) => ipcRenderer.invoke('timeline:duplicateClips', payload),
  rippleTrim: (payload) => ipcRenderer.invoke('timeline:rippleTrim', payload),
  setTrackHeight: (payload) => ipcRenderer.invoke('timeline:setTrackHeight', payload),
  timelineTabs: (payload) => ipcRenderer.invoke('timeline:tabs', payload),
  viewStateSet: (payload) => ipcRenderer.invoke('timeline:viewState', payload),
  clearFinishedExports: (jobId) => ipcRenderer.invoke('exports:clear', jobId ?? null),
  exportSummary: () => ipcRenderer.invoke('export:summary'),
  listExports: () => ipcRenderer.invoke('exports:list'),
  onExportJobs: (cb): (() => void) => {
    const handler = (_e: IpcRendererEvent, jobs: ExportJobRow[]) => cb(jobs)
    ipcRenderer.on('exports:jobs', handler)
    return () => ipcRenderer.removeListener('exports:jobs', handler)
  },

  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),

  // ---- Settings ▸ Storage (count + clear the temporary folders)
  storageInfo: () => ipcRenderer.invoke('storage:info'),
  storageClearCache: () => ipcRenderer.invoke('storage:clearCache'),
  // ---- Settings ▸ Agent ▸ Integrations (the MCP listener's own switch)
  mcpStatus: () => ipcRenderer.invoke('mcp:status'),
  mcpSetEnabled: (enabled) => ipcRenderer.invoke('mcp:setEnabled', enabled),
  // ---- Settings ▸ Skills (SkillStore + SkillCatalog)
  skillsState: () => ipcRenderer.invoke('skills:state'),
  skillsSync: () => ipcRenderer.invoke('skills:sync'),
  skillsRead: (id) => ipcRenderer.invoke('skills:read', id),
  skillsCreate: (raw) => ipcRenderer.invoke('skills:create', raw),
  skillsSave: (id, raw) => ipcRenderer.invoke('skills:save', id, raw),
  skillsRename: (id, name) => ipcRenderer.invoke('skills:rename', id, name),
  skillsDelete: (id) => ipcRenderer.invoke('skills:delete', id),
  skillsInstall: (id) => ipcRenderer.invoke('skills:install', id),
  skillsOpenFolder: () => ipcRenderer.invoke('skills:openFolder'),
  skillsReveal: (id) => ipcRenderer.invoke('skills:reveal', id),
  skillsCopyToAgent: (id, agent) => ipcRenderer.invoke('skills:copyToAgent', id, agent),

  uiLang,

  agentGetState: () => ipcRenderer.invoke('agent:state'),
  agentNewSession: () => ipcRenderer.invoke('agent:new'),
  agentSelectSession: (id) => ipcRenderer.invoke('agent:select', id),
  agentDeleteSession: (id) => ipcRenderer.invoke('agent:delete', id),
  agentSend: (text) => ipcRenderer.invoke('agent:send', text),
  agentCancel: () => ipcRenderer.invoke('agent:cancel'),
  onAgentEvent: (cb): (() => void) => {
    const handler = (_e: IpcRendererEvent, event: import('@shared/agent').AgentEvent) => cb(event)
    ipcRenderer.on('agent:event', handler)
    return () => ipcRenderer.removeListener('agent:event', handler)
  },

  // ---- application menu (main owns `Menu`, the renderer owns every command it fires)
  onMenuAction: (cb): (() => void) => {
    const handler = (_e: IpcRendererEvent, id: string) => cb(id)
    ipcRenderer.on('menu:action', handler)
    return () => ipcRenderer.removeListener('menu:action', handler)
  },
  menuState: (state) => ipcRenderer.send('menu:state', state),
  projectNew: (name) => ipcRenderer.invoke('project:new', name ?? null),
  projectOpen: (path) => ipcRenderer.invoke('project:open', path),
  projectSave: () => ipcRenderer.invoke('project:save'),
  projectSaveAs: (path) => ipcRenderer.invoke('project:saveAs', path),
  quit: () => ipcRenderer.send('app:quit'),
  fullScreen: () => ipcRenderer.send('app:fullScreen'),
  reloadWindows: () => ipcRenderer.send('app:reloadWindows'),

  // ---- Help window (a second window on the same bundle; it has no store of its own)
  openHelp: (tab) => ipcRenderer.invoke('help:open', tab ?? null),
  onHelpShow: (cb): (() => void) => {
    const handler = (_e: IpcRendererEvent, t: import('@shared/api').HelpTab) => cb(t)
    ipcRenderer.on('help:show', handler)
    return () => ipcRenderer.removeListener('help:show', handler)
  },
  helpKey: (chord) => ipcRenderer.invoke('help:key', chord),

  // ---- Home window (the registry browser; opening a project hands the editor the document)
  homeList: () => ipcRenderer.invoke('home:list'),
  homeOpen: (path) => ipcRenderer.invoke('home:open', path),
  homeNew: () => ipcRenderer.invoke('home:new'),
  homeOpenDialog: () => ipcRenderer.invoke('home:openDialog'),
  homeRemove: (path) => ipcRenderer.invoke('home:remove', path),
  homeDelete: (paths) => ipcRenderer.invoke('home:delete', paths),
  homeReveal: (path) => ipcRenderer.invoke('home:reveal', path),
  homeSettings: () => ipcRenderer.invoke('home:settings'),
  onHomeShow: (cb): (() => void) => {
    const handler = () => cb()
    ipcRenderer.on('home:show', handler)
    return () => ipcRenderer.removeListener('home:show', handler)
  },
  onHomeThumbs: (cb): (() => void) => {
    const handler = () => cb()
    ipcRenderer.on('home:thumbs', handler)
    return () => ipcRenderer.removeListener('home:thumbs', handler)
  },
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  platform: process.platform
}

contextBridge.exposeInMainWorld('palmier', api)
