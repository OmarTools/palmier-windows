/**
 * Palmier Pro document model — TypeScript port of the Swift `Codable` model.
 *
 * Wire compatibility rules preserved from the original:
 *  - optionals are OMITTED from JSON when null/undefined
 *  - non-optionals with defaults are ALWAYS written, even at default value
 *  - string enums serialize to their raw value
 *  - all timeline positions/durations are integer PROJECT frames (never seconds)
 *  - keyframe `frame` values are CLIP-RELATIVE offsets
 *  - `volumeTrack` values are dB; `Clip.volume` is linear gain
 *  - `Transform` / `Crop` are normalized 0..1 canvas/source space
 */

export type ClipType = 'video' | 'audio' | 'text' | 'image' | 'caption' | 'generator' | 'sequence'

export type BlendMode =
  | 'normal' | 'darken' | 'multiply' | 'colorBurn' | 'lighten' | 'screen' | 'colorDodge'
  | 'overlay' | 'softLight' | 'hardLight' | 'difference' | 'exclusion'
  | 'hue' | 'saturation' | 'color' | 'luminosity'

export type Interpolation = 'linear' | 'hold' | 'smooth'

export type TextFillMode = 'color' | 'footage' | 'inverted'

// The original ships the first eight; the Windows port adds eight more (Fade In,
// Zoom In per line; Word Fade/Pop/Rise/Bounce/Wave/Spin per word) so the gallery
// covers the standard caption-animation vocabulary.
export type TextAnimationPreset =
  | 'none' | 'popIn' | 'slideUp' | 'typewriter'
  | 'wordReveal' | 'wordSlide' | 'highlightPop' | 'highlightBlock'
  | 'fadeIn' | 'zoomIn'
  | 'wordFade' | 'wordPop' | 'wordRise' | 'wordBounce' | 'wordWave' | 'wordSpin'

export type FontCase = 'mixed' | 'uppercase' | 'lowercase'
export type TextAlignment = 'left' | 'center' | 'right'

export type VideoLayout =
  | 'full' | 'side_by_side' | 'top_bottom'
  | 'pip_bottom_right' | 'pip_bottom_left' | 'pip_top_right' | 'pip_top_left'
  | 'grid_2x2' | 'grid_3x3' | 'grid_4x4'
  | 'main_sidebar' | 'three_up' | 'three_stack'

// ---------------------------------------------------------------------------
// Keyframes
// ---------------------------------------------------------------------------

export interface AnimPair { a: number; b: number }

export interface Keyframe<T = number> {
  frame: number
  value: T
  /** always written; default smooth */
  interpolationOut: Interpolation
}

export interface KeyframeTrack<T = number> {
  keyframes: Keyframe<T>[]
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

export interface Transform {
  centerX: number
  centerY: number
  width: number
  height: number
  /** clockwise degrees */
  rotation: number
  rotationX: number
  rotationY: number
  flipHorizontal: boolean
  flipVertical: boolean
}

export interface Crop {
  left: number
  top: number
  right: number
  bottom: number
}

export function defaultTransform(): Transform {
  return {
    centerX: 0.5, centerY: 0.5, width: 1, height: 1,
    rotation: 0, rotationX: 0, rotationY: 0,
    flipHorizontal: false, flipVertical: false
  }
}

export function defaultCrop(): Crop {
  return { left: 0, top: 0, right: 0, bottom: 0 }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

export interface RGBA { r: number; g: number; b: number; a: number }

export interface TextStyleShadow {
  enabled: boolean
  color: RGBA
  offsetX: number
  offsetY: number
  blur: number
}

/** The outline object's JSON key inside TextStyle is `border`. */
export interface TextStyleOutline {
  enabled: boolean
  color: RGBA
  width: number
}

export interface TextStyleBackground {
  enabled: boolean
  color: RGBA
  paddingX: number
  paddingY: number
  cornerRadius: number
  offsetX: number
  offsetY: number
  outlineColor: RGBA
  outlineWidth: number
}

export interface TextStyle {
  fontName: string
  fontSize: number
  fontScale: number
  widthScale: number
  heightScale: number
  tracking: number
  lineSpacing: number
  fontCase: FontCase
  isBold: boolean
  isItalic: boolean
  isUnderlined: boolean
  isStruckThrough: boolean
  isOverlined: boolean
  color: RGBA
  alignment: TextAlignment
  blur: number
  shadow: TextStyleShadow
  background: TextStyleBackground
  border: TextStyleOutline
}

export const TEXT_REFERENCE_CANVAS_HEIGHT = 1080

export function defaultTextStyle(): TextStyle {
  return {
    fontName: 'Helvetica',
    fontSize: 96,
    fontScale: 1,
    widthScale: 1,
    heightScale: 1,
    tracking: 0,
    lineSpacing: 0,
    fontCase: 'mixed',
    isBold: false,
    isItalic: false,
    isUnderlined: false,
    isStruckThrough: false,
    isOverlined: false,
    color: { r: 1, g: 1, b: 1, a: 1 },
    alignment: 'center',
    blur: 0,
    shadow: { enabled: false, color: { r: 0, g: 0, b: 0, a: 0.6 }, offsetX: 0, offsetY: -2, blur: 6 },
    background: {
      enabled: false, color: { r: 0, g: 0, b: 0, a: 0.6 },
      paddingX: 0, paddingY: 0, cornerRadius: 0, offsetX: 0, offsetY: 0,
      outlineColor: { r: 0, g: 0, b: 0, a: 1 }, outlineWidth: 0
    },
    border: { enabled: false, color: { r: 0, g: 0, b: 0, a: 1 }, width: 4 }
  }
}

export interface TextAnimation {
  preset: TextAnimationPreset
  perWordFrames: number
  highlight?: RGBA
}

export interface WordTiming {
  text: string
  /** absolute timeline frames */
  startFrame: number
  endFrame: number
}

// ---------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------

export interface EffectParam {
  value?: number
  /** LUT `path`, curve JSON blobs */
  string?: string
  track?: KeyframeTrack<number>
}

export interface Effect {
  id: string
  type: string
  enabled: boolean
  params: Record<string, EffectParam>
}

// ---------------------------------------------------------------------------
// Transitions (extension over the original — additive, ignored by older readers)
// ---------------------------------------------------------------------------

export type TransitionType = 'crossDissolve' | 'dipToColor' | 'wipeLeft' | 'wipeRight'

export interface ClipTransition {
  type: TransitionType
  durationFrames: number
  color?: RGBA
}

// ---------------------------------------------------------------------------
// Clip
// ---------------------------------------------------------------------------

export interface Clip {
  id: string
  mediaRef: string
  startFrame: number
  durationFrames: number

  mediaType: ClipType
  sourceClipType: ClipType
  trimStartFrame: number
  trimEndFrame: number
  speed: number
  /** linear gain */
  volume: number
  fadeInFrames: number
  fadeOutFrames: number
  fadeInInterpolation: Interpolation
  fadeOutInterpolation: Interpolation
  opacity: number
  transform: Transform
  crop: Crop
  edgeRounding: number
  edgeSoftness: number

  linkGroupId?: string
  captionGroupId?: string
  multicamGroupId?: string

  textContent?: string
  textStyle?: TextStyle
  textAnimation?: TextAnimation
  wordTimings?: WordTiming[]
  /** omitted when `color` */
  textFillMode?: TextFillMode

  opacityTrack?: KeyframeTrack<number>
  positionTrack?: KeyframeTrack<AnimPair>
  scaleTrack?: KeyframeTrack<AnimPair>
  rotationTrack?: KeyframeTrack<number>
  cropTrack?: KeyframeTrack<Crop>
  volumeTrack?: KeyframeTrack<number>

  effects?: Effect[]
  blendMode?: BlendMode

  transitionOut?: ClipTransition
}

export function makeClip(partial: Partial<Clip> & Pick<Clip, 'id' | 'mediaRef' | 'startFrame' | 'durationFrames'>): Clip {
  return {
    mediaType: 'video',
    sourceClipType: 'video',
    trimStartFrame: 0,
    trimEndFrame: 0,
    speed: 1,
    volume: 1,
    fadeInFrames: 0,
    fadeOutFrames: 0,
    fadeInInterpolation: 'linear',
    fadeOutInterpolation: 'linear',
    opacity: 1,
    transform: defaultTransform(),
    crop: defaultCrop(),
    edgeRounding: 0,
    edgeSoftness: 0,
    ...partial
  }
}

export const clipEnd = (c: Clip): number => c.startFrame + c.durationFrames

// ---------------------------------------------------------------------------
// Track / Marker / Timeline
// ---------------------------------------------------------------------------

export interface Track {
  id: string
  type: ClipType
  name?: string
  muted: boolean
  hidden: boolean
  syncLocked: boolean
  clips: Clip[]
  displayHeight: number
}

export function makeTrack(partial: Partial<Track> & Pick<Track, 'id' | 'type'>): Track {
  return { name: undefined, muted: false, hidden: false, syncLocked: true, clips: [], displayHeight: 44, ...partial }
}

export type MarkerStatus = 'open' | 'review' | 'resolved'

export interface TimelineMarker {
  id: string
  name: string
  startFrame: number
  durationFrames: number
  color: RGBA
  comment: string
  status: MarkerStatus
}

export interface TimelineViewState {
  playheadFrame: number
  zoom?: number
  scrollX?: number
}

export interface Timeline {
  id: string
  name: string
  fps: number
  width: number
  height: number
  settingsConfigured: boolean
  folderId?: string
  tracks: Track[]
  markers: TimelineMarker[]
}

export function makeTimeline(partial: Partial<Timeline> & Pick<Timeline, 'id'>): Timeline {
  return {
    name: 'Timeline 1', fps: 30, width: 1920, height: 1080,
    settingsConfigured: false, folderId: undefined, tracks: [], markers: [], ...partial
  }
}

export interface SpeakerRegistryEntry {
  id: number
  name: string
  color: number[]
  centroid: number[]
}

export interface ProjectFile {
  timelines: Timeline[]
  activeTimelineId?: string
  openTimelineIds?: string[]
  viewStates?: Record<string, TimelineViewState>
  speakers?: SpeakerRegistryEntry[]
  multicamGroups?: MulticamGroup[]
}

// ---------------------------------------------------------------------------
// Media manifest
// ---------------------------------------------------------------------------

export type MediaSource =
  | { external: { absolutePath: string } }
  | { project: { relativePath: string } }

export interface GenerationInput {
  prompt: string
  model: string
  duration: number
  aspectRatio: string
  resolution?: string
  quality?: string
  imageURLs?: string[]
  numImages?: number
  voice?: string
  lyrics?: string
  styleInstructions?: string
  instrumental?: boolean
  targetLanguage?: string
  multilingual?: boolean
  generateAudio?: boolean
  referenceAudioURLs?: string[]
  referenceImageURLs?: string[]
  referenceVideoURLs?: string[]
  referenceImageAssetIds?: string[]
  referenceVideoAssetIds?: string[]
  referenceAudioAssetIds?: string[]
  backendJobId?: string
  resultURLs?: string[]
  createdAt?: number
}

export interface MediaImportInput {
  sourceURL?: string
  sourcePath?: string
  createdAt?: number
}

export interface MediaManifestEntry {
  id: string
  name: string
  type: ClipType
  source: MediaSource
  duration: number
  generationInput?: GenerationInput
  sourceWidth?: number
  sourceHeight?: number
  sourceFPS?: number
  hasAudio?: boolean
  folderId?: string
  cachedRemoteURL?: string
  cachedRemoteURLExpiresAt?: number
  generationStatus?: string
  importInput?: MediaImportInput
}

export interface MediaFolder {
  id: string
  name: string
  parentFolderId?: string
}

export interface MediaManifest {
  version: number
  entries: MediaManifestEntry[]
  folders: MediaFolder[]
}

export function emptyManifest(): MediaManifest {
  return { version: 2, entries: [], folders: [] }
}

// ---------------------------------------------------------------------------
// Project settings mismatch
// ---------------------------------------------------------------------------

/**
 * The renderer-side gate result for `project:placementCheck` — the port of
 * `EditorViewModel.ProjectSettingsAction`. `proceed` may have silently adopted the
 * clip's settings (first clip ever); `mismatch` carries the values the Clip Settings
 * Mismatch sheet shows and "Change to Match" applies.
 */
export type ProjectSettingsPlacementCheck =
  | { action: 'proceed' }
  | { action: 'mismatch'; clipFPS: number; clipWidth: number; clipHeight: number }

// ---------------------------------------------------------------------------
// Multicam
// ---------------------------------------------------------------------------

export interface MulticamMember {
  id: string
  mediaRef: string
  kind: 'angle' | 'mic' | 'both'
  angleLabel: string
  sync: { offsetSeconds: number; confidence: number; locked: boolean }
}

export interface MulticamGroup {
  id: string
  name: string
  members: MulticamMember[]
  masterMemberId: string
}

// ---------------------------------------------------------------------------
// Serialization helpers (Codable emulation)
// ---------------------------------------------------------------------------

/** Drop null/undefined so optionals are omitted exactly like Swift's encodeIfPresent. */
export function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k] = v
  }
  return out as Partial<T>
}

export function encodeTransform(t: Transform): Transform {
  // custom encode(to:) writes these keys in this exact order, always present
  return {
    centerX: t.centerX, centerY: t.centerY, width: t.width, height: t.height,
    rotation: t.rotation, rotationX: t.rotationX, rotationY: t.rotationY,
    flipHorizontal: t.flipHorizontal, flipVertical: t.flipVertical
  }
}

export function decodeTransform(raw: any): Transform {
  const t = defaultTransform()
  if (!raw || typeof raw !== 'object') return t
  if (typeof raw.width === 'number') t.width = raw.width
  if (typeof raw.height === 'number') t.height = raw.height
  if (typeof raw.centerX === 'number') t.centerX = raw.centerX
  else if (typeof raw.x === 'number') t.centerX = raw.x + t.width - 0.5 // legacy key
  if (typeof raw.centerY === 'number') t.centerY = raw.centerY
  else if (typeof raw.y === 'number') t.centerY = raw.y + t.height - 0.5 // legacy key
  if (typeof raw.rotation === 'number') t.rotation = raw.rotation
  if (typeof raw.rotationX === 'number') t.rotationX = raw.rotationX
  if (typeof raw.rotationY === 'number') t.rotationY = raw.rotationY
  t.flipHorizontal = !!raw.flipHorizontal
  t.flipVertical = !!raw.flipVertical
  return t
}

export function decodeClip(raw: any): Clip {
  const id: string = typeof raw?.id === 'string' ? raw.id : newId()
  const mediaRef: string = String(raw?.mediaRef ?? '')
  const startFrame: number = Math.trunc(Number(raw?.startFrame ?? 0))
  const durationFrames: number = Math.trunc(Number(raw?.durationFrames ?? 0))
  const clip = makeClip({ id, mediaRef, startFrame, durationFrames })

  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  const int = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : d)

  if (typeof raw?.mediaType === 'string') clip.mediaType = raw.mediaType
  if (typeof raw?.sourceClipType === 'string') clip.sourceClipType = raw.sourceClipType
  clip.trimStartFrame = int(raw?.trimStartFrame, 0)
  clip.trimEndFrame = int(raw?.trimEndFrame, 0)
  clip.speed = num(raw?.speed, 1)
  clip.volume = num(raw?.volume, 1)
  clip.fadeInFrames = int(raw?.fadeInFrames, 0)
  clip.fadeOutFrames = int(raw?.fadeOutFrames, 0)
  if (raw?.fadeInInterpolation) clip.fadeInInterpolation = raw.fadeInInterpolation
  if (raw?.fadeOutInterpolation) clip.fadeOutInterpolation = raw.fadeOutInterpolation
  clip.opacity = num(raw?.opacity, 1)
  clip.transform = decodeTransform(raw?.transform)
  clip.crop = { ...defaultCrop(), ...(raw?.crop ?? {}) }
  clip.edgeRounding = raw?.edgeRounding >= 0 && raw?.edgeRounding <= 1 ? raw.edgeRounding : 0
  clip.edgeSoftness = raw?.edgeSoftness >= 0 && raw?.edgeSoftness <= 1 ? raw.edgeSoftness : 0

  if (typeof raw?.linkGroupId === 'string') clip.linkGroupId = raw.linkGroupId
  if (typeof raw?.captionGroupId === 'string') clip.captionGroupId = raw.captionGroupId
  if (typeof raw?.multicamGroupId === 'string') clip.multicamGroupId = raw.multicamGroupId
  if (typeof raw?.textContent === 'string') clip.textContent = raw.textContent
  if (raw?.textStyle) clip.textStyle = decodeTextStyle(raw.textStyle)
  if (raw?.textAnimation) clip.textAnimation = raw.textAnimation
  if (Array.isArray(raw?.wordTimings)) clip.wordTimings = raw.wordTimings
  if (typeof raw?.textFillMode === 'string') clip.textFillMode = raw.textFillMode

  if (raw?.opacityTrack) clip.opacityTrack = raw.opacityTrack
  if (raw?.positionTrack) clip.positionTrack = raw.positionTrack
  if (raw?.scaleTrack) clip.scaleTrack = raw.scaleTrack
  if (raw?.rotationTrack) clip.rotationTrack = raw.rotationTrack
  if (raw?.cropTrack) clip.cropTrack = raw.cropTrack
  if (raw?.volumeTrack) clip.volumeTrack = raw.volumeTrack

  if (Array.isArray(raw?.effects) && raw.effects.length) clip.effects = raw.effects
  if (typeof raw?.blendMode === 'string') clip.blendMode = raw.blendMode
  if (raw?.transitionOut) clip.transitionOut = raw.transitionOut

  return clip
}

export function encodeClip(c: Clip): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: c.id,
    mediaRef: c.mediaRef,
    startFrame: c.startFrame,
    durationFrames: c.durationFrames,
    mediaType: c.mediaType,
    sourceClipType: c.sourceClipType,
    trimStartFrame: c.trimStartFrame,
    trimEndFrame: c.trimEndFrame,
    speed: c.speed,
    volume: c.volume,
    fadeInFrames: c.fadeInFrames,
    fadeOutFrames: c.fadeOutFrames,
    fadeInInterpolation: c.fadeInInterpolation,
    fadeOutInterpolation: c.fadeOutInterpolation,
    opacity: c.opacity,
    transform: encodeTransform(c.transform),
    crop: { left: c.crop.left, top: c.crop.top, right: c.crop.right, bottom: c.crop.bottom },
    edgeRounding: c.edgeRounding,
    edgeSoftness: c.edgeSoftness
  }
  assignIf(out, 'linkGroupId', c.linkGroupId)
  assignIf(out, 'captionGroupId', c.captionGroupId)
  assignIf(out, 'multicamGroupId', c.multicamGroupId)
  assignIf(out, 'textContent', c.textContent)
  assignIf(out, 'textStyle', c.textStyle ? encodeTextStyle(c.textStyle) : undefined)
  assignIf(out, 'textAnimation', c.textAnimation)
  assignIf(out, 'wordTimings', c.wordTimings)
  assignIf(out, 'textFillMode', c.textFillMode)
  assignIf(out, 'opacityTrack', c.opacityTrack)
  assignIf(out, 'positionTrack', c.positionTrack)
  assignIf(out, 'scaleTrack', c.scaleTrack)
  assignIf(out, 'rotationTrack', c.rotationTrack)
  assignIf(out, 'cropTrack', c.cropTrack)
  assignIf(out, 'volumeTrack', c.volumeTrack)
  assignIf(out, 'effects', c.effects && c.effects.length ? c.effects : undefined)
  assignIf(out, 'blendMode', c.blendMode)
  assignIf(out, 'transitionOut', c.transitionOut)
  return out
}

function assignIf(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined && value !== null) target[key] = value
}

export function decodeTextStyle(raw: any): TextStyle {
  const s = defaultTextStyle()
  if (!raw || typeof raw !== 'object') return s
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  if (typeof raw.fontName === 'string') s.fontName = raw.fontName
  s.fontSize = num(raw.fontSize, s.fontSize)
  s.fontScale = num(raw.fontScale, s.fontScale)
  s.widthScale = num(raw.widthScale, s.widthScale)
  s.heightScale = num(raw.heightScale, s.heightScale)
  s.tracking = num(raw.tracking, s.tracking)
  s.lineSpacing = num(raw.lineSpacing, s.lineSpacing)
  if (typeof raw.fontCase === 'string') s.fontCase = raw.fontCase
  s.isBold = !!raw.isBold
  s.isItalic = !!raw.isItalic
  s.isUnderlined = !!raw.isUnderlined
  s.isStruckThrough = !!raw.isStruckThrough
  s.isOverlined = !!raw.isOverlined
  if (raw.color) s.color = { r: num(raw.color.r, 1), g: num(raw.color.g, 1), b: num(raw.color.b, 1), a: num(raw.color.a, 1) }
  if (typeof raw.alignment === 'string') s.alignment = raw.alignment
  s.blur = num(raw.blur, 0)
  if (raw.shadow) {
    s.shadow = {
      enabled: !!raw.shadow.enabled,
      color: raw.shadow.color ? { r: num(raw.shadow.color.r, 0), g: num(raw.shadow.color.g, 0), b: num(raw.shadow.color.b, 0), a: num(raw.shadow.color.a, 0.6) } : { r: 0, g: 0, b: 0, a: 0.6 },
      offsetX: num(raw.shadow.offsetX, 0), offsetY: num(raw.shadow.offsetY, -2), blur: num(raw.shadow.blur, 6)
    }
  }
  if (raw.background) {
    s.background = {
      enabled: !!raw.background.enabled,
      color: raw.background.color ? { r: num(raw.background.color.r, 0), g: num(raw.background.color.g, 0), b: num(raw.background.color.b, 0), a: num(raw.background.color.a, 0.6) } : s.background.color,
      paddingX: num(raw.background.paddingX, 0), paddingY: num(raw.background.paddingY, 0),
      cornerRadius: num(raw.background.cornerRadius, 0), offsetX: num(raw.background.offsetX, 0), offsetY: num(raw.background.offsetY, 0),
      outlineColor: raw.background.outlineColor ? { r: num(raw.background.outlineColor.r, 1), g: num(raw.background.outlineColor.g, 1), b: num(raw.background.outlineColor.b, 1), a: num(raw.background.outlineColor.a, 1) } : s.background.outlineColor,
      outlineWidth: num(raw.background.outlineWidth, 0)
    }
  }
  const border = raw.border ?? raw.outline
  if (border) {
    s.border = {
      enabled: !!border.enabled,
      color: border.color ? { r: num(border.color.r, 0), g: num(border.color.g, 0), b: num(border.color.b, 0), a: num(border.color.a, 1) } : s.border.color,
      width: num(border.width, 4)
    }
  }
  return s
}

export function encodeTextStyle(s: TextStyle): TextStyle {
  return s
}

export function decodeTrack(raw: any): Track {
  const id = typeof raw?.id === 'string' ? raw.id : newId()
  const type: ClipType = (typeof raw?.type === 'string' ? raw.type : 'video') as ClipType
  const t = makeTrack({ id, type })
  if (typeof raw?.name === 'string') t.name = normalizeTrackName(raw.name)
  t.muted = !!raw?.muted
  t.hidden = !!raw?.hidden
  t.syncLocked = raw?.syncLocked === undefined ? true : !!raw.syncLocked
  if (Array.isArray(raw?.clips)) {
    // Swift `try?` semantics: one corrupt clip discards the entire array.
    try {
      t.clips = raw.clips.map((c: any) => {
        const clip = decodeClip(c)
        if (typeof c?.mediaRef !== 'string') throw new Error('corrupt clip')
        return clip
      })
    } catch {
      t.clips = []
    }
  }
  const dh = typeof raw?.displayHeight === 'number' ? raw.displayHeight : 44
  t.displayHeight = Math.min(200, Math.max(32, dh))
  return t
}

export function encodeTrack(t: Track): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: t.id, type: t.type, muted: t.muted, hidden: t.hidden,
    syncLocked: t.syncLocked, clips: t.clips.map(encodeClip), displayHeight: t.displayHeight
  }
  assignIf(out, 'name', t.name)
  return out
}

export function normalizeTrackName(name: string): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 80 || /[\r\n\x00-\x1f]/.test(trimmed)) return undefined
  return trimmed
}

export function decodeTimeline(raw: any): Timeline {
  const t = makeTimeline({ id: typeof raw?.id === 'string' && raw.id ? raw.id : newId() })
  if (typeof raw?.name === 'string') t.name = raw.name
  if (typeof raw?.fps !== 'number') throw new Error('timeline: missing fps')
  if (typeof raw?.width !== 'number') throw new Error('timeline: missing width')
  if (typeof raw?.height !== 'number') throw new Error('timeline: missing height')
  t.fps = Math.trunc(raw.fps)
  t.width = Math.trunc(raw.width)
  t.height = Math.trunc(raw.height)
  t.settingsConfigured = !!raw?.settingsConfigured
  if (typeof raw?.folderId === 'string') t.folderId = raw.folderId
  if (!Array.isArray(raw?.tracks)) throw new Error('timeline: missing tracks')
  t.tracks = raw.tracks.map(decodeTrack)
  // Swift `try?` over the whole array: any single bad marker ⇒ empty array
  if (Array.isArray(raw?.markers)) {
    try {
      t.markers = raw.markers.map((m: any) => {
        if (typeof m?.id !== 'string' || typeof m?.name !== 'string') throw new Error('bad marker')
        return {
          id: m.id,
          name: String(m.name).slice(0, 120),
          startFrame: Math.trunc(Number(m.startFrame ?? 0)),
          durationFrames: Math.trunc(Number(m.durationFrames ?? 0)),
          color: m.color ?? { r: 0, g: 0.478, b: 1, a: 1 },
          comment: String(m.comment ?? '').slice(0, 4000),
          status: (m.status ?? 'open') as MarkerStatus
        }
      })
    } catch {
      t.markers = []
    }
  }
  return t
}

export function encodeTimeline(t: Timeline): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: t.id, name: t.name, fps: t.fps, width: t.width, height: t.height,
    settingsConfigured: t.settingsConfigured,
    tracks: t.tracks.map(encodeTrack), markers: t.markers
  }
  assignIf(out, 'folderId', t.folderId)
  return out
}

export function decodeProjectFile(raw: any): ProjectFile {
  if (Array.isArray(raw?.timelines)) {
    const timelines: Timeline[] = []
    for (const t of raw.timelines) timelines.push(decodeTimeline(t))
    if (!timelines.length) throw new Error('project has no timelines')
    const pf: ProjectFile = { timelines }
    if (typeof raw.activeTimelineId === 'string') pf.activeTimelineId = raw.activeTimelineId
    if (Array.isArray(raw.openTimelineIds)) pf.openTimelineIds = raw.openTimelineIds
    if (raw.viewStates && typeof raw.viewStates === 'object') pf.viewStates = raw.viewStates
    if (Array.isArray(raw.speakers)) pf.speakers = raw.speakers
    if (Array.isArray(raw.multicamGroups)) pf.multicamGroups = raw.multicamGroups
    // `EditorViewModel.applyProjectFile` — the open-tab list is rebuildable state: drop ids
    // for timelines the project no longer carries, and force the active id into the list
    // (with nothing left, the one timeline is open and active).
    if (!pf.activeTimelineId || !timelines.some((t) => t.id === pf.activeTimelineId)) {
      pf.activeTimelineId = timelines[0].id
    }
    const open: string[] = []
    for (const id of Array.isArray(raw.openTimelineIds) ? raw.openTimelineIds : []) {
      if (typeof id === 'string' && timelines.some((t) => t.id === id) && !open.includes(id)) {
        open.push(id)
      }
    }
    if (!open.includes(pf.activeTimelineId)) open.push(pf.activeTimelineId)
    pf.openTimelineIds = open
    return pf
  }
  // Legacy fallback: bare Timeline at the root.
  const t = decodeTimeline(raw)
  return { timelines: [t], activeTimelineId: t.id, openTimelineIds: [t.id] }
}

export function encodeProjectFile(pf: ProjectFile): Record<string, unknown> {
  const out: Record<string, unknown> = { timelines: pf.timelines.map(encodeTimeline) }
  assignIf(out, 'activeTimelineId', pf.activeTimelineId)
  assignIf(out, 'openTimelineIds', pf.openTimelineIds)
  assignIf(out, 'viewStates', pf.viewStates)
  assignIf(out, 'speakers', pf.speakers)
  assignIf(out, 'multicamGroups', pf.multicamGroups)
  return out
}

export function decodeManifest(raw: any): MediaManifest {
  if (!raw || typeof raw !== 'object') return emptyManifest()
  return {
    version: typeof raw.version === 'number' ? raw.version : 1,
    entries: Array.isArray(raw.entries) ? raw.entries : [],
    folders: Array.isArray(raw.folders) ? raw.folders : []
  }
}

// ---------------------------------------------------------------------------
// ids — short-id prefixes match the original (asset-, clip-, track-, tl-…)
// ---------------------------------------------------------------------------

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

export function newId(prefix = ''): string {
  let s = ''
  for (let i = 0; i < 8; i++) s += ID_ALPHABET[Math.floor(Math.random() * ID_ALPHABET.length)]
  return prefix ? `${prefix}${s}` : s
}

export const ID_PREFIXES = {
  asset: 'a', clip: 'c', track: 't', timeline: 'tl', marker: 'm', folder: 'f', group: 'g'
} as const
