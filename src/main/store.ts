/**
 * EditorStore — single source of truth for the open project.
 *
 * Both the renderer UI (via IPC) and the MCP server (in-process) mutate the document
 * through this store, so an AI agent and a human drive the exact same state and share
 * one undo history, exactly like the original app.
 */
import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import os from 'os'
import {
  ProjectFile, MediaManifest, Timeline, Track, Clip, ClipType, TimelineMarker,
  decodeProjectFile, encodeProjectFile, decodeManifest, emptyManifest,
  newId, ID_PREFIXES, makeTimeline, makeTrack, defaultTransform, defaultCrop,
  TimelineViewState, RGBA
} from '@shared/model'
import * as ops from './ops'
import { scheduleThumbnailGeneration } from './thumbnails'

export interface EditorSnapshot {
  doc: ProjectFile
  manifest: MediaManifest
  projectPath: string | null
  projectName: string
  revision: number
  dirty: boolean
}

interface UndoEntry {
  action: string
  doc: ProjectFile
  manifest: MediaManifest
}

export type MutationOutcome =
  | { ok: true; changed: boolean; value?: unknown; text?: string }
  | { ok: false; error: string }

export const PROJECT_EXT = 'palmier'

export function storageDir(): string {
  const dir = path.join(os.homedir(), 'Documents', 'Palmier Pro')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export class ToolError extends Error {}

export class EditorStore extends EventEmitter {
  doc: ProjectFile
  manifest: MediaManifest
  projectPath: string | null = null
  projectName = 'Untitled Project'
  revision = 0
  dirty = false

  /** frames the last read-tool highlighted (mirrors the original's timelineReadActivity) */
  highlightClipIds: string[] = []
  highlightRange: { startFrame: number; endFrame: number } | null = null

  private undoStack: UndoEntry[] = []
  private redoStack: UndoEntry[] = []
  private transaction: UndoEntry | null = null
  private suppressUndo = false

  constructor() {
    super()
    this.setMaxListeners(100)
    this.doc = createUntitledProject()
    this.manifest = emptyManifest()
  }

  // -------------------------------------------------------------------------
  // change notification
  // -------------------------------------------------------------------------

  private bump(changed = true): void {
    if (changed) {
      this.revision++
      this.dirty = true
    }
    this.emit('change', this.snapshot())
  }

  snapshot(): EditorSnapshot {
    return {
      doc: this.doc,
      manifest: this.manifest,
      projectPath: this.projectPath,
      projectName: this.projectName,
      revision: this.revision,
      dirty: this.dirty
    }
  }

  // -------------------------------------------------------------------------
  // undo
  // -------------------------------------------------------------------------

  get canUndo(): boolean { return this.undoStack.length > 0 }
  get canRedo(): boolean { return this.redoStack.length > 0 }
  get undoActionName(): string | null { return this.undoStack.at(-1)?.action ?? null }
  get redoActionName(): string | null { return this.redoStack.at(-1)?.action ?? null }

  /**
   * Run `work` as one undoable transaction. Mutations that throw a ToolError are
   * rolled back and surfaced as the tool result's error text.
   */
  perform<T>(action: string, work: () => T): T {
    if (this.suppressUndo) {
      return work()
    }
    const before: UndoEntry = { action, doc: structuredClone(this.doc), manifest: structuredClone(this.manifest) }
    let result: T
    try {
      result = work()
    } catch (err) {
      this.doc = before.doc
      this.manifest = before.manifest
      throw err
    }
    const after: UndoEntry = { action, doc: structuredClone(this.doc), manifest: structuredClone(this.manifest) }
    if (JSON.stringify(before.doc) === JSON.stringify(after.doc) &&
        JSON.stringify(before.manifest) === JSON.stringify(after.manifest)) {
      return result
    }
    this.undoStack.push(before)
    if (this.undoStack.length > 200) this.undoStack.shift()
    this.redoStack.length = 0
    this.bump()
    return result
  }

  /** Non-undoable mutation (import bookkeeping, view state). */
  mutate<T>(work: () => T, options: { undoable?: boolean; dirty?: boolean } = {}): T {
    const undoable = options.undoable !== false
    const before = undoable ? structuredClone(this.doc) : null
    const result = work()
    if (undoable && before) {
      if (JSON.stringify(before) !== JSON.stringify(this.doc)) {
        this.undoStack.push({ action: 'Edit', doc: before, manifest: structuredClone(this.manifest) })
        this.redoStack.length = 0
      }
    }
    this.bump(options.dirty !== false)
    return result
  }

  undo(): string | null {
    const entry = this.undoStack.pop()
    if (!entry) return null
    this.redoStack.push({ action: entry.action, doc: structuredClone(this.doc), manifest: structuredClone(this.manifest) })
    this.doc = entry.doc
    this.manifest = entry.manifest
    this.bump()
    return entry.action
  }

  redo(): string | null {
    const entry = this.redoStack.pop()
    if (!entry) return null
    this.undoStack.push({ action: entry.action, doc: structuredClone(this.doc), manifest: structuredClone(this.manifest) })
    this.doc = entry.doc
    this.manifest = entry.manifest
    this.bump()
    return entry.action
  }

  // -------------------------------------------------------------------------
  // project access
  // -------------------------------------------------------------------------

  activeTimeline(): Timeline {
    const active = this.doc.activeTimelineId && this.doc.timelines.find((t) => t.id === this.doc.activeTimelineId)
    if (active) return active
    const first = this.doc.timelines[0]
    if (!first) throw new ToolError('project has no timelines')
    this.doc.activeTimelineId = first.id
    return first
  }

  timelineById(id: string): Timeline | undefined {
    return this.doc.timelines.find((t) => t.id === id)
  }

  requireTimeline(id?: string): Timeline {
    if (!id) return this.activeTimeline()
    const tl = this.timelineById(id)
    if (!tl) throw new ToolError(`Unknown timelineId: ${id}`)
    return tl
  }

  asset(assetId: string) {
    const entry = this.manifest.entries.find((e) => e.id === assetId)
    if (!entry) throw new ToolError(`Unknown media id: ${assetId}`)
    return entry
  }

  resolveSource(entry: MediaManifest['entries'][number]): string {
    if ('external' in entry.source) return entry.source.external.absolutePath
    const rel = entry.source.project.relativePath
    return path.join(this.projectPath ?? '', rel)
  }

  // -------------------------------------------------------------------------
  // persistence
  // -------------------------------------------------------------------------

  save(): void {
    if (!this.projectPath) throw new ToolError('No project path — use manage_project or Save As')
    writePackage(this.projectPath, this.doc, this.manifest)
    this.dirty = false
    this.emit('change', this.snapshot())
  }

  load(projectPath: string): void {
    const { doc, manifest } = readPackage(projectPath)
    this.doc = doc
    this.manifest = manifest
    this.projectPath = projectPath
    this.projectName = path.basename(projectPath).replace(/\.[^.]+$/, '')
    this.undoStack.length = 0
    this.redoStack.length = 0
    this.dirty = false
    this.revision++
    this.emit('change', this.snapshot())
  }

  newProject(options: { name?: string; fps?: number; width?: number; height?: number; aspectRatio?: string; quality?: string; savePath?: string } = {}): void {
    const fps = options.fps ?? 30
    let width = options.width ?? 1920
    let height = options.height ?? 1080
    if (options.aspectRatio) {
      const r = parseAspectRatio(options.aspectRatio)
      if (r) {
        const shortEdge = qualityShortEdge(options.quality) ?? Math.min(width, height)
        if (r.w >= r.h) { height = shortEdge; width = Math.round(shortEdge * r.w / r.h) }
        else { width = shortEdge; height = Math.round(shortEdge * r.h / r.w) }
      }
    } else if (options.quality) {
      const shortEdge = qualityShortEdge(options.quality)
      if (shortEdge) {
        const r = width / height
        if (r >= 1) { height = shortEdge; width = Math.round(shortEdge * r) }
        else { width = shortEdge; height = Math.round(shortEdge / r) }
      }
    }
    width = evenSize(width); height = evenSize(height)

    const timeline = makeTimeline({ id: newId(ID_PREFIXES.timeline), name: 'Timeline 1', fps, width, height, settingsConfigured: false })
    timeline.tracks = [
      makeTrack({ id: newId(ID_PREFIXES.track), type: 'video', name: 'V1' }),
      makeTrack({ id: newId(ID_PREFIXES.track), type: 'audio', name: 'A1' })
    ]
    this.doc = { timelines: [timeline], activeTimelineId: timeline.id, openTimelineIds: [timeline.id] }
    this.manifest = emptyManifest()
    this.projectName = options.name ?? 'Untitled Project'
    this.projectPath = options.savePath ?? null
    this.undoStack.length = 0
    this.redoStack.length = 0
    this.dirty = false
    this.revision++
    this.emit('change', this.snapshot())
  }

  setActiveTimeline(id: string): Timeline {
    const tl = this.requireTimeline(id)
    this.doc.activeTimelineId = id
    if (!this.doc.openTimelineIds) this.doc.openTimelineIds = []
    if (!this.doc.openTimelineIds.includes(id)) this.doc.openTimelineIds.push(id)
    this.bump()
    return tl
  }

  /**
   * `EditorViewModel+Timelines`' tab operations over `ProjectFile.openTimelineIds`:
   * `close` (the neighbour is chosen while the tab is still in the list), `closeOthers`,
   * `closeAll` (keeps the active tab) and `openAll` (appends the missing timelines after
   * the ones already open, without touching the active tab).
   *
   * Closing a tab never deletes the timeline behind it and never writes an undo entry —
   * tab state is document state, not history, exactly as in the original. Requests the
   * original refuses with a silent `guard` (closing the only open tab) are no-ops here too.
   */
  tabOp(op: 'close' | 'closeOthers' | 'closeAll' | 'openAll', timelineId?: string): string | null {
    const doc = this.doc
    const have = new Set(doc.timelines.map((t) => t.id))
    const open = (doc.openTimelineIds ?? []).filter((id) => have.has(id))
    if (!open.length) return 'No timeline is open.'

    const apply = (next: string[], active?: string): void => {
      this.setOpenTimelineTabs(next, active)
    }

    if (op === 'openAll') {
      apply([...open, ...doc.timelines.map((t) => t.id).filter((id) => !open.includes(id))])
      return null
    }
    if (op === 'closeAll') {
      if (open.length <= 1) return null // `closeOtherTimelineTabs(keeping: activeTimelineId)`
      const keep = doc.activeTimelineId && open.includes(doc.activeTimelineId) ? doc.activeTimelineId : open[0]
      apply([keep], keep)
      return null
    }
    if (op === 'closeOthers') {
      if (!timelineId || !have.has(timelineId)) return `Unknown timelineId: ${timelineId}`
      if (open.length <= 1) return null
      apply([timelineId], timelineId)
      return null
    }
    const i = open.indexOf(timelineId ?? '')
    if (i < 0) return `That tab is not open: ${timelineId}`
    if (open.length <= 1) return null // `guard openTimelineIds.count > 1`
    const wasActive = doc.activeTimelineId === timelineId
    apply(
      open.filter((id) => id !== timelineId),
      wasActive ? open[i === 0 ? 1 : i - 1] : doc.activeTimelineId
    )
    return null
  }

  /** `ProjectFile.openTimelineIds` — the tab list, with stale ids dropped and the active id kept. */
  setOpenTimelineTabs(openIds: string[], activeId?: string): void {
    const have = new Set(this.doc.timelines.map((t) => t.id))
    const next: string[] = []
    for (const id of openIds) if (have.has(id) && !next.includes(id)) next.push(id)
    const active = activeId && have.has(activeId) ? activeId : this.doc.activeTimelineId
    if (!next.length) next.push(active && have.has(active) ? active : this.doc.timelines[0].id)
    this.doc.openTimelineIds = next
    if (active && have.has(active)) this.doc.activeTimelineId = active
    if (!this.doc.openTimelineIds.includes(this.doc.activeTimelineId ?? '')) {
      this.doc.activeTimelineId = this.doc.openTimelineIds[0]
    }
    this.bump()
  }

  viewState(timelineId: string): TimelineViewState {
    this.doc.viewStates ??= {}
    // `TimelineViewState()` — `Defaults.pixelsPerFrame`, not the toolbar's old default.
    this.doc.viewStates[timelineId] ??= { playheadFrame: 0, zoom: 4, scrollX: 0 }
    return this.doc.viewStates[timelineId]
  }

  setPlayhead(frame: number): void {
    const tl = this.activeTimeline()
    const vs = this.viewState(tl.id)
    vs.playheadFrame = Math.max(0, Math.min(frame, ops.timelineEnd(tl)))
    this.revision++
    this.emit('change', this.snapshot())
  }

  /**
   * Live per-timeline view state from the editor window (`timeline:viewState`).
   *
   * UI-only like `timeline:tabs`: it writes `ProjectFile.viewStates` so the saved
   * project and the MCP reads that consult `viewState(...).playheadFrame` agree with
   * the window, but it is neither an undo entry nor a document change — the renderer
   * owns the live copy and this must not echo back as `doc:changed`.
   */
  setViewState(timelineId: string, state: Partial<TimelineViewState>): void {
    const tl = this.timelineById(timelineId)
    if (!tl) return
    const vs = this.viewState(timelineId)
    if (state.playheadFrame !== undefined && Number.isFinite(state.playheadFrame)) {
      vs.playheadFrame = Math.max(0, Math.min(Math.round(state.playheadFrame), ops.timelineEnd(tl)))
    }
    if (state.zoom !== undefined && Number.isFinite(state.zoom)) {
      vs.zoom = Math.max(0.05, Math.min(40, state.zoom))
    }
    if (state.scrollX !== undefined && Number.isFinite(state.scrollX)) {
      vs.scrollX = Math.max(0, state.scrollX)
    }
  }
}

// ---------------------------------------------------------------------------
// project file IO
// ---------------------------------------------------------------------------

export function writePackage(projectPath: string, doc: ProjectFile, manifest: MediaManifest): void {
  fs.mkdirSync(projectPath, { recursive: true })
  fs.writeFileSync(path.join(projectPath, 'project.json'), JSON.stringify(encodeProjectFile(doc)))
  fs.writeFileSync(path.join(projectPath, 'media.json'), JSON.stringify(manifest))
  const mediaDir = path.join(projectPath, 'media')
  fs.mkdirSync(mediaDir, { recursive: true })
  // `VideoProject.captureSaveSnapshot` also snapshots a card thumbnail; this port
  // generates it per session right after the package is written (see thumbnails.ts).
  scheduleThumbnailGeneration(projectPath)
}

export function readPackage(projectPath: string): { doc: ProjectFile; manifest: MediaManifest } {
  const projectFile = path.join(projectPath, 'project.json')
  if (!fs.existsSync(projectFile)) throw new ToolError(`Not a Palmier project (missing project.json): ${projectPath}`)
  let raw: any
  try {
    raw = JSON.parse(fs.readFileSync(projectFile, 'utf8'))
  } catch (e) {
    throw new ToolError(`Corrupt project.json: ${(e as Error).message}`)
  }
  const doc = decodeProjectFile(raw)
  let manifest = emptyManifest()
  const manifestFile = path.join(projectPath, 'media.json')
  if (fs.existsSync(manifestFile)) {
    try { manifest = decodeManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8'))) } catch { /* preserve original */ }
  }
  if (!doc.activeTimelineId && doc.timelines[0]) doc.activeTimelineId = doc.timelines[0].id
  return { doc, manifest }
}

export function createUntitledProject(): ProjectFile {
  const timeline = makeTimeline({ id: newId(ID_PREFIXES.timeline), name: 'Timeline 1' })
  timeline.tracks = [
    makeTrack({ id: newId(ID_PREFIXES.track), type: 'video', name: 'V1' }),
    makeTrack({ id: newId(ID_PREFIXES.track), type: 'audio', name: 'A1' })
  ]
  return { timelines: [timeline], activeTimelineId: timeline.id, openTimelineIds: [timeline.id] }
}

export function parseAspectRatio(value: string): { w: number; h: number } | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(value)
  if (!m) return null
  const w = Number(m[1]), h = Number(m[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return { w, h }
}

export function qualityShortEdge(quality?: string): number | null {
  switch (quality) {
    case '720p': return 720
    case '1080p': return 1080
    case '2K': return 1440
    case '4K': return 2160
    default: return null
  }
}

export function evenSize(n: number): number {
  const v = Math.max(2, Math.round(n))
  return v % 2 === 0 ? v : v + 1
}

// singleton shared by MCP + IPC
export const store = new EditorStore()
