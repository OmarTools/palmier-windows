/**
 * Project / export / beats / multicam / generation / feedback MCP tools — port of
 * `ToolExecutor+{Projects,Export,Beats,Multicam,Generate,Feedback}.swift`.
 * (`get_transcript` / `remove_words` / `remove_silence` moved to `impl/transcript.ts`,
 * where the whisper transcription engine lives — speech-to-text ships in this build.)
 *
 * Rules of the house:
 *  - validation happens up front; every mutation runs inside ONE `store.perform(action, …)`
 *    call, so a tool call is a single undo step and a late ToolError rolls the document back;
 *  - capabilities whose backends are unreachable from this port (the AI model catalog,
 *    image/video generation, login-gated services) return honest `available:false`
 *    payloads or a ToolError pointing at `list_models` — they never invent words,
 *    beats or models.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash } from 'crypto'
import {
  ToolOutput, ToolError, ok, validateUnknownKeys,
  requireString, optString, optInt, optNumber, optBool, optEnum, reqEnum, optObject,
  store, ops, clipEnd,
  Clip, Timeline, Track, ProjectFile, MediaManifestEntry
} from '../helpers'
import { storageDir, writePackage, PROJECT_EXT } from '../../store'
import { packageHasThumbnail, scheduleThumbnailGeneration } from '../../thumbnails'
import type { HomeDeleteResult, HomeProjectEntry } from '@shared/api'
import {
  exportTimeline, getExportQueue, queuePositions, planExport,
  ExportJob, ExportRequest, FCPXML_VERSIONS, isHdrCodec
} from '../../export/exporter'
import { analyzeAudioFile } from '../../analysis/beats'
import {
  ID_PREFIXES, newId, makeClip, defaultTransform, defaultCrop,
  ClipType, Crop, MulticamGroup, MulticamMember, Transform, VideoLayout
} from '@shared/model'

// ---------------------------------------------------------------------------
// small shared helpers
// ---------------------------------------------------------------------------

/** Run a helper inside a nested-object path so its error carries the path prefix. */
function inPath<T>(pathLabel: string, fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    if (e instanceof ToolError && !e.message.startsWith(pathLabel)) throw new ToolError(`${pathLabel}: ${e.message}`)
    throw e
  }
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000

const FEEDBACK_CATEGORIES = ['missing_capability', 'wrong_result', 'confusing_ux', 'failure', 'suggestion'] as const

// ---------------------------------------------------------------------------
// paths + project registry  (~/Documents/Palmier Pro/project-registry.json)
// ---------------------------------------------------------------------------

interface RegistryEntry {
  id: string
  url: string
  createdDate: string
  lastOpenedDate: string
}

function expandTilde(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

function normalizePath(p: string): string {
  return path.normalize(path.resolve(expandTilde(p.trim())))
}

function samePath(a: string, b: string): boolean {
  const x = normalizePath(a)
  const y = normalizePath(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/** Package/file name without its extension — the human-facing project name. */
function projectNameOf(p: string): string {
  const base = path.basename(p)
  const trimmed = base.replace(/\.[^.]+$/, '')
  return trimmed || base
}

function projectIdFor(url: string): string {
  return createHash('sha1').update(url).digest('hex').slice(0, 8)
}

function registryFile(): string {
  return path.join(storageDir(), 'project-registry.json')
}

function dateToMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v
  if (typeof v === 'string') {
    const parsed = Date.parse(v)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function loadRegistry(): RegistryEntry[] {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(registryFile(), 'utf8'))
  } catch {
    return [] // missing or unreadable registry simply means "no known projects yet"
  }
  if (!Array.isArray(raw)) return []
  const now = Date.now()
  const out: RegistryEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const url = typeof row.url === 'string' && row.url ? row.url : typeof row.path === 'string' ? (row.path as string) : ''
    if (!url) continue
    const created = dateToMs(row.createdDate)
    const opened = dateToMs(row.lastOpenedDate)
    out.push({
      id: typeof row.id === 'string' && row.id ? row.id : projectIdFor(url),
      url,
      createdDate: new Date(created > 0 ? created : now).toISOString(),
      lastOpenedDate: new Date(opened > 0 ? opened : now).toISOString()
    })
  }
  return out
}

function saveRegistry(entries: RegistryEntry[]): void {
  try {
    fs.writeFileSync(registryFile(), JSON.stringify(entries, null, 2))
  } catch (e) {
    throw new ToolError(`Couldn't update the project registry: ${(e as Error).message}`)
  }
}

/** Known projects, newest first — the registry merged with this session's open project. */
function knownEntries(): RegistryEntry[] {
  const entries = loadRegistry()
  const current = store.projectPath
  if (current && !entries.some((e) => samePath(e.url, current))) {
    const now = new Date().toISOString()
    const url = normalizePath(current)
    entries.push({ id: projectIdFor(url), url, createdDate: now, lastOpenedDate: now })
  }
  return entries.sort((a, b) => dateToMs(b.lastOpenedDate) - dateToMs(a.lastOpenedDate))
}

/** Record/refresh an open or created project in the registry (sorted on read). */
function registerProject(p: string): void {
  const entries = loadRegistry()
  const url = normalizePath(p)
  const now = new Date().toISOString()
  const hit = entries.find((e) => samePath(e.url, url))
  if (hit) {
    hit.url = url
    hit.id = projectIdFor(url)
    hit.lastOpenedDate = now
  } else {
    entries.push({ id: projectIdFor(url), url, createdDate: now, lastOpenedDate: now })
  }
  saveRegistry(entries)
}

// ---------------------------------------------------------------------------
// Home window (`HomeWindowController`) — the registry as a browser in front of the editor
// ---------------------------------------------------------------------------

/** A package is a folder: reachable means its `project.json` is still in there. */
function packageAccessible(url: string): boolean {
  try {
    const dir = fs.existsSync(url) && fs.statSync(url).isDirectory() ? url : path.dirname(url)
    return fs.existsSync(path.join(dir, 'project.json'))
  } catch {
    return false
  }
}

/**
 * `ProjectRegistry.sortedEntries` as the Home grid reads it — newest first (the registry's
 * own sort), with this session's open project merged in the way `knownEntries` does even
 * when no registry row has caught up with it yet.
 *
 * `hasThumbnail` mirrors `ProjectCard.loadThumbnail` reading `thumbnailFilename` from the
 * package; packages saved before this port wrote card images get backfilled here — the
 * grid re-lists when `thumbnails` reports the bytes landed.
 */
export function homeEntries(): HomeProjectEntry[] {
  const current = store.projectPath
  return knownEntries().map((e) => {
    const dir = fs.existsSync(e.url) && fs.statSync(e.url).isDirectory() ? e.url : path.dirname(e.url)
    const accessible = packageAccessible(e.url)
    const hasThumbnail = accessible && packageHasThumbnail(dir)
    if (accessible && !hasThumbnail) scheduleThumbnailGeneration(dir)
    return {
      id: e.id,
      name: projectNameOf(e.url),
      path: e.url,
      createdDate: e.createdDate,
      lastOpenedDate: e.lastOpenedDate,
      accessible,
      hasThumbnail,
      isOpen: !!current && samePath(e.url, current)
    }
  })
}

/** `ProjectRegistry.remove` — the row leaves Recents; the package on disk is untouched. */
export function removeRegistryEntry(url: string): void {
  const target = normalizePath(url)
  saveRegistry(loadRegistry().filter((e) => !samePath(e.url, target)))
}

/** The outgoing project, freshly recorded — `showHome()` registers before it hides it. */
export function registerCurrentProject(): void {
  if (store.projectPath) registerProject(store.projectPath)
}

/**
 * `AppState.deleteProjects` — every package goes to the Recycle Bin (`shell.trashItem` is
 * Windows' `NSWorkspace.recycle`) and only then leaves the registry. A project this session
 * still has open is refused, per row: the original throws `ProjectError.openProjects(names)`
 * for the whole selection, and this reports the same fact without stranding the other cards.
 */
export async function trashProjects(urls: string[]): Promise<HomeDeleteResult> {
  const { shell } = await import('electron')
  const open = store.projectPath
  const deleted: string[] = []
  const failed: { name: string; error: string }[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const url = normalizePath(raw)
    if (seen.has(url)) continue
    seen.add(url)
    const name = projectNameOf(url)
    if (open && samePath(open, url)) {
      failed.push({ name, error: `'${name}' is open — close it before deleting it.` })
      continue
    }
    if (!fs.existsSync(url)) {
      removeRegistryEntry(url) // already gone: the card just has to leave the grid
      continue
    }
    try {
      await shell.trashItem(url)
      removeRegistryEntry(url)
      deleted.push(url)
    } catch (e) {
      failed.push({ name, error: `Couldn't move '${name}' to the Recycle Bin. ${(e as Error).message}` })
    }
  }
  return { deleted, failed }
}

// ---------------------------------------------------------------------------
// project snapshots / selectors
// ---------------------------------------------------------------------------

function projectSnapshot(status: string): Record<string, unknown> {
  const timeline = store.activeTimeline()
  const activeId = store.doc.activeTimelineId
  return {
    status,
    name: store.projectName,
    path: store.projectPath ?? '',
    fps: timeline.fps,
    resolution: `${timeline.width}x${timeline.height}`,
    mediaCount: store.manifest.entries.length,
    canGenerate: false,
    timelines: store.doc.timelines.map((t) => ({
      timelineId: t.id,
      name: t.name,
      ...(t.id === activeId ? { active: true } : {})
    })),
    openCount: store.projectPath ? 1 : 0
  }
}

interface ProjectSelector { key: 'name' | 'id' | 'path'; value: string }

/** Exactly one of name / id / path — mirrors ToolExecutor.projectSelector. */
function projectSelector(args: Record<string, unknown>, pathLabel: string): ProjectSelector | undefined {
  const supplied = (['name', 'id', 'path'] as const).filter((k) => args[k] !== undefined && args[k] !== null)
  if (supplied.length > 1) throw new ToolError(`${pathLabel}: provide only one of: name, id, path.`)
  const key = supplied[0]
  if (!key) return undefined
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new ToolError(`${pathLabel}: '${key}' must be a non-empty string.`)
  return { key, value: value.trim() }
}

function resolveProjectURL(sel: ProjectSelector): string {
  if (sel.key === 'path') return normalizePath(sel.value)
  const entries = knownEntries()
  if (sel.key === 'id') {
    const hit = entries.find((e) => e.id === sel.value)
    if (!hit) throw new ToolError(`No project with id ${sel.value}. Call manage_project with action='list' for valid ids.`)
    return hit.url
  }
  const needle = sel.value.toLowerCase()
  const matches = entries.filter((e) => projectNameOf(e.url).toLowerCase() === needle)
  if (matches.length === 1) return matches[0].url
  if (matches.length === 0) {
    const known = entries.slice(0, 15).map((e) => projectNameOf(e.url))
    throw new ToolError(
      `No project named '${sel.value}'. Known projects: ${known.join(', ')}. ` +
      "Call manage_project with action='list' for the full list."
    )
  }
  throw new ToolError(
    `${matches.length} projects are named '${sel.value}'. Pick one by path: ${matches.map((e) => e.url).join(', ')}`
  )
}

/** Persist pending edits of the outgoing project before this session rebinds. */
function saveCurrentIfDirty(): void {
  if (!store.projectPath || !store.dirty) return
  try {
    store.save()
  } catch (e) {
    throw new ToolError(`Couldn't save '${store.projectName}' — project left open. ${(e as Error).message}`)
  }
}

// ---------------------------------------------------------------------------
// manage_project
// ---------------------------------------------------------------------------

function listProjects(args: Record<string, unknown>): Record<string, unknown> {
  validateUnknownKeys(args, [], "manage_project action='list'")
  const entries = knownEntries()
  const openPath = store.projectPath
  const projects = entries.map((e) => {
    const isOpen = !!openPath && samePath(e.url, openPath)
    return {
      id: e.id,
      name: projectNameOf(e.url),
      path: e.url,
      isOpen,
      isActive: isOpen,
      // this port renders a single window: the session project is the visible one
      isVisible: isOpen,
      isAccessible: fs.existsSync(e.url)
    }
  })
  const payload: Record<string, unknown> = { openCount: openPath ? 1 : 0, projects }
  if (openPath) {
    payload.active = { name: store.projectName, path: openPath }
    payload.visible = { name: store.projectName, path: openPath }
  }
  return payload
}

function openProject(args: Record<string, unknown>): Record<string, unknown> {
  const label = "manage_project action='open'"
  validateUnknownKeys(args, ['name', 'id', 'path'], label)
  const sel = projectSelector(args, label)
  if (!sel) throw new ToolError(`${label} needs a name, an id from action='list', or a path.`)
  const url = resolveProjectURL(sel)
  if (!fs.existsSync(url)) throw new ToolError(`No project at ${url}.`)
  saveCurrentIfDirty()
  store.load(url) // throws a ToolError when the path is not a Palmier package
  registerProject(url)
  return projectSnapshot('active')
}

/**
 * Launch restore — reopen the most recently opened project so relaunching the app
 * gets you back where you were (the macOS build restores its document the same way).
 * Returns the opened path, or null when there is nothing valid to restore.
 */
export function restoreLastProject(): string | null {
  if (store.projectPath) return null
  let entries: RegistryEntry[] = []
  try {
    entries = knownEntries()
  } catch {
    return null
  }
  for (const entry of entries) {
    try {
      const dir = fs.existsSync(entry.url) && fs.statSync(entry.url).isDirectory()
        ? entry.url
        : path.dirname(entry.url)
      if (!fs.existsSync(path.join(dir, 'project.json'))) continue
      store.load(dir)
      registerProject(dir)
      return dir
    } catch {
      // a corrupt or deleted project must never stop the app from launching
    }
  }
  return null
}

function createProject(args: Record<string, unknown>): Record<string, unknown> {
  const label = "manage_project action='create'"
  validateUnknownKeys(args, ['name', 'fps', 'aspectRatio', 'quality'], label)
  if (args.name !== undefined && args.name !== null && typeof args.name !== 'string') {
    throw new ToolError(`${label}: 'name' must be a string.`)
  }
  const name = (typeof args.name === 'string' ? args.name.trim() : '') || 'Untitled Project'
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new ToolError(`${label}: invalid project name '${name}'.`)
  }
  const fps = optInt(args, 'fps')
  if (fps !== undefined && (fps < 1 || fps > 120)) throw new ToolError(`${label}: fps must be from 1 through 120.`)
  const aspectRatio = optString(args, 'aspectRatio')
  if (aspectRatio !== undefined && !/^\s*\d+(\.\d+)?\s*:\s*\d+(\.\d+)?\s*$/.test(aspectRatio)) {
    throw new ToolError(`${label}: aspectRatio must look like '16:9', '3:2', or '2.39:1'.`)
  }
  const quality = optEnum(args, 'quality', ['720p', '1080p', '2K', '4K'] as const)

  const target = normalizePath(path.join(storageDir(), `${name}.${PROJECT_EXT}`))
  if (fs.existsSync(target)) throw new ToolError(`A project named '${name}' already exists at ${target}.`)

  return createProjectAt(target, { name, fps, aspectRatio, quality })
}

/** The one body behind `manage_project action='create'` and Home's save panel. */
function createProjectAt(
  target: string,
  opts: { name: string; fps?: number; aspectRatio?: string; quality?: string; replace?: boolean }
): Record<string, unknown> {
  const { name, fps, aspectRatio, quality, replace } = opts
  if (fs.existsSync(target)) {
    if (!replace) throw new ToolError(`A project named '${name}' already exists at ${target}.`)
    // The panel already asked "replace it?", so the old package goes before the new one is
    // written — leaving it in place would keep its stale media copies inside the package.
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch (e) {
      throw new ToolError(`Couldn't replace '${name}': ${(e as Error).message}`)
    }
  }
  saveCurrentIfDirty()
  store.newProject({ name, fps, aspectRatio, quality, savePath: target })
  try {
    writePackage(target, store.doc, store.manifest)
  } catch (e) {
    throw new ToolError(`Couldn't create '${name}': ${(e as Error).message}`)
  }
  registerProject(target)
  return projectSnapshot('created')
}

/**
 * Home ▸ New Project — `AppState.createProjectInteractively`: an `NSSavePanel` whose default
 * folder is `Project.storageDirectory` and whose name is the untitled default, so the package
 * is created *at* the path the user confirmed instead of being copied there afterwards.
 * Returns the path the session now has open.
 */
export function createProjectInteractive(dest: string): string {
  let target = normalizePath(dest)
  if (!target.toLowerCase().endsWith(`.${PROJECT_EXT}`)) target += `.${PROJECT_EXT}`
  const name = projectNameOf(target)
  if (!name || name === '.' || name === '..') throw new ToolError(`Couldn't create a project at ${target}.`)
  createProjectAt(target, { name, replace: true })
  return store.projectPath ?? target
}

/**
 * `File ▸ New` — a name the Palmier folder does not have yet, so the menu can create a
 * package without asking the user to invent one (`Untitled Project`, `… 2`, …).
 */
export function uniqueProjectName(base = 'Untitled Project'): string {
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? base : `${base} ${n}`
    if (!fs.existsSync(path.join(storageDir(), `${name}.${PROJECT_EXT}`))) return name
  }
  return `${base} ${Date.now()}`
}

/**
 * `File ▸ Save As…` (`NSDocument.saveAs`) — move the live document to a new package.
 * A package is a folder, so the copy is wholesale: project-relative media keeps working
 * in the new copy. The registry is refreshed under the new path so the next launch
 * restores *this* copy rather than the one it came from. Returns the new project name.
 */
export function saveAsProject(dest: string): string {
  const target = normalizePath(dest)
  const current = store.projectPath
  saveCurrentIfDirty() // the outgoing package keeps the edits it was carrying
  try {
    if (current && !samePath(current, target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.cpSync(current, target, { recursive: true })
    } else {
      fs.mkdirSync(target, { recursive: true })
    }
    store.projectPath = target
    store.projectName = projectNameOf(target)
    store.save()
    registerProject(target)
    return store.projectName
  } catch (e) {
    throw new ToolError(`Couldn't save the project to ${target}: ${(e as Error).message}`)
  }
}

function closeProject(args: Record<string, unknown>): Record<string, unknown> {
  const label = "manage_project action='close'"
  validateUnknownKeys(args, ['name', 'id', 'path'], label)
  const sel = projectSelector(args, label)
  if (sel) {
    const url = resolveProjectURL(sel)
    if (!store.projectPath || !samePath(store.projectPath, url)) throw new ToolError(`Project at ${url} isn't open.`)
  } else if (!store.projectPath) {
    throw new ToolError('No project is open.')
  }
  const name = store.projectName
  if (store.projectPath) {
    try {
      store.save()
    } catch (e) {
      throw new ToolError(`Couldn't save '${name}' — project left open. ${(e as Error).message}`)
    }
  }
  store.newProject() // release the document; the session now targets nothing
  return { status: 'closed', name, openCount: 0 }
}

export const manageProject = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['action', 'name', 'id', 'path', 'fps', 'aspectRatio', 'quality'], 'manage_project')
  const action = reqEnum(args, 'action', ['list', 'open', 'create', 'close'] as const)
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) if (k !== 'action') rest[k] = v
  switch (action) {
    case 'list': return ok(listProjects(rest))
    case 'open': return ok(openProject(rest))
    case 'create': return ok(createProject(rest))
    default: return ok(closeProject(rest))
  }
}

// ---------------------------------------------------------------------------
// export_project
// ---------------------------------------------------------------------------

function exportExt(mode: string, codec: string): string {
  // `ExportFormat.fileExtension`: ProRes and HEVC 10-bit HDR are QuickTime (.mov).
  if (mode === 'video') return codec === 'ProRes' || isHdrCodec(codec) ? 'mov' : 'mp4'
  if (mode === 'palmier') return PROJECT_EXT
  return mode // xml | fcpxml
}

function exportLabel(mode: string, codec: string): string {
  if (mode === 'video') return codec
  if (mode === 'xml') return 'XML'
  if (mode === 'fcpxml') return 'FCPXML'
  return 'Palmier Project'
}

/** `name.ext` → `name 2.ext`, `name 3.ext`… (also avoids destinations already queued). */
function uniqueExportPath(candidate: string): string {
  const dir = path.dirname(candidate)
  const ext = path.extname(candidate)
  const base = path.basename(candidate, ext)
  const reserved = new Set(getExportQueue().listJobs().map((j) => normalizePath(j.path)))
  const taken = (p: string): boolean => fs.existsSync(p) || reserved.has(normalizePath(p))
  if (!taken(candidate)) return candidate
  for (let i = 2; i < 10000; i++) {
    const next = path.join(dir, `${base} ${i}${ext}`)
    if (!taken(next)) return next
  }
  throw new ToolError(`export_project: no free filename near ${candidate}`)
}

function resolveExportDestination(
  args: Record<string, unknown>,
  mode: string,
  codec: string,
  ext: string,
  overwrite: boolean
): string {
  const raw = optString(args, 'outputPath')
  if (raw === undefined) {
    const downloads = path.join(os.homedir(), 'Downloads')
    try {
      fs.mkdirSync(downloads, { recursive: true })
    } catch (e) {
      throw new ToolError(`export_project: Downloads folder not found (${(e as Error).message})`)
    }
    const base = store.projectName || 'Untitled Project'
    return uniqueExportPath(path.join(downloads, `${base}.${ext}`))
  }

  const trimmed = raw.trim()
  if (!path.isAbsolute(expandTilde(trimmed))) throw new ToolError('export_project: outputPath must be absolute')
  const expanded = normalizePath(trimmed)
  const rawExt = path.extname(expanded).replace(/^\./, '').toLowerCase()
  let target = expanded
  if (!rawExt) {
    target = `${expanded}.${ext}`
  } else if (rawExt !== ext) {
    throw new ToolError(`export_project: ${exportLabel(mode, codec)} exports must use .${ext}`)
  }

  if (fs.existsSync(target) && fs.statSync(target).isDirectory() && mode !== 'palmier') {
    throw new ToolError('export_project: outputPath must include a filename')
  }
  const dir = path.dirname(target)
  let parentIsDir = false
  try {
    parentIsDir = fs.existsSync(dir) && fs.statSync(dir).isDirectory()
  } catch {
    parentIsDir = false
  }
  if (!parentIsDir) throw new ToolError('export_project: output directory does not exist')
  if (fs.existsSync(target) && !overwrite) throw new ToolError('export_project: output file already exists')
  return target
}

/** XMEML/FCPXML can't carry empty or missing nested timelines — say so up front. */
function nestExportWarnings(timeline: Timeline): string[] {
  let dropped = 0
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.sourceClipType !== 'sequence' || clip.mediaType === 'audio') continue
      const child = store.timelineById(clip.mediaRef)
      if (!child || ops.timelineEnd(child) === 0) dropped++
    }
  }
  if (!dropped) return []
  return [
    `${dropped} nested timeline ${dropped === 1 ? 'clip was' : 'clips were'} skipped because the source timeline is empty or missing.`
  ]
}

/**
 * `exportTimeline()` enqueues synchronously (its body awaits nothing), so the job it just
 * created is already the newest entry when the call returns.
 */
function enqueueExport(request: ExportRequest): ExportJob {
  const pending = exportTimeline(request)
  pending.catch(() => undefined) // a rejection means no job was recorded — surfaced below
  const job = getExportQueue().listJobs()[0]
  if (!job) throw new ToolError('export_project: the export could not be queued.')
  return job
}

/** 1-based position among the jobs still waiting in FIFO order (1 when already running). */
function queuePositionOf(jobId: string): number {
  const pending = getExportQueue()
    .listJobs()
    .filter((j) => j.status === 'waiting' || j.status === 'queued')
    .reverse() // listJobs is newest-first; the queue runs oldest-first
  const index = pending.findIndex((j) => j.jobId === jobId)
  return index >= 0 ? index + 1 : 1
}

export const exportProject = async (args: Record<string, unknown>, ctx?: { source?: string }): Promise<ToolOutput> => {
  validateUnknownKeys(
    args,
    ['mode', 'codec', 'resolution', 'outputPath', 'overwrite', 'fcpxmlTarget', 'fcpxmlVersion', 'timelineId', 'dryRun', 'wait', 'timeoutMs', 'range'],
    'export_project',
  )
  const mode = optEnum(args, 'mode', ['video', 'xml', 'fcpxml', 'palmier'] as const) ?? 'video'
  const codec = optEnum(args, 'codec', ['H.264', 'H.265', 'ProRes', 'HEVC 10-bit HDR'] as const)
  const resolution = optEnum(args, 'resolution', ['720p', '1080p', '2K', '4K', 'Match Timeline'] as const)
  if (mode !== 'video') {
    if (codec !== undefined) throw new ToolError('export_project: codec only applies to video mode (expected one of: H.264, H.265, ProRes, HEVC 10-bit HDR)')
    if (resolution !== undefined) throw new ToolError('export_project: resolution only applies to video mode')
  }
  const overwrite = optBool(args, 'overwrite') ?? true
  const dryRun = optBool(args, 'dryRun') ?? false
  const wait = optBool(args, 'wait') ?? false
  const timeoutMs = optInt(args, 'timeoutMs')
  if (timeoutMs !== undefined && !wait) throw new ToolError('export_project: timeoutMs only applies together with wait:true')
  const rangeArg = optObject(args, 'range')
  let rangeStartFrame: number | undefined
  let rangeEndFrame: number | undefined
  if (rangeArg !== undefined) {
    if (mode !== 'video') throw new ToolError('export_project: range only applies to video mode')
    rangeStartFrame = optInt(rangeArg, 'startFrame') ?? 0
    rangeEndFrame = optInt(rangeArg, 'endFrame')
    if (!Number.isFinite(rangeStartFrame) || rangeStartFrame < 0) {
      throw new ToolError('export_project: range.startFrame must be a frame ≥ 0 (project frames, not seconds)')
    }
    if (rangeEndFrame === undefined) throw new ToolError('export_project: range.endFrame is required (project frames)')
    if (rangeEndFrame <= rangeStartFrame) throw new ToolError('export_project: range.endFrame must be after range.startFrame')
  }
  const fcpxmlTarget = optEnum(args, 'fcpxmlTarget', ['resolve', 'fcp'] as const)
  // `FCPXMLVersion` - the allow-list Resolve/FCP gate import on; 1.10 is the broadest.
  const fcpxmlVersion = optEnum(args, 'fcpxmlVersion', FCPXML_VERSIONS)
  if (fcpxmlVersion !== undefined && mode !== 'fcpxml') {
    throw new ToolError(
      `export_project: fcpxmlVersion only applies to fcpxml mode (expected one of: ${FCPXML_VERSIONS.join(', ')})`
    )
  }
  const timelineIdArg = optString(args, 'timelineId')

  let timeline: Timeline
  if (timelineIdArg !== undefined) {
    if (mode === 'palmier') {
      throw new ToolError("export_project: timelineId doesn't apply to palmier mode — the package carries every timeline")
    }
    const found = store.timelineById(timelineIdArg)
    if (!found) throw new ToolError(`export_project: no timeline with id '${timelineIdArg}'. get_timeline lists the project's timelines.`)
    timeline = found
  } else {
    timeline = store.activeTimeline()
  }

  const codecName = codec ?? 'H.264'
  const ext = exportExt(mode, codecName)
  const outputPath = resolveExportDestination(args, mode, codecName, ext, overwrite)
  if (mode === 'video' && ops.timelineEnd(timeline) <= 0) throw new ToolError('export_project: timeline is empty')
  if (rangeStartFrame !== undefined && rangeStartFrame >= ops.timelineEnd(timeline)) {
    throw new ToolError(`export_project: range.startFrame ${rangeStartFrame} is past the timeline end (${ops.timelineEnd(timeline)} frames)`)
  }

  const request: ExportRequest = {
    doc: structuredClone(store.doc),
    manifest: structuredClone(store.manifest),
    outputPath,
    filename: path.basename(outputPath),
    mode,
    // The in-app Export sheet reaches us through the renderer's `tool:invoke`;
    // MCP and the in-app agent arrive here directly. Only `.agent` posts a notification.
    source: ctx?.source === 'manual' ? 'manual' : 'agent',
    ...(mode === 'video' ? { codec: codecName, resolution: resolution ?? 'Match Timeline' } : {}),
    overwrite,
    fcpxmlTarget: fcpxmlTarget ?? 'resolve',
    ...(mode === 'fcpxml' ? { fcpxmlVersion: fcpxmlVersion ?? '1.10' } : {}),
    timelineId: timeline.id,
    ...(store.projectPath ? { projectPath: store.projectPath } : {}),
    ...(rangeStartFrame !== undefined ? { rangeStartFrame, rangeEndFrame } : {}),
  }

  // Pre-flight: build the ffmpeg graph NOW, without rendering, so every
  // approximation the export would make (skipped text animation, frozen
  // keyframes, …) is visible BEFORE a long encode starts. `dryRun` stops
  // here; a real submit carries the same list in its response.
  const plan = mode === 'video' ? await planExport(request) : null

  const warnings = mode === 'xml' || mode === 'fcpxml' ? nestExportWarnings(timeline) : []
  if (plan) warnings.push(...plan.warnings)

  if (dryRun) {
    return ok({
      status: 'planned',
      mode,
      path: outputPath,
      ...(plan
        ? {
            durationFrames: plan.durationFrames,
            durationSeconds: plan.durationSeconds,
            fps: plan.fps,
            outputSize: { width: plan.width, height: plan.height },
            graphChars: plan.graphChars,
          }
        : {}),
      ...(warnings.length ? { warnings } : {}),
      note: warnings.length
        ? 'warnings lists exactly what the render would report — nothing has been rendered.'
        : 'No approximations detected. Nothing has been rendered.',
    })
  }

  const job = enqueueExport(request)

  const durationFrames = plan ? plan.durationFrames : ops.timelineEnd(timeline)
  const base: Record<string, unknown> = {
    status: job.status !== 'queued' ? 'started' : 'queued',
    jobId: job.jobId,
    queuePosition: queuePositionOf(job.jobId),
    mode,
    path: outputPath,
    note: 'The export is available in the Export dialog.',
    ...(warnings.length ? { warnings } : {})
  }
  if (mode !== 'palmier') {
    base.format = mode === 'video' ? codecName : mode === 'xml' ? 'XML' : 'FCPXML'
    base.timeline = timeline.name
    base.durationFrames = durationFrames
    base.durationSeconds = durationFrames / Math.max(1, timeline.fps)
    base.fps = timeline.fps
    if (rangeStartFrame !== undefined) base.range = { startFrame: rangeStartFrame, endFrame: rangeEndFrame }
  }

  if (wait) {
    const limit = timeoutMs ?? 600_000
    const t0 = Date.now()
    let snapshot: ExportJob | undefined
    for (;;) {
      snapshot = getExportQueue().listJobs().find((j) => j.jobId === job.jobId)
      if (!snapshot || snapshot.status === 'completed' || snapshot.status === 'failed' || snapshot.status === 'canceled') break
      if (Date.now() - t0 > limit) break
      await new Promise((r) => setTimeout(r, 250))
    }
    if (!snapshot) throw new ToolError(`export_project: job ${job.jobId} disappeared from the queue`)
    const done = snapshot.status === 'completed' || snapshot.status === 'failed' || snapshot.status === 'canceled'
    return ok({
      ...base,
      status: snapshot.status,
      ...(snapshot.status === 'completed'
        ? {
            path: snapshot.path,
            ...(snapshot.outputSize ? { outputSize: snapshot.outputSize } : {}),
            ...(snapshot.warnings.length ? { warnings: snapshot.warnings } : {}),
          }
        : {}),
      ...(snapshot.status === 'failed' ? { error: snapshot.error ?? 'export failed' } : {}),
      ...(done
        ? { waitedMs: Date.now() - t0 }
        : { note: `wait timed out after ${limit} ms — the job is still ${snapshot.status}; poll manage_exports or raise timeoutMs.` }),
    })
  }
  return ok(base)
}

// ---------------------------------------------------------------------------
// manage_exports
// ---------------------------------------------------------------------------

const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'canceled'])

export const manageExports = (args: Record<string, unknown>): ToolOutput => {
  const action = reqEnum(args, 'action', ['list', 'cancel'] as const)
  const queue = getExportQueue()

  if (action === 'list') {
    if (args.jobId !== undefined) throw new ToolError("manage_exports: jobId only applies to cancel")
    validateUnknownKeys(args, ['action'], 'manage_exports')
    const all = queue.listJobs() // newest first
    const position = queuePositions(all)

    const exports = all.map((job) => {
      const row: Record<string, unknown> = {
        jobId: job.jobId,
        filename: job.filename,
        path: job.path,
        status: job.status,
        progress: Math.round(job.progress * 100)
      }
      const at = position.get(job.jobId)
      if (at !== undefined) row.queuePosition = at
      if (job.error) row.error = job.error
      if (job.warnings.length) row.warnings = job.warnings
      return row
    })
    return ok({ exports })
  }

  validateUnknownKeys(args, ['action', 'jobId'], 'manage_exports')
  const jobId = optString(args, 'jobId')
  if (!jobId) throw new ToolError("manage_exports: cancel requires a jobId — action='list' shows them.")
  const job = queue.getJob(jobId)
  if (!job) throw new ToolError("manage_exports: export not found. action='list' shows this session's exports.")

  let status: string
  let cancellationRequested: boolean
  if (job.status === 'waiting' || job.status === 'queued') {
    cancellationRequested = queue.cancelJob(jobId)
    status = cancellationRequested ? 'removed' : job.status
  } else if (job.status === 'preparing' || job.status === 'exporting') {
    cancellationRequested = queue.cancelJob(jobId)
    status = cancellationRequested ? 'canceling' : job.status
  } else if (job.status === 'canceling') {
    status = 'canceling'
    cancellationRequested = true
  } else {
    status = job.status
    cancellationRequested = false
  }
  return ok({ jobId, filename: job.filename, status, cancellationRequested })
}

// ---------------------------------------------------------------------------
// analysis family — detect_beats (transcription tools live in impl/transcript.ts)
// ---------------------------------------------------------------------------

/**
 * Shared `[startFrame, endFrame)` window rule (mirrors `ToolExecutor.frameWindow`):
 * a zero `endFrame` means "no explicit end", and no window at all means "everything".
 */
function frameWindow(
  args: Record<string, unknown>,
  pathLabel: string
): { start: number; end: number } | undefined {
  const rawStart = optInt(args, 'startFrame')
  const rawEndValue = optInt(args, 'endFrame')
  const rawEnd = rawEndValue === 0 ? undefined : rawEndValue
  if (rawEnd === undefined && (rawStart === undefined || rawStart === 0)) return undefined
  const start = rawStart ?? 0
  const end = rawEnd ?? Number.MAX_SAFE_INTEGER
  if (start >= end) {
    throw new ToolError(`${pathLabel}: Invalid window [${start}, ${end}): startFrame must be less than endFrame`)
  }
  return { start, end }
}

export const detectBeats = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  validateUnknownKeys(args, ['mediaRef', 'startSeconds', 'endSeconds'], 'detect_beats')
  const mediaRef = requireString(args, 'mediaRef')
  const asset = entryOf(mediaRef)
  if (!asset) throw new ToolError(`detect_beats: unknown mediaRef ${mediaRef}. get_media lists asset ids.`)
  const hasAudio = asset.type === 'audio' || (asset.type === 'video' && asset.hasAudio !== false)
  if (!hasAudio) {
    const detail = asset.type === 'video' ? ' with no audio track' : ''
    throw new ToolError(`detect_beats needs audio: ${mediaRef} is ${asset.type}${detail}.`)
  }
  const start = optNumber(args, 'startSeconds')
  const end = optNumber(args, 'endSeconds')
  let range: { lo: number; hi: number } | null = null
  if (start !== undefined || end !== undefined) {
    const lo = Math.max(start ?? 0, 0)
    const hi = Math.min(end ?? asset.duration, asset.duration)
    if (!(lo < hi)) {
      throw new ToolError(`detect_beats: invalid time range [${lo}, ${hi}] for media of duration ${asset.duration}s`)
    }
    range = { lo, hi }
  }

  const file = store.resolveSource(asset)
  if (!fs.existsSync(file)) throw new ToolError(`Media file not on disk: ${path.basename(file)}`)

  const analysis = await analyzeAudioFile(file)
  const r2 = (t: number): number => Math.round(t * 100) / 100
  const r1 = (t: number): number => Math.round(t * 10) / 10
  const window = (times: number[]): number[] =>
    range ? times.filter((t) => t >= range!.lo && t <= range!.hi) : times

  if (!analysis.beats.length && !analysis.downbeats.length) {
    return ok({ beats: [], note: 'No beats found — the audio may lack rhythmic content.' })
  }

  const beats = window(analysis.beats)
  const downbeats = window(analysis.downbeats)
  if (range && !beats.length && !downbeats.length) {
    return ok({
      beats: [],
      note: 'No beats in the requested window; the track has beats elsewhere — widen or drop startSeconds/endSeconds.'
    })
  }

  const out: Record<string, unknown> = {
    mediaRef,
    units: 'source seconds — multiply by fps for frame values',
    beats: beats.map(r2)
  }
  if (downbeats.length) out.downbeats = downbeats.map(r2)
  let bpm = analysis.bpm
  if (range) {
    // Recompute over the window: span-based mean (matches BeatDetector's
    // estimateBPM over a beat subset far better than a short-gap median).
    bpm = beats.length >= 3 && beats[beats.length - 1] > beats[0]
      ? (60 * (beats.length - 1)) / (beats[beats.length - 1] - beats[0])
      : 0
  }
  if (bpm > 0) out.bpm = r1(bpm)
  return ok(out)
}

// ---------------------------------------------------------------------------
// multicam — shared vocabulary
// ---------------------------------------------------------------------------

interface ClipRow {
  clipId: string
  trackId: string
  trackIndex: number
  type: ClipType
  mediaRef: string
  startFrame: number
  endFrame: number
  durationFrames: number
  multicamGroupId?: string
}

function entryOf(ref: string): MediaManifestEntry | undefined {
  return store.manifest.entries.find((e) => e.id === ref)
}

function sourceFramesConsumed(clip: Clip): number {
  return Math.round(clip.durationFrames * clip.speed)
}

function trackLabel(track: Track, index: number): string {
  return track.name ?? (track.type === 'audio' ? `A${index + 1}` : `V${index + 1}`)
}

function rowAt(timeline: Timeline, trackIndex: number, clip: Clip): ClipRow {
  const row: ClipRow = {
    clipId: clip.id,
    trackId: timeline.tracks[trackIndex].id,
    trackIndex,
    type: clip.mediaType,
    mediaRef: clip.mediaRef,
    startFrame: clip.startFrame,
    endFrame: clipEnd(clip),
    durationFrames: clip.durationFrames
  }
  if (clip.multicamGroupId) row.multicamGroupId = clip.multicamGroupId
  return row
}

function rowsFor(timeline: Timeline, clipIds: string[]): ClipRow[] {
  const out: ClipRow[] = []
  const seen = new Set<string>()
  for (const id of clipIds) {
    if (seen.has(id)) continue
    seen.add(id)
    for (let i = 0; i < timeline.tracks.length; i++) {
      const clip = timeline.tracks[i].clips.find((c) => c.id === id)
      if (clip) {
        out.push(rowAt(timeline, i, clip))
        break
      }
    }
  }
  out.sort((a, b) => a.trackIndex - b.trackIndex || a.startFrame - b.startFrame)
  return out
}

function createdTrackRows(timeline: Timeline, trackIdsBefore: Set<string>): Record<string, unknown>[] {
  return timeline.tracks
    .filter((t) => !trackIdsBefore.has(t.id))
    .map((t) => {
      const index = timeline.tracks.indexOf(t)
      return { trackId: t.id, index, label: trackLabel(t, index), type: t.type }
    })
}

/** Cheap per-clip fingerprint so a switch that keeps placement still counts as a change. */
function fingerprint(clip: Clip, trackIndex: number, trackId: string): string {
  return [
    trackIndex, trackId, clip.startFrame, clip.durationFrames, clip.mediaRef,
    clip.trimStartFrame, clip.trimEndFrame, clip.opacity,
    clip.transform.centerX, clip.transform.centerY, clip.transform.width, clip.transform.height,
    clip.transform.rotation, clip.crop.left, clip.crop.top, clip.crop.right, clip.crop.bottom,
    clip.multicamGroupId ?? ''
  ].join('|')
}

function fingerprintMap(timeline: Timeline): Map<string, string> {
  const out = new Map<string, string>()
  timeline.tracks.forEach((track, i) => {
    for (const clip of track.clips) out.set(clip.id, fingerprint(clip, i, track.id))
  })
  return out
}

interface TimelineDelta {
  changed: string[]
  removed: string[]
  createdTracks: Record<string, unknown>[]
  trackListChanged: boolean
}

function deltaBetween(
  timeline: Timeline,
  before: Map<string, string>,
  trackIdsBefore: string[]
): TimelineDelta {
  const after = fingerprintMap(timeline)
  const changed: string[] = []
  const removed: string[] = []
  for (const [id, fp] of after) if (before.get(id) !== fp) changed.push(id)
  for (const id of before.keys()) if (!after.has(id)) removed.push(id)
  const afterTrackIds = new Set(timeline.tracks.map((t) => t.id))
  const trackListChanged = trackIdsBefore.some((id) => !afterTrackIds.has(id)) ||
    timeline.tracks.some((t, i) => trackIdsBefore[i] !== t.id)
  return {
    changed,
    removed: removed.sort(),
    createdTracks: createdTrackRows(timeline, new Set(trackIdsBefore)),
    trackListChanged
  }
}

// ---------------------------------------------------------------------------
// multicam — group metadata helpers
// ---------------------------------------------------------------------------

function allGroups(): MulticamGroup[] {
  return store.doc.multicamGroups ?? []
}

function ensureGroups(): MulticamGroup[] {
  if (!store.doc.multicamGroups) store.doc.multicamGroups = []
  return store.doc.multicamGroups
}

function groupById(id: string): MulticamGroup | undefined {
  return allGroups().find((g) => g.id === id)
}

function locateGroupId(args: Record<string, unknown>): string {
  const groupId = optString(args, 'groupId')
  if (groupId !== undefined) {
    if (!groupById(groupId)) {
      throw new ToolError(`No multicam group '${groupId}'. manage_multicam create returns the id.`)
    }
    return groupId
  }
  const clipId = optString(args, 'clipId')
  if (clipId !== undefined) {
    const hit = ops.findClip(store.activeTimeline(), clipId)
    const gid = hit?.clip.multicamGroupId
    if (!hit || !gid) throw new ToolError(`Clip '${clipId}' is not part of a multicam group.`)
    if (!groupById(gid)) {
      throw new ToolError(`No multicam group '${gid}'. manage_multicam create returns the id.`)
    }
    return gid
  }
  throw new ToolError('Pass groupId or clipId.')
}

function memberRow(m: MulticamMember, masterMemberId: string): Record<string, unknown> {
  const row: Record<string, unknown> = {
    angleLabel: m.angleLabel,
    kind: m.kind,
    mediaRef: m.mediaRef,
    offsetSeconds: r3(m.sync.offsetSeconds),
    confidence: r3(m.sync.confidence)
  }
  if (m.id === masterMemberId) row.master = true
  if (m.sync.locked) row.pinned = true
  if (!(m.sync.confidence > 0) && !m.sync.locked) row.unsynced = true
  return row
}

function memberRows(group: MulticamGroup): Record<string, unknown>[] {
  return group.members.map((m) => memberRow(m, group.masterMemberId))
}

/** `sync.confidence > 0 || sync.locked` — mirrors `MulticamSource.Member.usable`. */
function isUsable(m: MulticamMember): boolean {
  return m.sync.confidence > 0 || m.sync.locked
}

function uniqueAngleLabel(raw: string, used: Set<string>): string {
  let base = ''
  let pendingDash = false
  for (const ch of raw.toLowerCase()) {
    const alnum = /[\p{L}\p{N}]/u.test(ch)
    if (alnum) {
      base += ch
      pendingDash = false
    } else if (!pendingDash) {
      base += '-'
      pendingDash = true
    }
  }
  base = base.replace(/^-+/, '').replace(/-+$/, '')
  if (!base) base = 'angle'
  let label = base
  let n = 2
  while (used.has(label)) {
    label = `${base}-${n}`
    n++
  }
  used.add(label)
  return label
}

function uniqueGroupName(): string {
  const taken = new Set(allGroups().map((g) => g.name))
  let n = 1
  while (taken.has(`Multicam ${n}`)) n++
  return `Multicam ${n}`
}

function resolveAngle(label: string, group: MulticamGroup): MulticamMember {
  const wanted = label.toLowerCase()
  const member = group.members.find((m) => m.angleLabel.toLowerCase() === wanted)
  const angles = group.members.filter((m) => m.kind !== 'mic')
  if (!member || member.kind === 'mic') {
    throw new ToolError(`Unknown angle '${label}'. Angles: ${angles.map((m) => m.angleLabel).join(', ')}.`)
  }
  return member
}

function groupClipsOn(timeline: Timeline, groupId: string): Clip[] {
  const out: Clip[] = []
  for (const track of timeline.tracks) {
    for (const clip of track.clips) if (clip.multicamGroupId === groupId) out.push(clip)
  }
  return out
}

function isProgramFragment(clip: Clip, groupId: string): boolean {
  return clip.multicamGroupId === groupId && clip.mediaType !== 'audio'
}

/** Bottom-most (highest index) video track carrying a group fragment overlapping [lo, hi). */
function programTrackAt(timeline: Timeline, groupId: string, lo: number, hi: number): { index: number; track: Track } | null {
  let found: { index: number; track: Track } | null = null
  timeline.tracks.forEach((track, index) => {
    if (track.type !== 'video') return
    if (track.clips.some((c) => isProgramFragment(c, groupId) && c.startFrame < hi && clipEnd(c) > lo)) {
      found = { index, track }
    }
  })
  return found
}

function trackIndexesOf(timeline: Timeline, groupId: string): number[] {
  const out = new Set<number>()
  timeline.tracks.forEach((track, i) => {
    if (track.clips.some((c) => c.multicamGroupId === groupId)) out.add(i)
  })
  return [...out].sort((a, b) => a - b)
}

/** Run-length `[angleLabel, startFrame, endFrame)` rows over the program track. */
function programRows(
  timeline: Timeline,
  group: MulticamGroup,
  window?: { start: number; end: number }
): unknown[][] {
  let best = -1
  timeline.tracks.forEach((track, i) => {
    if (track.type === 'video' && track.clips.some((c) => isProgramFragment(c, group.id))) best = i
  })
  if (best === -1) return []
  const clips = timeline.tracks[best].clips
    .filter((c) => isProgramFragment(c, group.id))
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame)

  const rows: unknown[][] = []
  for (const clip of clips) {
    let lo = clip.startFrame
    let hi = clipEnd(clip)
    if (window) {
      lo = Math.max(lo, window.start)
      hi = Math.min(hi, window.end)
    }
    if (hi <= lo) continue
    const label = group.members.find((m) => m.mediaRef === clip.mediaRef)?.angleLabel ?? ''
    const last = rows.length ? rows[rows.length - 1] : null
    if (last && last[0] === label && last[2] === lo) last[2] = hi
    else rows.push([label, lo, hi])
  }
  return rows
}

// ---------------------------------------------------------------------------
// multicam — geometry (mirrors EditorViewModel.fitTransform / layoutPlacement)
// ---------------------------------------------------------------------------

function sourceDims(clip: Clip): { width: number; height: number } | undefined {
  const entry = entryOf(clip.mediaRef)
  if (entry && (entry.sourceWidth ?? 0) > 0 && (entry.sourceHeight ?? 0) > 0) {
    return { width: entry.sourceWidth as number, height: entry.sourceHeight as number }
  }
  if (clip.sourceClipType === 'sequence') {
    const child = store.timelineById(clip.mediaRef)
    if (child && child.width > 0 && child.height > 0) return { width: child.width, height: child.height }
  }
  return undefined
}

/** Letterbox-fit transform — how the app frames a freshly placed clip. */
function fitTransformFor(clip: Clip, timeline: Timeline): Transform {
  const t = defaultTransform()
  const dims = sourceDims(clip)
  if (!dims || timeline.width <= 0 || timeline.height <= 0) return t
  const relative = (dims.width / dims.height) / (timeline.width / timeline.height)
  if (!Number.isFinite(relative) || relative <= 0 || Math.abs(relative - 1) < 0.01) return t
  if (relative > 1) {
    t.width = 1
    t.height = 1 / relative
  } else {
    t.width = relative
    t.height = 1
  }
  return t
}

function transformsEqual(a: Transform, b: Transform): boolean {
  return a.centerX === b.centerX && a.centerY === b.centerY && a.width === b.width && a.height === b.height &&
    a.rotation === b.rotation && a.rotationX === b.rotationX && a.rotationY === b.rotationY &&
    a.flipHorizontal === b.flipHorizontal && a.flipVertical === b.flipVertical
}

function cropsEqual(a: Crop, b: Crop): boolean {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom
}

const isDefaultCrop = (c: Crop): boolean => cropsEqual(c, defaultCrop())

/** Cover-crop so the source aspect fills `target` pixel aspect without stretching. */
function cropFittingAspect(
  timeline: Timeline,
  clip: Clip,
  target: number,
  anchorX = 0.5,
  anchorY = 0.5
): Crop {
  const dims = sourceDims(clip)
  if (!dims || !(target > 0)) return defaultCrop()
  const sourceAspect = dims.width / dims.height
  if (Math.abs(sourceAspect - target) < 0.0001) return defaultCrop()
  const ax = Math.min(1, Math.max(0, anchorX))
  const ay = Math.min(1, Math.max(0, anchorY))
  if (sourceAspect > target) {
    const total = 1 - target / sourceAspect
    const left = total * ax
    return { left, top: 0, right: total - left, bottom: 0 }
  }
  const total = 1 - sourceAspect / target
  const top = total * ay
  return { left: 0, top, right: 0, bottom: total - top }
}

function transformTopLeft(x: number, y: number, w: number, h: number): Transform {
  const t = defaultTransform()
  t.centerX = x + w / 2
  t.centerY = y + h / 2
  t.width = w
  t.height = h
  return t
}

/** Fill-mode placement of a clip inside a normalized layout slot (never letterboxes). */
function layoutPlacement(
  timeline: Timeline,
  clip: Clip,
  rect: ops.LayoutSlotRect
): { transform: Transform; crop: Crop } {
  const anchorX = 0.5
  const anchorY = 0.5
  const canvasAspect = timeline.width / Math.max(1, timeline.height)
  const slotPixelAspect = rect.h > 0 ? (rect.w / rect.h) * canvasAspect : canvasAspect
  const crop = cropFittingAspect(timeline, clip, slotPixelAspect, anchorX, anchorY)
  const vw = Math.max(0, 1 - crop.left - crop.right)
  const vh = Math.max(0, 1 - crop.top - crop.bottom)
  if (!(vw > 0) || !(vh > 0)) return { transform: transformTopLeft(rect.x, rect.y, rect.w, rect.h), crop }
  const w = rect.w / vw
  const h = rect.h / vh
  return { transform: transformTopLeft(rect.x - crop.left * w, rect.y - crop.top * h, w, h), crop }
}

function createLabeledTrack(timeline: Timeline, index: number, type: ClipType): Track {
  const label = ops.autoTrackLabel(timeline, type)
  const track = ops.createTrackAt(timeline, index, type)
  track.name = label
  return track
}

// ---------------------------------------------------------------------------
// multicam — clip surgery
// ---------------------------------------------------------------------------

function trimFrameAt(member: MulticamMember, groupFrame: number, fps: number): number {
  return Math.round((groupFrame / fps - member.sync.offsetSeconds) * fps)
}

function anchorFrameOf(member: MulticamMember, clip: Clip, fps: number): number {
  return clip.startFrame - clip.trimStartFrame - Math.round(member.sync.offsetSeconds * fps)
}

function coverageOf(member: MulticamMember, durationSeconds: number, fps: number): { lo: number; hi: number } {
  const lo = Math.round(member.sync.offsetSeconds * fps)
  const hi = Math.round((member.sync.offsetSeconds + durationSeconds) * fps)
  return { lo, hi: Math.max(lo, hi) }
}

/** Build a group-stamped clip covering a group-clock range. */
function makeMemberClip(options: {
  member: MulticamMember
  range: { lo: number; hi: number }
  mediaType: ClipType
  groupId: string
  groupOrigin: number
  fps: number
  durationSeconds?: number
  timeline: Timeline
}): Clip | undefined {
  const { member, range, mediaType, groupId, groupOrigin, fps, timeline } = options
  const start = groupOrigin + range.lo
  const lo = Math.max(0, start)
  const hi = groupOrigin + range.hi
  if (!(hi > lo)) return undefined
  const headCut = lo - start
  const entry = entryOf(member.mediaRef)
  const clip = makeClip({
    id: newId(ID_PREFIXES.clip),
    mediaRef: member.mediaRef,
    startFrame: lo,
    durationFrames: hi - lo,
    mediaType,
    sourceClipType: entry?.type ?? mediaType,
    multicamGroupId: groupId,
    trimStartFrame: trimFrameAt(member, range.lo, fps) + headCut
  })
  if (options.durationSeconds !== undefined) {
    const sourceLen = Math.round(options.durationSeconds * fps)
    clip.trimEndFrame = Math.max(0, sourceLen - clip.trimStartFrame - sourceFramesConsumed(clip))
  }
  if (mediaType === 'video') clip.transform = fitTransformFor(clip, timeline)
  return clip
}

function splitGroupClip(track: Track, at: number, groupId: string): boolean {
  const index = track.clips.findIndex(
    (c) => at > c.startFrame && at < clipEnd(c) && c.multicamGroupId === groupId
  )
  if (index === -1) return false
  const pair = ops.splitClip(track.clips[index], at)
  if (!pair) return false
  track.clips[index] = pair[0]
  track.clips.splice(index + 1, 0, pair[1])
  return true
}

/** Remove/trim every group clip on the tracks above the program inside [lo, hi). */
function clearOverlays(
  timeline: Timeline,
  programIndex: number,
  lo: number,
  hi: number,
  groupId: string
): number {
  let removed = 0
  for (let i = 0; i < programIndex; i++) {
    const track = timeline.tracks[i]
    splitGroupClip(track, lo, groupId)
    splitGroupClip(track, hi, groupId)
    const before = track.clips.length
    track.clips = track.clips.filter(
      (c) => !(c.multicamGroupId === groupId && c.startFrame >= lo && clipEnd(c) <= hi)
    )
    removed += before - track.clips.length
    ops.sortClips(track)
  }
  return removed
}

function rewriteTo(clip: Clip, target: MulticamMember, group: MulticamGroup, durations: Map<string, number>, fps: number): void {
  if (clip.mediaRef === target.mediaRef) return
  const current = group.members.find((m) => m.mediaRef === clip.mediaRef)
  if (!current) return
  const delta = Math.round((current.sync.offsetSeconds - target.sync.offsetSeconds) * fps)
  clip.mediaRef = target.mediaRef
  clip.trimStartFrame += delta
  const duration = durations.get(target.mediaRef)
  if (duration !== undefined) {
    const sourceLen = Math.round(duration * fps)
    clip.trimEndFrame = Math.max(0, sourceLen - clip.trimStartFrame - sourceFramesConsumed(clip))
  } else {
    clip.trimEndFrame = 0
  }
}

function hasKeyframes(clip: Clip): boolean {
  return Boolean(
    clip.opacityTrack?.keyframes.length || clip.positionTrack?.keyframes.length ||
    clip.scaleTrack?.keyframes.length || clip.rotationTrack?.keyframes.length ||
    clip.cropTrack?.keyframes.length || clip.volumeTrack?.keyframes.length
  )
}

function isThroughEdit(a: Clip, b: Clip): boolean {
  return a.mediaRef === b.mediaRef &&
    a.mediaType === b.mediaType &&
    a.multicamGroupId === b.multicamGroupId &&
    b.startFrame === clipEnd(a) &&
    b.trimStartFrame === a.trimStartFrame + sourceFramesConsumed(a) &&
    a.speed === b.speed &&
    a.volume === b.volume &&
    a.opacity === b.opacity &&
    transformsEqual(a.transform, b.transform) &&
    cropsEqual(a.crop, b.crop) &&
    a.edgeRounding === b.edgeRounding &&
    a.edgeSoftness === b.edgeSoftness &&
    JSON.stringify(a.effects ?? null) === JSON.stringify(b.effects ?? null) &&
    (a.blendMode ?? 'normal') === (b.blendMode ?? 'normal') &&
    a.fadeOutFrames === 0 && b.fadeInFrames === 0 &&
    !hasKeyframes(a) && !hasKeyframes(b)
}

/** Merge adjacent group clips that became a through edit inside `ranges`. */
function joinThroughEdits(track: Track, ranges: { lo: number; hi: number }[], groupId: string): number {
  if (!ranges.length) return 0
  ops.sortClips(track)
  let merged = 0
  let i = 0
  while (i + 1 < track.clips.length) {
    const a = track.clips[i]
    const b = track.clips[i + 1]
    const seam = clipEnd(a)
    const inRange = ranges.some((r) => r.lo <= seam && seam <= r.hi)
    if (a.multicamGroupId === groupId && inRange && isThroughEdit(a, b)) {
      a.durationFrames += b.durationFrames
      a.trimEndFrame = b.trimEndFrame
      a.fadeOutFrames = b.fadeOutFrames
      track.clips.splice(i + 1, 1)
      merged++
    } else {
      i++
    }
  }
  return merged
}

// ---------------------------------------------------------------------------
// manage_multicam — create / ungroup
// ---------------------------------------------------------------------------

interface MemberSpec {
  mediaRef: string
  kind: 'angle' | 'mic' | 'both'
  angleLabel?: string
  pinnedOffsetSeconds?: number
}

function memberSpec(raw: unknown, pathLabel: string): MemberSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ToolError(`${pathLabel}: expected an object.`)
  }
  const body = raw as Record<string, unknown>
  validateUnknownKeys(body, ['mediaRef', 'kind', 'angleLabel', 'offsetSeconds'], pathLabel)
  const mediaRef = requireString(body, 'mediaRef')
  const kind = reqEnum(body, 'kind', ['angle', 'mic', 'both'] as const)
  const asset = entryOf(mediaRef)
  if (!asset) throw new ToolError(`${pathLabel}: unknown media id ${mediaRef}. get_media lists asset ids.`)
  const hasAudio = asset.type === 'audio' || asset.hasAudio === true
  if (kind === 'angle' && asset.type !== 'video') {
    throw new ToolError(`${pathLabel}: angle members must be video (got ${asset.type}).`)
  }
  if (kind === 'mic' && !hasAudio) {
    throw new ToolError(`${pathLabel}: mic members need audio (got ${asset.type}).`)
  }
  if (kind === 'both' && !(asset.type === 'video' && hasAudio)) {
    throw new ToolError(`${pathLabel}: 'both' members must be video with audio (got ${asset.type}).`)
  }
  const angleLabel = optString(body, 'angleLabel')
  const pinned = optNumber(body, 'offsetSeconds')
  if (pinned !== undefined && !Number.isFinite(pinned)) {
    throw new ToolError(`${pathLabel}: offsetSeconds must be a finite number.`)
  }
  return { mediaRef, kind, ...(angleLabel ? { angleLabel } : {}), ...(pinned !== undefined ? { pinnedOffsetSeconds: pinned } : {}) }
}

function resolveMaster(master: string | undefined, specs: MemberSpec[]): string {
  if (master !== undefined) {
    const hit = specs.find(
      (s) => s.mediaRef === master || (s.angleLabel !== undefined && s.angleLabel.toLowerCase() === master.toLowerCase())
    )
    if (!hit) {
      throw new ToolError(`manage_multicam.create: master '${master}' doesn't match a member's angleLabel or mediaRef.`)
    }
    if (hit.kind === 'angle') {
      throw new ToolError(`manage_multicam.create: master '${master}' is an angle — its audio is scratch. Pick a mic/both member.`)
    }
    return hit.mediaRef
  }
  const pick = specs.find((s) => s.kind === 'mic') ?? specs.find((s) => s.kind === 'both') ?? specs[0]
  if (!pick || pick.kind === 'angle') {
    throw new ToolError(
      "manage_multicam.create: No mic member to sync against — mark one member as mic/both, or pin offsets explicitly."
    )
  }
  return pick.mediaRef
}

function createSection(body: Record<string, unknown>): Record<string, unknown> {
  validateUnknownKeys(body, ['name', 'members', 'master', 'startFrame', 'searchWindowSeconds'], 'manage_multicam.create')

  const rawMembers = body.members
  if (!Array.isArray(rawMembers) || rawMembers.length < 2) {
    throw new ToolError('manage_multicam.create.members requires at least two entries (cameras and mics).')
  }
  const specs: MemberSpec[] = rawMembers.map((raw, i) => memberSpec(raw, `manage_multicam.create.members[${i}]`))
  const seen = new Set<string>()
  specs.forEach((spec, i) => {
    if (seen.has(spec.mediaRef)) {
      throw new ToolError(`manage_multicam.create.members[${i}]: duplicate mediaRef ${spec.mediaRef}`)
    }
    seen.add(spec.mediaRef)
  })

  const name = optString(body, 'name')
  const master = optString(body, 'master')
  const masterRef = resolveMaster(master, specs)
  const startFrame = optInt(body, 'startFrame')
  if (startFrame !== undefined && startFrame < 0) {
    throw new ToolError('manage_multicam.create: startFrame must be >= 0.')
  }
  const searchWindowSeconds = optNumber(body, 'searchWindowSeconds')
  if (searchWindowSeconds !== undefined && !(searchWindowSeconds > 0)) {
    throw new ToolError('manage_multicam.create: searchWindowSeconds must be a positive number.')
  }

  // This build has no audio correlator: pinned offsets are trusted, the master is the
  // zero reference, everything else is left at 0 and flagged instead of silently faked.
  const syncByRef = new Map<string, { offsetSeconds: number; confidence: number; locked: boolean }>()
  const needsAttention: { mediaRef: string; reason: string }[] = []
  for (const spec of specs) {
    if (spec.pinnedOffsetSeconds !== undefined) {
      syncByRef.set(spec.mediaRef, { offsetSeconds: spec.pinnedOffsetSeconds, confidence: 1, locked: true })
    } else if (spec.mediaRef === masterRef) {
      syncByRef.set(spec.mediaRef, { offsetSeconds: 0, confidence: 1, locked: false })
    } else {
      syncByRef.set(spec.mediaRef, { offsetSeconds: 0, confidence: 0, locked: false })
      needsAttention.push({
        mediaRef: spec.mediaRef,
        reason: 'No audio correlation in this build — offset left at 0. Pin offsetSeconds to align this member manually.'
      })
    }
  }

  const usedLabels = new Set<string>()
  const members: MulticamMember[] = specs.map((spec) => {
    const asset = entryOf(spec.mediaRef)
    return {
      id: newId('mm'),
      mediaRef: spec.mediaRef,
      kind: spec.kind,
      angleLabel: uniqueAngleLabel(spec.angleLabel ?? asset?.name ?? spec.mediaRef, usedLabels),
      sync: syncByRef.get(spec.mediaRef) ?? { offsetSeconds: 0, confidence: 0, locked: false }
    }
  })
  const masterMember = members.find((m) => m.mediaRef === masterRef)
  if (!masterMember) throw new ToolError('manage_multicam.create: Master member not found among members.')
  const group: MulticamGroup = {
    id: newId('mc'),
    name: name ?? uniqueGroupName(),
    members,
    masterMemberId: masterMember.id
  }

  const durations = new Map<string, number>()
  for (const m of members) {
    const asset = entryOf(m.mediaRef)
    if (asset && asset.duration > 0) durations.set(m.mediaRef, asset.duration)
  }
  const fps = store.activeTimeline().fps
  // Coverage/program switching consider EVERY video member, synced or not — an unpinned
  // angle still has to place and switch (its offset is just reported as unsynced).
  const videoMembers = members.filter((m) => m.kind !== 'mic')
  const audioMembers = members.filter((m) => m.kind !== 'angle' && isUsable(m))

  const coverages = videoMembers
    .map((m) => ({ member: m, range: durations.has(m.mediaRef) ? coverageOf(m, durations.get(m.mediaRef) as number, fps) : null }))
    .filter((c): c is { member: MulticamMember; range: { lo: number; hi: number } } => c.range !== null)
  if (!coverages.length) throw new ToolError('No synced camera has picture — nothing to place.')
  const videoStart = Math.min(...coverages.map((c) => c.range.lo))
  const videoEnd = Math.max(...coverages.map((c) => c.range.hi))
  if (!(videoStart < videoEnd)) throw new ToolError('No synced camera has picture — nothing to place.')
  const seed = coverages[0].member

  const at = startFrame ?? ops.timelineEnd(store.activeTimeline())
  const groupOrigin = at - videoStart

  // Seed with the first angle that has picture, then fill whatever holes are left.
  const spans: { member: MulticamMember; lo: number; hi: number }[] = []
  let holes: { lo: number; hi: number }[] = [{ lo: videoStart, hi: videoEnd }]
  const ordered = [seed, ...coverages.filter((c) => c.member.id !== seed.id).map((c) => c.member)]
  for (const angle of ordered) {
    const coverage = coverages.find((c) => c.member.id === angle.id)?.range
    if (!coverage) continue
    const remaining: { lo: number; hi: number }[] = []
    for (const hole of holes) {
      const lo = Math.max(hole.lo, coverage.lo)
      const hi = Math.min(hole.hi, coverage.hi)
      if (hi <= lo) {
        remaining.push(hole)
        continue
      }
      spans.push({ member: angle, lo, hi })
      if (hole.lo < lo) remaining.push({ lo: hole.lo, hi: lo })
      if (hi < hole.hi) remaining.push({ lo: hi, hi: hole.hi })
    }
    holes = remaining
    if (!holes.length) break
  }
  spans.sort((a, b) => a.lo - b.lo)

  const timeline = store.activeTimeline()
  const trackIdsBefore = new Set(timeline.tracks.map((t) => t.id))

  return store.perform('Create Multicam (Agent)', () => {
    const clipIds: string[] = []
    const program = createLabeledTrack(timeline, 0, 'video')
    for (const span of spans) {
      const clip = makeMemberClip({
        member: span.member,
        range: { lo: span.lo, hi: span.hi },
        mediaType: 'video',
        groupId: group.id,
        groupOrigin,
        fps,
        durationSeconds: durations.get(span.member.mediaRef),
        timeline
      })
      if (!clip) continue
      program.clips.push(clip)
      clipIds.push(clip.id)
    }
    ops.sortClips(program)

    let audioInsert = timeline.tracks.length
    for (const mic of audioMembers) {
      const duration = durations.get(mic.mediaRef)
      if (duration === undefined) continue
      const clip = makeMemberClip({
        member: mic,
        range: coverageOf(mic, duration, fps),
        mediaType: 'audio',
        groupId: group.id,
        groupOrigin,
        fps,
        durationSeconds: duration,
        timeline
      })
      if (!clip) continue
      const track = createLabeledTrack(timeline, audioInsert, 'audio')
      track.clips.push(clip)
      clipIds.push(clip.id)
      audioInsert = timeline.tracks.indexOf(track) + 1
    }

    if (!clipIds.length) throw new ToolError('Could not place the multicam on the timeline.')
    ensureGroups().push(group)

    const createdTracks = createdTrackRows(timeline, trackIdsBefore)
    return {
      created: {
        groupId: group.id,
        members: memberRows(group),
        clipIds,
        ...(needsAttention.length ? { needsAttention } : {})
      },
      clips: rowsFor(timeline, clipIds),
      createdTracks,
      summary:
        `Created "${group.name}" with ${members.length} member(s): ${members.map((m) => m.angleLabel).join(', ')}. ` +
        `${clipIds.length} clip(s) placed at frame ${at} on ${createdTracks.length} new track(s).` +
        (needsAttention.length ? ` ${needsAttention.length} member(s) still need manual offsets.` : '')
    }
  })
}

function ungroupSection(body: Record<string, unknown>): Record<string, unknown> {
  validateUnknownKeys(body, ['groupId'], 'manage_multicam.ungroup')
  const groupId = requireString(body, 'groupId')
  const group = groupById(groupId)
  if (!group) throw new ToolError(`No multicam group '${groupId}'. manage_multicam create returns the id.`)

  const timeline = store.activeTimeline()
  const before = fingerprintMap(timeline)
  const trackIdsBefore = timeline.tracks.map((t) => t.id)
  const affected = groupClipsOn(timeline, groupId).map((c) => c.id)

  return store.perform('Ungroup Multicam (Agent)', () => {
    for (const tl of store.doc.timelines) {
      for (const track of tl.tracks) {
        for (const clip of track.clips) {
          if (clip.multicamGroupId === groupId) clip.multicamGroupId = undefined
        }
      }
    }
    const groups = ensureGroups()
    const index = groups.findIndex((g) => g.id === groupId)
    if (index !== -1) groups.splice(index, 1)

    const delta = deltaBetween(timeline, before, trackIdsBefore)
    return {
      ungrouped: groupId,
      clips: rowsFor(timeline, affected),
      ...(delta.removed.length ? { removedClipIds: delta.removed } : {}),
      summary: `Ungrouped "${group.name}" — ${affected.length} clip(s) keep their placement and are no longer stamped as multicam.`
    }
  })
}

export const manageMulticam = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['create', 'ungroup'], 'manage_multicam')
  const createBody = optObject(args, 'create')
  if (createBody) return ok(createSection(createBody))
  const ungroupBody = optObject(args, 'ungroup')
  if (ungroupBody) return ok(ungroupSection(ungroupBody))
  throw new ToolError('manage_multicam: pass create or ungroup.')
}

// ---------------------------------------------------------------------------
// change_cam
// ---------------------------------------------------------------------------

interface SwitchRequest {
  lo: number
  hi: number
  layout: VideoLayout
  angles: string[]
  slots: ops.LayoutSlotRect[]
}

function parseSwitchEntries(raw: unknown): SwitchRequest[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ToolError('change_cam: entries requires at least one {range, angle} entry.')
  }
  return raw.map((element, i) => {
    const pathLabel = `entries[${i}]`
    if (!element || typeof element !== 'object' || Array.isArray(element)) {
      throw new ToolError(`${pathLabel}: expected an object.`)
    }
    const body = element as Record<string, unknown>
    validateUnknownKeys(body, ['range', 'angle', 'layout', 'angles'], pathLabel)
    const range = body.range
    if (!Array.isArray(range) || range.length !== 2) {
      throw new ToolError(`${pathLabel}: range must be [startFrame, endFrame) with start < end.`)
    }
    const [a, b] = range
    if (typeof a !== 'number' || !Number.isInteger(a) || typeof b !== 'number' || !Number.isInteger(b) || a >= b) {
      throw new ToolError(`${pathLabel}: range must be [startFrame, endFrame) with start < end.`)
    }

    if (typeof body.layout === 'string') {
      if (body.angle !== undefined && body.angle !== null) {
        throw new ToolError(`${pathLabel}: pass angle for a full-frame switch OR layout + angles, not both.`)
      }
      const layout = body.layout as VideoLayout
      const slots = ops.LAYOUT_TEMPLATES[layout]
      if (layout === 'full' || !slots) {
        const valid = Object.keys(ops.LAYOUT_TEMPLATES).filter((k) => k !== 'full').join(', ')
        throw new ToolError(`${pathLabel}: unknown layout '${body.layout}'. Valid: ${valid}. For full frame, pass angle instead.`)
      }
      const angles = body.angles
      if (!Array.isArray(angles) || angles.length === 0) {
        throw new ToolError(
          `${pathLabel}: layout needs angles — angleLabels in slot order (${slots.map((s) => s.slot).join(', ')}); fewer than slots leaves cells empty.`
        )
      }
      if (!angles.every((v) => typeof v === 'string' && v.length > 0)) {
        throw new ToolError(`${pathLabel}: angles must be non-empty angleLabel strings.`)
      }
      if (angles.length > slots.length) {
        throw new ToolError(
          `Layout ${layout} takes at most ${slots.length} angle(s): ${slots.map((s) => s.slot).join(', ')}.`
        )
      }
      return { lo: a, hi: b, layout, angles: angles as string[], slots }
    }

    const angle = body.angle
    if (typeof angle !== 'string' || !angle.length) {
      throw new ToolError(`${pathLabel}: Missing required argument: angle`)
    }
    return { lo: a, hi: b, layout: 'full' as VideoLayout, angles: [angle], slots: ops.LAYOUT_TEMPLATES.full }
  })
}

interface SwitchOutcome {
  switched: number
  merged: number
  applied: { lo: number; hi: number }[]
  clamped: { requested: number[]; applied: number[]; culprit: string }[]
  skipped: { range: number[]; reason: string }[]
  overlayClipIds: string[]
}

function applySwitches(
  timeline: Timeline,
  group: MulticamGroup,
  entries: SwitchRequest[],
  fps: number,
  durations: Map<string, number>,
  overlayPool: Track[]
): SwitchOutcome {
  const outcome: SwitchOutcome = { switched: 0, merged: 0, applied: [], clamped: [], skipped: [], overlayClipIds: [] }

  const findProgram = (lo: number, hi: number) => programTrackAt(timeline, group.id, lo, hi)

  const acquireOverlayTrack = (lo: number, hi: number): Track => {
    for (const track of overlayPool) {
      if (!track.clips.some((c) => c.startFrame < hi && clipEnd(c) > lo)) return track
    }
    for (let i = timeline.tracks.length - 1; i >= 0; i--) {
      const track = timeline.tracks[i]
      if (track.type === 'video' && !track.clips.some((c) => c.startFrame < hi && clipEnd(c) > lo)) return track
    }
    const program = findProgram(lo, hi)
    const at = program ? program.index : 0
    return createLabeledTrack(timeline, at, 'video')
  }

  for (const entry of entries) {
    if (entry.lo >= entry.hi) continue
    const initial = findProgram(entry.lo, entry.hi)
    if (!initial) {
      outcome.skipped.push({ range: [entry.lo, entry.hi], reason: 'no multicam clip in this range' })
      continue
    }
    const fragmentIds = initial.track.clips
      .filter((c) => isProgramFragment(c, group.id) && c.startFrame < entry.hi && clipEnd(c) > entry.lo)
      .map((c) => c.id)

    for (const fragmentId of fragmentIds) {
      const program = findProgram(entry.lo, entry.hi)
      if (!program) break
      const fragment = program.track.clips.find((c) => c.id === fragmentId)
      if (!fragment) continue
      const current = group.members.find((m) => m.mediaRef === fragment.mediaRef)
      if (!current) continue
      const target = resolveAngle(entry.angles[0], group)

      const wanted = {
        lo: Math.max(entry.lo, fragment.startFrame),
        hi: Math.min(entry.hi, clipEnd(fragment))
      }
      let applied = wanted
      let culprit: string | null = null
      const duration = durations.get(target.mediaRef)
      if (duration !== undefined) {
        const groupStart = fragment.trimStartFrame / fps + current.sync.offsetSeconds
        const projectFrame = (groupSeconds: number): number =>
          fragment.startFrame + Math.round((groupSeconds - groupStart) * fps)
        const coverageLo = projectFrame(target.sync.offsetSeconds)
        const coverageHi = projectFrame(target.sync.offsetSeconds + duration)
        const lo = Math.max(wanted.lo, coverageLo)
        const hi = Math.min(wanted.hi, coverageHi)
        applied = { lo, hi }
        culprit = lo === wanted.lo && hi === wanted.hi ? null : target.angleLabel
      }
      if (applied.hi <= applied.lo) {
        outcome.skipped.push({
          range: [wanted.lo, wanted.hi],
          reason: `${culprit ?? 'an angle'} wasn't recording here`
        })
        continue
      }
      if (culprit) {
        outcome.clamped.push({
          requested: [wanted.lo, wanted.hi],
          applied: [applied.lo, applied.hi],
          culprit
        })
      }

      const hadLayout = clearOverlays(timeline, program.index, applied.lo, applied.hi, group.id) > 0

      for (let slot = 1; slot < entry.angles.length; slot++) {
        const member = resolveAngle(entry.angles[slot], group)
        const rect = entry.slots[slot]
        const host = acquireOverlayTrack(applied.lo, applied.hi)
        const clip = makeClip({
          id: newId(ID_PREFIXES.clip),
          mediaRef: member.mediaRef,
          startFrame: applied.lo,
          durationFrames: applied.hi - applied.lo,
          multicamGroupId: group.id,
          trimStartFrame: applied.lo - anchorFrameOf(current, fragment, fps) - Math.round(member.sync.offsetSeconds * fps)
        })
        const duration = durations.get(member.mediaRef)
        if (duration !== undefined) {
          const sourceLen = Math.round(duration * fps)
          clip.trimEndFrame = Math.max(0, sourceLen - clip.trimStartFrame - sourceFramesConsumed(clip))
        }
        const placed = layoutPlacement(timeline, clip, rect)
        clip.transform = placed.transform
        clip.crop = placed.crop
        host.clips.push(clip)
        ops.sortClips(host)
        outcome.overlayClipIds.push(clip.id)
      }

      const live = findProgram(applied.lo, applied.hi)
      if (!live) continue
      const track = live.track
      splitGroupClip(track, applied.lo, group.id)
      splitGroupClip(track, applied.hi, group.id)
      const inside = track.clips
        .filter((c) => isProgramFragment(c, group.id) && c.startFrame >= applied.lo && clipEnd(c) <= applied.hi)
        .map((c) => c.id)
      for (const id of inside) {
        const clip = track.clips.find((c) => c.id === id)
        if (!clip) continue
        const wasDefaultFit =
          transformsEqual(clip.transform, fitTransformFor(clip, timeline)) && isDefaultCrop(clip.crop)
        rewriteTo(clip, target, group, durations, fps)
        if (entry.layout !== 'full') {
          const placed = layoutPlacement(timeline, clip, entry.slots[0])
          clip.transform = placed.transform
          clip.crop = placed.crop
        } else if (wasDefaultFit || hadLayout) {
          clip.transform = fitTransformFor(clip, timeline)
          if (hadLayout) clip.crop = defaultCrop()
        }
        outcome.switched++
      }
      outcome.merged += joinThroughEdits(track, [applied], group.id)
      outcome.applied.push(applied)
    }
  }
  return outcome
}

export const changeCam = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['groupId', 'clipId', 'entries'], 'change_cam')
  const groupId = locateGroupId(args)
  const group = groupById(groupId)
  if (!group) throw new ToolError(`No multicam group '${groupId}'.`)
  const entries = parseSwitchEntries(args.entries)
  // Resolve every label up front so a bad angle never lands half-applied.
  for (const entry of entries) for (const label of entry.angles) resolveAngle(label, group)

  const timeline = store.activeTimeline()
  const fps = timeline.fps
  if (!groupClipsOn(timeline, groupId).length) {
    throw new ToolError('The group has no clips on the active timeline.')
  }

  const durations = new Map<string, number>()
  for (const member of group.members) {
    const asset = entryOf(member.mediaRef)
    if (asset && asset.duration > 0) durations.set(member.mediaRef, asset.duration)
  }

  const maxAngles = entries.reduce((n, e) => Math.max(n, e.angles.length), 1)
  const before = fingerprintMap(timeline)
  const trackIdsBefore = timeline.tracks.map((t) => t.id)
  const overlayPool: Track[] = []

  return ok(store.perform('Switch Angle (Agent)', () => {
    // Pre-create an overlay pool above the program so every layout cell gets its own
    // track instead of racing over whatever happens to be free; empty ones are pruned.
    const programIndex = programTrackAt(timeline, groupId, -1, Number.MAX_SAFE_INTEGER)?.index ?? 0
    for (let i = 0; i < maxAngles - 1; i++) overlayPool.push(createLabeledTrack(timeline, programIndex, 'video'))

    const outcome = applySwitches(timeline, group, entries, fps, durations, overlayPool)
    for (const track of overlayPool) {
      if (track.clips.length) continue
      const index = timeline.tracks.indexOf(track)
      if (index !== -1) timeline.tracks.splice(index, 1)
    }

    const delta = deltaBetween(timeline, before, trackIdsBefore)
    const window = outcome.applied.length
      ? {
          start: Math.min(...outcome.applied.map((r) => r.lo)),
          end: Math.max(...outcome.applied.map((r) => r.hi))
        }
      : undefined
    const program = programRows(timeline, group, window)

    const notes: string[] = []
    if (delta.createdTracks.length) {
      notes.push(`${delta.createdTracks.length} new track(s) hold the layout cells — lower a track to stack it above.`)
    }
    if (!delta.changed.length && !delta.removed.length) {
      notes.push('The program already showed the requested angle(s) — nothing needed to change.')
    }

    const summary =
      (outcome.switched
        ? `Switched ${outcome.switched} clip piece(s) across ${outcome.applied.length} range(s).`
        : 'No clip piece changed.') +
      (outcome.merged ? ` Merged ${outcome.merged} through edit(s).` : '') +
      (outcome.clamped.length
        ? ` ${outcome.clamped.length} range(s) trimmed to what the angle actually covers.`
        : '') +
      (outcome.skipped.length
        ? ` Skipped ${outcome.skipped.map((s) => `[${s.range[0]},${s.range[1]}) ${s.reason}`).join('; ')}.`
        : '')

    return {
      groupId,
      switched: outcome.switched,
      ...(outcome.merged ? { cutsMerged: outcome.merged } : {}),
      ...(outcome.overlayClipIds.length ? { overlayClipIds: outcome.overlayClipIds } : {}),
      program,
      ...(outcome.clamped.length ? { clamped: outcome.clamped } : {}),
      ...(outcome.skipped.length ? { skipped: outcome.skipped } : {}),
      clips: rowsFor(timeline, delta.changed.slice(0, 30)),
      ...(delta.createdTracks.length ? { createdTracks: delta.createdTracks } : {}),
      ...(notes.length ? { notes } : {}),
      summary
    }
  }))
}

export const getMulticam = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['groupId', 'clipId', 'startFrame', 'endFrame'], 'get_multicam')
  const groupId = locateGroupId(args)
  const group = groupById(groupId)
  if (!group) throw new ToolError(`No multicam group '${groupId}'.`)
  const timeline = store.activeTimeline()
  const window = frameWindow(args, 'get_multicam')

  return ok({
    groupId,
    name: group.name,
    members: memberRows(group),
    program: programRows(timeline, group, window),
    trackIndexes: trackIndexesOf(timeline, groupId)
  })
}

// ---------------------------------------------------------------------------
// generation — list_models / generate_* / upscale_media
// ---------------------------------------------------------------------------

const MODEL_CATALOG_REASON =
  'list_models reports loaded=false: the AI model catalog has not synced in this build, ' +
  'so there are no model ids, capabilities or limits to run against.'

/** Every generation tool fails the same honest way — never a fabricated placeholder asset. */
function noModelsError(tool: string): ToolError {
  return new ToolError(
    `${tool}: ${MODEL_CATALOG_REASON} Call list_models, then tell the user generation is unavailable in this build.`
  )
}

/** Strict media-id array: every entry must be a known asset id. */
function requireAssets(args: Record<string, unknown>, key: string, pathLabel: string): string[] {
  const raw = args[key]
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new ToolError(`${pathLabel}.${key}: expected an array of media asset ids.`)
  return raw.map((value, i) => {
    if (typeof value !== 'string' || !value.length) {
      throw new ToolError(`${pathLabel}.${key}[${i}]: expected a media asset id string.`)
    }
    if (!entryOf(value)) throw new ToolError(`${pathLabel}.${key}[${i}]: unknown mediaRef ${value}. get_media lists asset ids.`)
    return value
  })
}

function requireAssetRef(value: string | undefined, key: string, pathLabel: string): void {
  if (value === undefined) return
  if (!entryOf(value)) throw new ToolError(`${pathLabel}.${key}: unknown mediaRef ${value}. get_media lists asset ids.`)
}

function requirePositiveSeconds(args: Record<string, unknown>, key: string, pathLabel: string): number | undefined {
  if (args[key] === undefined || args[key] === null) return undefined
  const value = optInt(args, key)
  if (value === undefined || value <= 0) {
    throw new ToolError(`${pathLabel}.${key}: expected a positive number of seconds.`)
  }
  return value
}

export const listModels = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['type'], 'list_models')
  const type = optEnum(args, 'type', ['video', 'image', 'audio', 'upscale'] as const)
  return ok({
    models: [],
    loaded: false,
    ...(type ? { type } : {}),
    reason: MODEL_CATALOG_REASON,
    note:
      'Nothing was filtered — the catalog itself is unavailable, so generate_video, generate_image, ' +
      'generate_audio and upscale_media cannot run in this build. No placeholder asset was created.'
  })
}

export const generateVideo = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, [
    'prompt', 'name', 'model', 'duration', 'aspectRatio', 'resolution', 'draft',
    'enhanceDraftMediaRef', 'startFrameMediaRef', 'endFrameMediaRef', 'sourceVideoMediaRef',
    'sourceClipId', 'referenceImageMediaRefs', 'referenceVideoMediaRefs', 'referenceAudioMediaRefs',
    'folder'
  ], 'generate_video')
  const prompt = optString(args, 'prompt')
  const enhanceRef = optString(args, 'enhanceDraftMediaRef')
  if (!prompt && !enhanceRef) throw new ToolError('generate_video: Missing required argument: prompt')
  requirePositiveSeconds(args, 'duration', 'generate_video')
  requireAssetRef(enhanceRef, 'enhanceDraftMediaRef', 'generate_video')
  requireAssetRef(optString(args, 'startFrameMediaRef'), 'startFrameMediaRef', 'generate_video')
  requireAssetRef(optString(args, 'endFrameMediaRef'), 'endFrameMediaRef', 'generate_video')
  requireAssetRef(optString(args, 'sourceVideoMediaRef'), 'sourceVideoMediaRef', 'generate_video')
  requireAssets(args, 'referenceImageMediaRefs', 'generate_video')
  requireAssets(args, 'referenceVideoMediaRefs', 'generate_video')
  requireAssets(args, 'referenceAudioMediaRefs', 'generate_video')
  const sourceClipId = optString(args, 'sourceClipId')
  if (sourceClipId && !ops.findClip(store.activeTimeline(), sourceClipId)) {
    throw new ToolError(`generate_video.sourceClipId: clip not found: ${sourceClipId}`)
  }
  throw noModelsError('generate_video')
}

export const generateImage = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['prompt', 'name', 'model', 'aspectRatio', 'resolution', 'quality', 'referenceMediaRefs', 'folder'], 'generate_image')
  const prompt = requireString(args, 'prompt')
  if (!prompt.trim()) throw new ToolError('generate_image: prompt must not be empty.')
  requireAssets(args, 'referenceMediaRefs', 'generate_image')
  throw noModelsError('generate_image')
}

export const generateAudio = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, [
    'prompt', 'name', 'model', 'voice', 'lyrics', 'styleInstructions', 'instrumental', 'duration',
    'sourceMediaRef', 'targetLanguage', 'referenceImageMediaRefs', 'referenceAudioMediaRefs',
    'multilingual', 'videoSourceStartFrame', 'videoSourceEndFrame', 'videoSourceMediaRef', 'folder'
  ], 'generate_audio')
  requirePositiveSeconds(args, 'duration', 'generate_audio')
  requireAssetRef(optString(args, 'sourceMediaRef'), 'sourceMediaRef', 'generate_audio')
  requireAssetRef(optString(args, 'videoSourceMediaRef'), 'videoSourceMediaRef', 'generate_audio')
  requireAssets(args, 'referenceImageMediaRefs', 'generate_audio')
  requireAssets(args, 'referenceAudioMediaRefs', 'generate_audio')
  const start = optInt(args, 'videoSourceStartFrame')
  const end = optInt(args, 'videoSourceEndFrame')
  if ((start !== undefined) !== (end !== undefined)) {
    throw new ToolError('generate_audio: pass videoSourceStartFrame and videoSourceEndFrame together.')
  }
  if (start !== undefined && end !== undefined && (start < 0 || end <= start)) {
    throw new ToolError('generate_audio: videoSourceEndFrame must be greater than videoSourceStartFrame (>= 0).')
  }
  throw noModelsError('generate_audio')
}

export const upscaleMedia = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['mediaRef', 'model', 'sourceClipId', 'settings'], 'upscale_media')
  const mediaRef = requireString(args, 'mediaRef')
  const asset = entryOf(mediaRef)
  if (!asset) throw new ToolError(`upscale_media: unknown mediaRef ${mediaRef}. get_media lists asset ids.`)
  if (asset.type !== 'video' && asset.type !== 'image') {
    throw new ToolError(`Upscale supports video and image assets only (got ${asset.type}).`)
  }
  const clipId = optString(args, 'sourceClipId')
  if (clipId) {
    const hit = ops.findClip(store.activeTimeline(), clipId)
    if (!hit) throw new ToolError(`sourceClipId not found: ${clipId}`)
    if (hit.clip.mediaRef !== mediaRef) {
      throw new ToolError(`sourceClipId ${clipId} references a different asset than the source`)
    }
    if (asset.type !== 'video') throw new ToolError('sourceClipId only applies to video sources')
  }
  if (args.settings !== undefined && args.settings !== null) {
    if (typeof args.settings !== 'object' || Array.isArray(args.settings)) {
      throw new ToolError('upscale_media: settings must be an object.')
    }
  }
  throw noModelsError('upscale_media')
}

// ---------------------------------------------------------------------------
// send_feedback — one JSON line appended to <storageDir>/feedback.jsonl
// ---------------------------------------------------------------------------

export const sendFeedback = (args: Record<string, unknown>): ToolOutput => {
  validateUnknownKeys(args, ['category', 'summary', 'details', 'severity'], 'send_feedback')
  const category = requireString(args, 'category').trim()
  if (!FEEDBACK_CATEGORIES.includes(category as (typeof FEEDBACK_CATEGORIES)[number])) {
    throw new ToolError(`send_feedback: Invalid category '${category}'. Expected one of: ${FEEDBACK_CATEGORIES.join(', ')}.`)
  }
  const summary = requireString(args, 'summary').trim()
  if (!summary) throw new ToolError('send_feedback: summary must not be empty.')
  const details = optString(args, 'details')?.trim()
  const severity = optString(args, 'severity')?.trim()
  if (severity !== undefined && !['low', 'medium', 'high'].includes(severity)) {
    throw new ToolError(`send_feedback: Invalid severity '${severity}'. Expected low, medium, or high.`)
  }

  const record: Record<string, unknown> = {
    category,
    summary,
    ...(details ? { details } : {}),
    ...(severity ? { severity } : {}),
    timestamp: new Date().toISOString()
  }
  const file = path.join(storageDir(), 'feedback.jsonl')
  try {
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
  } catch (e) {
    throw new ToolError(`send_feedback: couldn't write ${file} — ${(e as Error).message}`)
  }
  return ok({
    status: 'recorded',
    file,
    message: 'Flagged this to the Palmier team. Thanks — this helps us improve the agent.'
  })
}
