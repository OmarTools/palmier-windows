/**
 * Tool dispatch — port of `ToolExecutor.execute` (gating, dispatch, result envelope)
 * plus the read tools that define the session's core vocabulary.
 */
import { store, ToolError } from '../store'
import * as ops from '../ops'
import { TOOL_NAMES, TOOL_DEFINITIONS } from './tools'
import { ToolOutput, ok, err, run, runAsync, optInt, optBool } from './helpers'
import { Clip, Timeline, Track, clipEnd, defaultTextStyle, MediaFolder as MediaFolderLike } from '@shared/model'
import { colorToHex } from './helpers'
import { resolveParamValue } from '@shared/effects'

import * as clipsImpl from './impl/clips'
import * as mediaImpl from './impl/media'
import * as projectImpl from './impl/project'
import * as transcriptImpl from './impl/transcript'
import * as textImpl from './impl/text'
import * as colorImpl from './impl/color'
import * as timelineImpl from './impl/timeline'

export const SERVER_INSTRUCTIONS = `# Core model
A Palmier project is a package of one or more timelines. Every timeline has an integer \`fps\`, a canvas \`width\`\`height\`, an ordered list of \`tracks\`, and persistent \`markers\`.
- Timeline positions are PROJECT FRAMES. Source media positions are SECONDS. Never multiply a frame by fps to get seconds, and never multiply seconds by fps to get a frame unless you are converting between the two domains explicitly.
- Frames are half-open: a clip occupies \`[startFrame, endFrame)\` where \`endFrame = startFrame + durationFrames\`.
- Track index 0 renders ON TOP. Prefer \`trackId\` over numeric indexes when you have it. Auto-created tracks (add_clips/add_texts without \`trackIndex\`) land BEHIND existing visuals, and the response names the index they landed at.
- Clips carry stable short ids. Pass them back exactly as given; do not invent, truncate, or re-case them.
- Keyframe \`frame\` values are clip-relative offsets, not timeline frames.
- Linked audio is folded into its video clip as an \`audio\` object — edit the video clip and the audio follows.

# Session
- Call \`get_timeline\` once at the start of a session, then work from the deltas tools return.
- The MCP resource \`palmier://tools\` (via resources/read) returns every tool's JSON Schema — read it instead of guessing argument shapes. Argument rejections name the expected values or enum members.
- Read-only tools (\`get_timeline\`, \`inspect_timeline\`, \`get_media\`, \`inspect_media\`, \`search_media\`, \`get_transcript\`, \`inspect_color\`, \`list_models\`) may run against an inactive project; mutating tools require the session's project to be active.
- Use \`manage_project\` to list/open/create/close projects for this session.

# Exporting
- \`export_project\` supports \`dryRun:true\` (plan + every approximation warning, no render), \`wait:true\` (block until done), and \`range:{startFrame,endFrame}\` (render just a window). Read the \`warnings\` array on every response before promising a client a faithful render: skipped text animations and rounded clip edges appear there.

# Editing
- Every mutating tool is one undo action. Prefer few, well-formed calls over many tiny ones.
- Verify visual edits with \`inspect_timeline\` (renders the actual composited frames) rather than assuming they landed.
- Name new tracks with a single short word (Main, Brand, Headline, Dialogue, Music…).
- Use \`apply_layout\` for split screen / PIP / grid composition; \`set_clip_properties\` for a single clip's framing.
- Use \`apply_color\` for grading and \`apply_effect\` for everything else; they are separate stacks.
- \`list_models\` before any \`generate_*\` call. When \`canGenerate\` is false or \`loaded\` is false, the generation backends are not configured — tell the user instead of retrying.`

export const PROJECT_NAVIGATION = `
# Projects (MCP)
- \`manage_project\` with \`action:'list'\` shows known projects and which one this session targets.
- \`action:'open'\` / \`action:'create'\` rebinds this session's project AND brings the editor window forward — this app opens to its Home project browser, so a project you open becomes the one on screen.
- \`action:'close'\` always saves first and returns the app to Home. Never delete projects or files.`

// ---------------------------------------------------------------------------
// read projection
// ---------------------------------------------------------------------------

const DEFAULTS = {
  speed: 1, volume: 1, opacity: 1, fadeInFrames: 0, fadeOutFrames: 0,
  edgeRounding: 0, edgeSoftness: 0, trimStartFrame: 0, trimEndFrame: 0
}

function projectionForClip(timeline: Timeline, track: Track, trackIndex: number, clip: Clip): Record<string, unknown> {
  const asset = store.manifest.entries.find((e) => e.id === clip.mediaRef)
  const out: Record<string, unknown> = {
    clipId: clip.id,
    track: track.id,
    trackIndex,
    type: clip.mediaType,
    mediaRef: clip.mediaRef,
    start: clip.startFrame,
    end: clipEnd(clip),
    startFrame: clip.startFrame,
    endFrame: clipEnd(clip),
    durationFrames: clip.durationFrames
  }
  if (asset) out.name = asset.name
  if (clip.sourceClipType === 'sequence') out.nested = true
  if (clip.trimStartFrame !== DEFAULTS.trimStartFrame) out.trimStartFrame = clip.trimStartFrame
  if (clip.trimEndFrame !== DEFAULTS.trimEndFrame) out.trimEndFrame = clip.trimEndFrame
  if (clip.speed !== DEFAULTS.speed) out.speed = clip.speed
  if (clip.opacity !== DEFAULTS.opacity) out.opacity = clip.opacity
  if (clip.volume !== DEFAULTS.volume) out.volume = clip.volume
  if (clip.fadeInFrames) out.fadeInFrames = clip.fadeInFrames
  if (clip.fadeOutFrames) out.fadeOutFrames = clip.fadeOutFrames
  if (clip.edgeRounding) out.edgeRounding = clip.edgeRounding
  if (clip.edgeSoftness) out.edgeSoftness = clip.edgeSoftness
  if (clip.linkGroupId) out.linkGroupId = clip.linkGroupId
  if (clip.captionGroupId) out.captionGroupId = clip.captionGroupId
  if (clip.blendMode && clip.blendMode !== 'normal') out.blendMode = clip.blendMode
  if (clip.transitionOut) out.transitionOut = clip.transitionOut

  // static transform — omit default-equal values
  const t = clip.transform
  const transform: Record<string, unknown> = {}
  if (t.centerX !== 0.5) transform.centerX = round(t.centerX)
  if (t.centerY !== 0.5) transform.centerY = round(t.centerY)
  if (t.width !== 1) transform.width = round(t.width)
  if (t.height !== 1) transform.height = round(t.height)
  if (t.rotation) transform.rotation = round(t.rotation)
  if (t.rotationX) transform.rotationX = round(t.rotationX)
  if (t.rotationY) transform.rotationY = round(t.rotationY)
  if (t.flipHorizontal) transform.flipHorizontal = true
  if (t.flipVertical) transform.flipVertical = true
  if (Object.keys(transform).length) out.transform = transform

  const c = clip.crop
  if (c.left || c.top || c.right || c.bottom) {
    out.crop = { left: round(c.left), top: round(c.top), right: round(c.right), bottom: round(c.bottom) }
  }

  if (clip.mediaType === 'text' || clip.mediaType === 'caption') {
    out.content = clip.textContent ?? ''
    if (clip.textFillMode) out.fillMode = clip.textFillMode
    if (clip.textAnimation && clip.textAnimation.preset !== 'none') out.animation = clip.textAnimation.preset
    out.style = styleProjection(clip)
  }

  const color = colorProjection(clip)
  if (color) out.color = color

  const effects = (clip.effects ?? []).filter((e) => !e.type.startsWith('color.'))
  if (effects.length) {
    out.effects = effects.map((e) => ({
      type: e.type,
      params: Object.fromEntries(
        Object.keys(e.params).map((k) => [k, resolveParamValue(e.params, k, e.type, 0)])
      ),
      ...(e.enabled ? {} : { enabled: false })
    }))
  }

  const keyframes: Record<string, unknown> = {}
  if (clip.opacityTrack?.keyframes.length) keyframes.opacity = clip.opacityTrack.keyframes.length
  if (clip.positionTrack?.keyframes.length) keyframes.position = clip.positionTrack.keyframes.length
  if (clip.scaleTrack?.keyframes.length) keyframes.scale = clip.scaleTrack.keyframes.length
  if (clip.rotationTrack?.keyframes.length) keyframes.rotation = clip.rotationTrack.keyframes.length
  if (clip.volumeTrack?.keyframes.length) keyframes.volumeDb = clip.volumeTrack.keyframes.length
  if (clip.cropTrack?.keyframes.length) keyframes.crop = clip.cropTrack.keyframes.length
  if (Object.keys(keyframes).length) out.keyframes = keyframes

  // fold linked audio into the video clip
  if (clip.linkGroupId && isVisual(clip.mediaType)) {
    const partner = findLinkedAudio(timeline, clip.linkGroupId, clip.id)
    if (partner) {
      out.audio = {
        id: partner.clip.id,
        track: partner.track.id,
        trackIndex: partner.index,
        start: partner.clip.startFrame,
        end: clipEnd(partner.clip),
        durationFrames: partner.clip.durationFrames,
        ...(partner.clip.volume !== 1 ? { volume: partner.clip.volume } : {})
      }
    }
  }

  return out
}

function findLinkedAudio(timeline: Timeline, groupId: string, excludeId: string) {
  for (let i = 0; i < timeline.tracks.length; i++) {
    const track = timeline.tracks[i]
    if (track.type !== 'audio') continue
    const clip = track.clips.find((c) => c.linkGroupId === groupId && c.id !== excludeId)
    if (clip) return { clip, track, index: i }
  }
  return null
}

const isVisual = (t: string) => t !== 'audio'

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

function styleProjection(clip: Clip): Record<string, unknown> {
  const s = clip.textStyle ?? defaultTextStyle()
  const out: Record<string, unknown> = {}
  if (s.fontName !== 'Helvetica') out.fontName = s.fontName
  if (s.fontSize !== 96) out.fontSize = s.fontSize
  if (s.isBold) out.bold = true
  if (s.isItalic) out.italic = true
  if (s.alignment !== 'center') out.alignment = s.alignment
  if (s.color.r !== 1 || s.color.g !== 1 || s.color.b !== 1 || s.color.a !== 1) out.color = colorToHex(s.color)
  if (s.tracking) out.tracking = s.tracking
  if (s.lineSpacing) out.lineSpacing = s.lineSpacing
  if (s.fontCase !== 'mixed') out.fontCase = s.fontCase
  if (s.blur) out.blur = s.blur
  if (s.border.enabled) out.outline = { enabled: true, color: colorToHex(s.border.color), width: s.border.width }
  if (s.shadow.enabled) out.shadow = { enabled: true, color: colorToHex(s.shadow.color), offsetX: s.shadow.offsetX, offsetY: s.shadow.offsetY, blur: s.shadow.blur }
  if (s.background.enabled) out.background = { enabled: true, color: colorToHex(s.background.color), paddingX: s.background.paddingX, paddingY: s.background.paddingY, cornerRadius: s.background.cornerRadius }
  if (s.isUnderlined) out.underline = true
  if (s.isStruckThrough) out.strikethrough = true
  if (s.widthScale !== 1) out.widthScale = s.widthScale
  if (s.heightScale !== 1) out.heightScale = s.heightScale
  return out
}

/** The `color` projection uses the apply_color vocabulary (see get_timeline docs). */
export function colorProjection(clip: Clip): Record<string, unknown> | null {
  const effects = clip.effects ?? []
  const colorEffects = effects.filter((e) => e.enabled && e.type.startsWith('color.'))
  if (!colorEffects.length) return null
  const out: Record<string, unknown> = {}
  const g = (type: string, key: string) => {
    const e = effects.find((x) => x.type === type && x.enabled)
    if (!e) return undefined
    return resolveParamValue(e.params, key, type, 0)
  }
  const ev = g('color.exposure', 'ev'); if (ev !== undefined && ev !== 0) out.exposure = ev
  const contrast = g('color.contrast', 'amount'); if (contrast !== undefined && contrast !== 1) out.contrast = contrast
  const sat = g('color.saturation', 'amount'); if (sat !== undefined && sat !== 1) out.saturation = sat
  const vib = g('color.vibrance', 'amount'); if (vib !== undefined && vib !== 0) out.vibrance = vib
  const temp = g('color.temperature', 'temperature'); if (temp !== undefined && temp !== 6500) out.temperature = temp
  const tint = g('color.temperature', 'tint'); if (tint !== undefined && tint !== 0) out.tint = tint
  const hi = g('color.highlightsShadows', 'highlights'); if (hi !== undefined && hi !== 0) out.highlights = hi
  const sh = g('color.highlightsShadows', 'shadows'); if (sh !== undefined && sh !== 0) out.shadows = sh
  const bl = g('color.blacksWhites', 'blacks'); if (bl !== undefined && bl !== 0) out.blacks = bl
  const wh = g('color.blacksWhites', 'whites'); if (wh !== undefined && wh !== 0) out.whites = wh
  const wheels = effects.find((e) => e.type === 'color.wheels' && e.enabled)
  if (wheels) {
    const val = (k: string, d: number) => resolveParamValue(wheels.params, k, 'color.wheels', 0) ?? d
    if (val('lift_x', 0) || val('lift_y', 0) || val('lift_m', 0)) {
      out.shadowsHue = wheelHue(val('lift_x', 0), val('lift_y', 0))
      out.shadowsAmount = Math.min(1, Math.hypot(val('lift_x', 0), val('lift_y', 0)))
      out.shadowsLum = val('lift_m', 0)
    }
    if (val('gamma_x', 0) || val('gamma_y', 0) || val('gamma_m', 1) !== 1) {
      out.midsHue = wheelHue(val('gamma_x', 0), val('gamma_y', 0))
      out.midsAmount = Math.min(1, Math.hypot(val('gamma_x', 0), val('gamma_y', 0)))
      out.midsGamma = val('gamma_m', 1)
    }
    if (val('gain_x', 0) || val('gain_y', 0) || val('gain_m', 1) !== 1) {
      out.highsHue = wheelHue(val('gain_x', 0), val('gain_y', 0))
      out.highsAmount = Math.min(1, Math.hypot(val('gain_x', 0), val('gain_y', 0)))
      out.highsGain = val('gain_m', 1)
    }
  }
  const curves = effects.find((e) => e.type === 'color.curves' && e.enabled)
  if (curves?.params.curve?.string) {
    try {
      const parsed = JSON.parse(curves.params.curve.string)
      const pts = (p?: { x: number; y: number }[]) => (p ?? []).map((q) => [round(q.x), round(q.y)])
      if (parsed.master?.length) out.masterCurve = pts(parsed.master)
      if (parsed.red?.length) out.redCurve = pts(parsed.red)
      if (parsed.green?.length) out.greenCurve = pts(parsed.green)
      if (parsed.blue?.length) out.blueCurve = pts(parsed.blue)
    } catch { /* ignore */ }
  }
  const hueCurves = effects.find((e) => e.type === 'color.hueCurves' && e.enabled)
  if (hueCurves?.params.curves?.string) {
    try {
      const parsed = JSON.parse(hueCurves.params.curves.string)
      const targets: Record<string, unknown>[] = []
      const build = (arr: number[] | undefined, key: 'hueShift' | 'satScale' | 'lumShift', scale: number, offset: number) => {
        if (!Array.isArray(arr)) return
        arr.forEach((y, i) => {
          // Bin i covers hue i / N (0°, 10°, … for the N=36 arrays compileHueCurves writes).
          const hue = (i / arr.length) * 360
          const val = (y - 0.5) * scale + offset
          const existing = targets.find((t) => Math.abs((t.targetHue as number) - hue) < 360 / arr.length / 2)
          if (existing) existing[key] = round(val)
          else targets.push({ targetHue: Math.round(hue), [key]: round(val) })
        })
      }
      build(parsed.hueVsHue, 'hueShift', 60, 0)
      build(parsed.hueVsSat, 'satScale', 2, 1)
      build(parsed.hueVsLum, 'lumShift', 1, 0)
      // Neutral bins are not part of the grade's meaning — keep the readout compact.
      const meaningful = targets.filter((t) =>
        Math.abs(Number(t.hueShift ?? 0)) > 1e-6 ||
        Math.abs(Number(t.satScale ?? 1) - 1) > 1e-6 ||
        Math.abs(Number(t.lumShift ?? 0)) > 1e-6)
      if (meaningful.length) out.hueCurves = { targets: meaningful }
    } catch { /* ignore */ }
  }
  const lut = effects.find((e) => e.type === 'color.lut' && e.enabled)
  if (lut?.params.path?.string) out.lut = { path: lut.params.path.string, strength: resolveParamValue(lut.params, 'intensity', 'color.lut', 0) }
  return Object.keys(out).length ? out : null
}

function wheelHue(x: number, y: number): number {
  if (!x && !y) return 0
  const deg = (Math.atan2(y, x) * 180) / Math.PI
  return Math.round((deg + 360) % 360)
}

// ---------------------------------------------------------------------------
// get_timeline
// ---------------------------------------------------------------------------

export function buildTimelineView(args: Record<string, unknown>): Record<string, unknown> {
  const timeline = store.activeTimeline()
  const startFrame = optInt(args, 'startFrame')
  const endFrame = optInt(args, 'endFrame')
  const captionDetail = optBool(args, 'captionDetail') ?? false

  if (startFrame !== undefined && endFrame !== undefined && endFrame <= startFrame) {
    throw new ToolError('endFrame must be greater than startFrame. Omit both for the whole timeline.')
  }
  const hasWindow = startFrame !== undefined || endFrame !== undefined
  const winStart = startFrame ?? Number.NEGATIVE_INFINITY
  const winEnd = endFrame ?? Number.POSITIVE_INFINITY

  const tracks = timeline.tracks.map((track, index) => {
    const all = track.clips
    const visible = hasWindow ? all.filter((c) => clipEnd(c) > winStart && c.startFrame < winEnd) : all
    const rows = visible
      .filter((c) => !(c.mediaType === 'caption' && !captionDetail))
      .map((c) => projectionForClip(timeline, track, index, c))
    const row: Record<string, unknown> = {
      trackId: track.id,
      index,
      type: track.type,
      label: track.name ?? `${track.type === 'audio' ? 'A' : 'V'}${index + 1}`,
      muted: track.muted,
      hidden: track.hidden,
      syncLocked: track.syncLocked,
      clipCount: rows.length,
      totalClips: all.length,
      clips: rows
    }
    return row
  })

  const captionGroups = new Map<string, { captionGroupId: string; clipCount: number; startFrame: number; endFrame: number; textPreview: string; clips: unknown[] }>()
  for (let ti = 0; ti < timeline.tracks.length; ti++) {
    const track = timeline.tracks[ti]
    for (const clip of track.clips) {
      if (clip.mediaType !== 'caption' || !clip.captionGroupId) continue
      const g = captionGroups.get(clip.captionGroupId) ?? {
        captionGroupId: clip.captionGroupId, clipCount: 0, startFrame: clip.startFrame,
        endFrame: clipEnd(clip), textPreview: '', clips: []
      }
      g.clipCount++
      g.startFrame = Math.min(g.startFrame, clip.startFrame)
      g.endFrame = Math.max(g.endFrame, clipEnd(clip))
      g.textPreview = `${g.textPreview}${g.textPreview ? ' ' : ''}${clip.textContent ?? ''}`.slice(0, 120)
      if (captionDetail) {
        g.clips.push({
          clipId: clip.id, trackIndex: ti, track: track.id,
          startFrame: clip.startFrame, endFrame: clipEnd(clip), text: clip.textContent ?? ''
        })
      }
      captionGroups.set(clip.captionGroupId, g)
    }
  }

  const totalFrames = ops.timelineEnd(timeline)
  const hiddenByWindow = hasWindow && timeline.tracks.some((t) =>
    t.clips.some((c) => !(clipEnd(c) > winStart && c.startFrame < winEnd)) &&
    t.clips.filter((c) => clipEnd(c) > winStart && c.startFrame < winEnd).length < t.clips.length)

  // `displayedTimelineMarkers()` sorted by (startFrame, id), then window-filtered by `intersects`.
  const sortedMarkers = [...timeline.markers].sort((a, b) =>
    (a.startFrame - b.startFrame) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const markerProjections = sortedMarkers
    .filter((m) => !hasWindow || (
      m.durationFrames > 0
        ? m.startFrame < winEnd && m.startFrame + m.durationFrames > winStart
        : m.startFrame >= winStart && m.startFrame < winEnd))
    .map(timelineImpl.markerDict)

  return {
    project: {
      name: store.projectName,
      path: store.projectPath,
      fps: timeline.fps,
      width: timeline.width,
      height: timeline.height,
      aspectRatio: (timeline.width / timeline.height).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') === '1.777778' ? '16:9' : `${timeline.width}:${timeline.height}`,
      totalFrames,
      durationSeconds: round(totalFrames / timeline.fps)
    },
    activeTimelineId: timeline.id,
    timelines: store.doc.timelines.map((t) => ({
      id: t.id, name: t.name, fps: t.fps, width: t.width, height: t.height,
      totalFrames: ops.timelineEnd(t)
    })),
    tracks,
    ...(captionGroups.size ? { captionGroups: [...captionGroups.values()] } : {}),
    // markers: sorted by (startFrame, id), window-filtered via `intersects`, omitted when empty.
    ...(markerProjections.length ? { markers: markerProjections } : {}),
    ...(hiddenByWindow ? { window: { startFrame: winStart, endFrame: winEnd } } : {}),
    canGenerate: false,
    undo: { canUndo: store.canUndo, canRedo: store.canRedo, lastAction: store.undoActionName }
  }
}

// ---------------------------------------------------------------------------
// get_media
// ---------------------------------------------------------------------------

export function buildMediaView(args: Record<string, unknown>): Record<string, unknown> {
  const ids = Array.isArray(args.ids) ? new Set(args.ids.map(String)) : undefined
  const folderFilter = typeof args.folder === 'string' ? args.folder : undefined
  const pendingOnly = args.pending === true

  const folderPathById = (id?: string): string => {
    const parts: string[] = []
    let cur: MediaFolderLike | undefined = id ? store.manifest.folders.find((f) => f.id === id) : undefined
    let guard = 0
    while (cur && guard++ < 32) {
      parts.unshift(cur.name)
      const parentId: string | undefined = cur.parentFolderId
      cur = parentId ? store.manifest.folders.find((f) => f.id === parentId) : undefined
    }
    return parts.join('/')
  }

  const folderIdForPath = (p: string): string | undefined => {
    if (!p) return undefined
    const parts = p.split('/').filter(Boolean)
    let parentId: string | undefined
    for (const part of parts) {
      const found = store.manifest.folders.find((f) => f.name === part && (f.parentFolderId ?? undefined) === parentId)
      if (found) { parentId = found.id; continue }
      return undefined
    }
    return parentId
  }

  let entries = store.manifest.entries
  if (ids) entries = entries.filter((e) => ids.has(e.id))
  if (folderFilter) {
    const wantId = folderIdForPath(folderFilter)
    const subtree = new Set<string>()
    if (wantId !== undefined || folderFilter === '') {
      const collect = (parentId: string | undefined) => {
        for (const f of store.manifest.folders) {
          if ((f.parentFolderId ?? undefined) === parentId) { subtree.add(f.id); collect(f.id) }
        }
      }
      collect(wantId)
      if (wantId) subtree.add(wantId)
      entries = entries.filter((e) => e.folderId && subtree.has(e.folderId))
    }
  }
  if (pendingOnly) entries = entries.filter((e) => !!e.generationStatus)

  const assets = entries.map((e) => {
    const row: Record<string, unknown> = {
      id: e.id, name: e.name, type: e.type, durationSeconds: round(e.duration)
    }
    if (e.sourceWidth) row.width = e.sourceWidth
    if (e.sourceHeight) row.height = e.sourceHeight
    if (e.sourceFPS) row.fps = round(e.sourceFPS)
    if (e.hasAudio) row.hasAudio = true
    const folder = folderPathById(e.folderId)
    if (folder) row.folder = folder
    if (e.generationInput?.prompt) row.prompt = e.generationInput.prompt
    if (e.generationStatus) row.generationStatus = e.generationStatus
    row.path = store.resolveSource(e)
    return row
  })

  const out: Record<string, unknown> = { assets }
  if (!ids && !folderFilter && !pendingOnly) {
    out.folders = store.manifest.folders.map((f) => ({ path: folderPathById(f.id) }))
    out.timelines = store.doc.timelines.map((t) => ({
      id: t.id, name: t.name, durationSeconds: round(ops.timelineEnd(t) / t.fps)
    }))
    out.activeTimelineId = store.doc.activeTimelineId
  }
  return out
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

type Handler = (args: Record<string, unknown>, ctx: ToolContext) => ToolOutput | Promise<ToolOutput>

/**
 * Who is driving a tool call. The in-app Export sheet goes out through the renderer's
 * `tool:invoke` IPC (source `manual`); the MCP server and the in-app agent call
 * `executeTool` directly (source `agent`). Mirrors `Analytics.Origin.source` — only
 * `agent`-source exports post a system notification, exactly like `ExportQueue` in Swift.
 */
export type ToolSource = 'agent' | 'manual'

export interface ToolContext {
  source: ToolSource
}

const READ_TOOLS = new Set([
  'get_timeline', 'inspect_timeline', 'get_media', 'inspect_media', 'search_media',
  'get_transcript', 'inspect_color', 'list_models', 'get_multicam', 'capture_frame'
])

const HANDLERS: Record<string, Handler> = {
  manage_project: projectImpl.manageProject,

  get_timeline: (args) => ok(buildTimelineView(args)),
  inspect_timeline: timelineImpl.inspectTimeline,
  create_timeline: timelineImpl.createTimeline,
  set_active_timeline: timelineImpl.setActiveTimeline,
  manage_markers: timelineImpl.manageMarkers,
  set_project_settings: timelineImpl.setProjectSettings,
  export_project: (args, ctx) => projectImpl.exportProject(args, ctx),
  manage_exports: projectImpl.manageExports,

  get_media: (args) => ok(buildMediaView(args)),
  inspect_media: mediaImpl.inspectMedia,
  search_media: mediaImpl.searchMedia,
  import_media: mediaImpl.importMedia,
  capture_frame: mediaImpl.captureFrame,
  organize_media: mediaImpl.organizeMedia,

  manage_tracks: clipsImpl.manageTracks,
  manage_clip_links: clipsImpl.manageClipLinks,
  add_clips: clipsImpl.addClips,
  insert_clips: clipsImpl.insertClips,
  move_clips: clipsImpl.moveClips,
  remove_clips: clipsImpl.removeClips,
  split_clips: clipsImpl.splitClips,
  ripple_delete_ranges: clipsImpl.rippleDeleteRanges,
  swap_clip_media: clipsImpl.swapClipMedia,
  set_clip_properties: clipsImpl.setClipProperties,
  copy_clip_settings: clipsImpl.copyClipSettings,
  set_keyframes: clipsImpl.setKeyframes,
  apply_layout: clipsImpl.applyLayout,
  sync_clips: clipsImpl.syncClips,
  undo: () => {
    const name = store.undo()
    if (!name) return err('Nothing to undo.')
    return ok({ undone: name, canUndo: store.canUndo })
  },

  manage_multicam: projectImpl.manageMulticam,
  change_cam: projectImpl.changeCam,
  get_multicam: projectImpl.getMulticam,

  get_transcript: transcriptImpl.getTranscript,
  remove_words: transcriptImpl.removeWords,
  remove_silence: transcriptImpl.removeSilence,
  detect_beats: projectImpl.detectBeats,

  add_texts: textImpl.addTexts,
  update_text: textImpl.updateText,
  add_captions: textImpl.addCaptions,

  apply_color: colorImpl.applyColor,
  apply_effect: colorImpl.applyEffect,
  inspect_color: colorImpl.inspectColor,
  denoise_audio: colorImpl.denoiseAudio,

  list_models: projectImpl.listModels,
  generate_video: projectImpl.generateVideo,
  generate_image: projectImpl.generateImage,
  generate_audio: projectImpl.generateAudio,
  upscale_media: projectImpl.upscaleMedia,

  send_feedback: projectImpl.sendFeedback
}

/**
 * @param source who initiated the call — `agent` (MCP server, in-app agent) or `manual`
 *   (the renderer UI). `agent` blanks are dropped as autofill noise and only `agent`
 *   exports raise a system notification; `manual` calls may pass `null`/`''` to clear a
 *   field and never notify.
 */
export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  source: ToolSource = 'agent'
): Promise<ToolOutput> {
  if (!TOOL_NAMES.has(name)) return err(`Unknown tool: ${name}`)
  const handler = HANDLERS[name]
  if (!handler) return err(`Unknown tool: ${name}`)

  // Drop null/blank autofilled args exactly like the original's droppingAutofilledBlanks.
  // That strip exists to discard LLM autofill noise, where a blank is "I don't care" — but
  // for a renderer-driven call a blank is *intent*: `transitionOut: null` removes the
  // transition and `comment: ''` clears the field. So manual calls keep their blanks.
  const stripBlanks = source === 'agent'
  const cleaned: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args ?? {})) {
    if (v === undefined) continue
    if (stripBlanks && v === null) continue
    if (stripBlanks && typeof v === 'string' && v === '') continue
    cleaned[k] = v
  }

  if (!READ_TOOLS.has(name)) store.highlightClipIds = []
  const beforeRevision = store.revision

  const output = await runAsync(() => handler(cleaned, { source }))

  if (!output.isError && store.revision !== beforeRevision && !READ_TOOLS.has(name)) {
    // A mutation happened — the renderer picks this up through the store's change event.
    store.emit('change', store.snapshot())
  }
  return output
}

export { clipsImpl, mediaImpl, projectImpl, textImpl, colorImpl, timelineImpl }
