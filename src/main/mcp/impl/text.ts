/**
 * Text & caption MCP tools — port of `ToolExecutor+Texts.swift`, `ToolExecutor+Captions.swift`
 * and the placement helpers in `EditorViewModel+MediaLibrary.swift`.
 *
 * Layout math lives in `@shared/textmetrics` so the MCP side and the renderer agree on the
 * auto-fit box; caption clips carry `mediaType: 'caption'` (the port's stand-in for a caption
 * clip) so `get_timeline` summarises them under `captionGroups`.
 */
import fs from 'fs'
import {
  ToolOutput, ToolError, ok, validateUnknownKeys,
  store, resolveClips, newClipId, isVisual, clipEnd,
  Clip, Timeline, Track, Effect
} from '../helpers'
import * as ops from '../../ops'
import {
  FontCase, RGBA, TextAlignment, TextAnimation, TextAnimationPreset, TextFillMode,
  TextStyle, Transform, defaultTextStyle, defaultTransform, makeClip, newId
} from '@shared/model'
import { naturalTextSize } from '@shared/textmetrics'
import { validateLanguage, modelLabel } from '../../analysis/transcript'
import {
  CAPTION_GAP_DEFAULT_SECONDS, CAPTION_GAP_RANGE, adjustedCaptionTiming, captionLineFits,
  captionPhrases, captionTransformFor, censorTranscript, dominantSpeechTrack, specsForPhrases
} from '../../analysis/captions'
import { rowsFor } from './clips'
import { resolveTranscriptionScope, scopeTargets, transcribeTargets } from './transcript'
import { Cue, parseSubtitles } from './media'

type Args = Record<string, unknown>

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

const ADD_TEXTS_KEYS = ['trackIndex', 'startFrame', 'endFrame', 'content', 'style', 'transform', 'animation', 'highlightColor', 'fillMode']
const UPDATE_TEXT_KEYS = ['clipIds', 'captionGroupId', 'content', 'style', 'transform', 'animation', 'highlightColor', 'fillMode']
const ADD_CAPTIONS_KEYS = [
  'style', 'transform', 'censorProfanity', 'language', 'animation', 'highlightColor',
  'maxWords', 'maxCharacters', 'trackIndex', 'maximumGapSeconds', 'subtitleMediaRef'
]

const STYLE_KEYS = [
  'fontName', 'fontSize', 'widthScale', 'heightScale', 'bold', 'italic', 'underline',
  'strikethrough', 'overline', 'tracking', 'lineSpacing', 'fontCase', 'color',
  'alignment', 'outline', 'shadow', 'background', 'blur'
]

const ANIMATION_PRESETS: TextAnimationPreset[] = [
  'popIn', 'slideUp', 'typewriter', 'wordReveal', 'wordSlide', 'highlightPop', 'highlightBlock',
  'fadeIn', 'zoomIn', 'wordFade', 'wordPop', 'wordRise', 'wordBounce', 'wordWave', 'wordSpin'
]
const ANIMATION_AGENT_VALUES = ['off', ...ANIMATION_PRESETS]
const FILL_MODES: TextFillMode[] = ['color', 'footage', 'inverted']
const FONT_CASES: FontCase[] = ['mixed', 'uppercase', 'lowercase']
const ALIGNMENTS: TextAlignment[] = ['left', 'center', 'right']

const FONT_SIZE_RANGE: [number, number] = [12, 300]
const AXIS_SCALE_RANGE: [number, number] = [0.1, 10]
const TRACKING_RANGE: [number, number] = [-20, 100]
const LINE_SPACING_RANGE: [number, number] = [-100, 300]
const BLUR_RANGE: [number, number] = [0, 100]
const OUTLINE_WIDTH_RANGE: [number, number] = [0, 40]
const SHADOW_OFFSET_RANGE: [number, number] = [-200, 200]
const OPACITY_RANGE: [number, number] = [0, 1]
const PADDING_RANGE: [number, number] = [0, 300]
const CENTER_RANGE: [number, number] = [-500, 500]
const CORNER_RADIUS_RANGE: [number, number] = [0, 300]
const TILT_RANGE: [number, number] = [-89, 89]

/** `TextStyle.caption` = `TextStyle(fontSize: AppTheme.Caption.defaultFontSize)`. */
const CAPTION_FONT_SIZE = 48
const CAPTION_CENTER = { x: 0.5, y: 0.9 }
/** `CaptionGapSettings.maximumGapRange` (shared with `analysis/captions`). */
const MAX_GAP_RANGE: [number, number] = CAPTION_GAP_RANGE

// ---------------------------------------------------------------------------
// small validators (mirror ToolExecutor's optionalString / optionalNumber / …)
// ---------------------------------------------------------------------------

const present = (args: Args, key: string): boolean => args[key] !== undefined && args[key] !== null

function pStr(args: Args, key: string, path: string): string | undefined {
  if (!present(args, key)) return undefined
  const v = args[key]
  if (typeof v !== 'string' || !v.trim().length) throw new ToolError(`${path}.${key}: expected non-empty string`)
  return v
}

function pBool(args: Args, key: string, path: string): boolean | undefined {
  if (!present(args, key)) return undefined
  const v = args[key]
  if (typeof v !== 'boolean') throw new ToolError(`${path}.${key}: expected boolean`)
  return v
}

function pNum(args: Args, key: string, path: string, range?: [number, number]): number | undefined {
  if (!present(args, key)) return undefined
  const v = args[key]
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${path}.${key}: expected finite number`)
  if (range && (v < range[0] || v > range[1])) {
    throw new ToolError(`${path}.${key}: must be between ${range[0]} and ${range[1]}`)
  }
  return v
}

function pObj(args: Args, key: string, path: string): Args | undefined {
  if (!present(args, key)) return undefined
  const v = args[key]
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ToolError(`${path}.${key}: expected object`)
  return v as Args
}

function pEnum<T extends string>(args: Args, key: string, path: string, values: readonly T[], expected: string): T | undefined {
  if (!present(args, key)) return undefined
  const v = args[key]
  if (typeof v !== 'string' || !values.includes(v as T)) throw new ToolError(`${path}.${key}: expected ${expected}`)
  return v as T
}

function pPair(args: Args, key: string, path: string, range: [number, number]): { x?: number; y?: number } | undefined {
  const obj = pObj(args, key, path)
  if (!obj) return undefined
  const pairPath = `${path}.${key}`
  validateUnknownKeys(obj, ['x', 'y'], pairPath)
  return { x: pNum(obj, 'x', pairPath, range), y: pNum(obj, 'y', pairPath, range) }
}

interface ParsedColor { value: RGBA; includesOpacity: boolean }

function pColor(args: Args, key: string, path: string): ParsedColor | undefined {
  if (!present(args, key)) return undefined
  const raw = args[key]
  if (typeof raw !== 'string') throw new ToolError(`${path}.${key}: expected string`)
  const digits = raw.trim().replace(/^#+/, '')
  return { value: parseColorHex(raw, `${path}.${key}`), includesOpacity: digits.length === 8 }
}

function parseColorHex(raw: string, path: string): RGBA {
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(raw.trim())
  if (!m) throw new ToolError(`${path}: invalid color '${raw}'. Expected '#RGB', '#RRGGBB', or '#RRGGBBAA'.`)
  let hex = m[1]
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('')
  return {
    r: parseInt(hex.slice(0, 2), 16) / 255,
    g: parseInt(hex.slice(2, 4), 16) / 255,
    b: parseInt(hex.slice(4, 6), 16) / 255,
    a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
  }
}

// ---------------------------------------------------------------------------
// style patch
// ---------------------------------------------------------------------------

interface OutlinePatch { enabled?: boolean; color?: RGBA; width?: number }
interface ShadowPatch {
  enabled?: boolean
  color?: ParsedColor
  opacity?: number
  offsetX?: number
  offsetY?: number
  blur?: number
}
interface BackgroundPatch {
  enabled?: boolean
  color?: ParsedColor
  opacity?: number
  paddingX?: number
  paddingY?: number
  offsetX?: number
  offsetY?: number
  cornerRadius?: number
  outlineColor?: RGBA
  outlineWidth?: number
}
interface StylePatch {
  fontName?: string
  fontSize?: number
  widthScale?: number
  heightScale?: number
  isBold?: boolean
  isItalic?: boolean
  isUnderlined?: boolean
  isStruckThrough?: boolean
  isOverlined?: boolean
  tracking?: number
  lineSpacing?: number
  fontCase?: FontCase
  color?: RGBA
  alignment?: TextAlignment
  blur?: number
  outline?: OutlinePatch
  shadow?: ShadowPatch
  background?: BackgroundPatch
}

const outlineHas = (p?: OutlinePatch): boolean =>
  !!p && (p.enabled !== undefined || p.color !== undefined || p.width !== undefined)
const outlineLayout = (p?: OutlinePatch): boolean => !!p && (p.enabled !== undefined || p.width !== undefined)

const shadowHas = (p?: ShadowPatch): boolean =>
  !!p && (p.enabled !== undefined || p.color !== undefined || p.opacity !== undefined ||
    p.offsetX !== undefined || p.offsetY !== undefined || p.blur !== undefined)
const shadowLayout = (p?: ShadowPatch): boolean =>
  !!p && (p.enabled !== undefined || p.offsetX !== undefined || p.offsetY !== undefined || p.blur !== undefined)

const backgroundHas = (p?: BackgroundPatch): boolean =>
  !!p && (p.enabled !== undefined || p.color !== undefined || p.opacity !== undefined ||
    p.paddingX !== undefined || p.paddingY !== undefined || p.offsetX !== undefined ||
    p.offsetY !== undefined || p.cornerRadius !== undefined || p.outlineColor !== undefined ||
    p.outlineWidth !== undefined)
const backgroundLayout = (p?: BackgroundPatch): boolean =>
  !!p && (p.enabled !== undefined || p.paddingX !== undefined || p.paddingY !== undefined)

function patchHasAnyField(p: StylePatch): boolean {
  return p.fontName !== undefined || p.fontSize !== undefined || p.widthScale !== undefined ||
    p.heightScale !== undefined || p.isBold !== undefined || p.isItalic !== undefined ||
    p.isUnderlined !== undefined || p.isStruckThrough !== undefined || p.isOverlined !== undefined ||
    p.tracking !== undefined || p.lineSpacing !== undefined || p.fontCase !== undefined ||
    p.color !== undefined || p.alignment !== undefined || outlineHas(p.outline) ||
    shadowHas(p.shadow) || backgroundHas(p.background) || p.blur !== undefined
}

function patchAffectsLayout(p: StylePatch): boolean {
  return p.fontName !== undefined || p.fontSize !== undefined || p.widthScale !== undefined ||
    p.heightScale !== undefined || p.isBold !== undefined || p.isItalic !== undefined ||
    p.tracking !== undefined || p.lineSpacing !== undefined || p.fontCase !== undefined ||
    outlineLayout(p.outline) || shadowLayout(p.shadow) || backgroundLayout(p.background)
}

function parseStylePatch(args: Args, path: string): StylePatch | undefined {
  if (!present(args, 'style')) return undefined
  const style = args.style
  if (!style || typeof style !== 'object' || Array.isArray(style)) throw new ToolError(`${path}.style: expected object`)
  return parseStylePatchObject(style as Args, `${path}.style`)
}

function parseStylePatchObject(args: Args, path: string): StylePatch {
  validateUnknownKeys(args, STYLE_KEYS, path)

  const outline = parseOutlinePatch(pObj(args, 'outline', path), `${path}.outline`)
  const shadow = parseShadowPatch(pObj(args, 'shadow', path), `${path}.shadow`)
  const background = parseBackgroundPatch(pObj(args, 'background', path), `${path}.background`)

  const fontCaseRaw = pEnum(args, 'fontCase', path, FONT_CASES, 'mixed, uppercase, or lowercase')
  const alignmentRaw = pEnum(args, 'alignment', path, ALIGNMENTS, 'left, center, or right')

  return {
    fontName: pStr(args, 'fontName', path),
    fontSize: pNum(args, 'fontSize', path, FONT_SIZE_RANGE),
    widthScale: pNum(args, 'widthScale', path, AXIS_SCALE_RANGE),
    heightScale: pNum(args, 'heightScale', path, AXIS_SCALE_RANGE),
    isBold: pBool(args, 'bold', path),
    isItalic: pBool(args, 'italic', path),
    isUnderlined: pBool(args, 'underline', path),
    isStruckThrough: pBool(args, 'strikethrough', path),
    isOverlined: pBool(args, 'overline', path),
    tracking: pNum(args, 'tracking', path, TRACKING_RANGE),
    lineSpacing: pNum(args, 'lineSpacing', path, LINE_SPACING_RANGE),
    fontCase: fontCaseRaw as FontCase | undefined,
    color: pColor(args, 'color', path)?.value,
    alignment: alignmentRaw as TextAlignment | undefined,
    outline,
    shadow,
    background,
    blur: pNum(args, 'blur', path, BLUR_RANGE)
  }
}

function parseOutlinePatch(raw: Args | undefined, path: string): OutlinePatch | undefined {
  if (!raw) return undefined
  validateUnknownKeys(raw, ['enabled', 'color', 'width'], path)
  return {
    enabled: pBool(raw, 'enabled', path),
    color: pColor(raw, 'color', path)?.value,
    width: pNum(raw, 'width', path, OUTLINE_WIDTH_RANGE)
  }
}

function parseShadowPatch(raw: Args | undefined, path: string): ShadowPatch | undefined {
  if (!raw) return undefined
  validateUnknownKeys(raw, ['enabled', 'color', 'opacity', 'offset', 'blur'], path)
  const offset = pPair(raw, 'offset', path, SHADOW_OFFSET_RANGE)
  return {
    enabled: pBool(raw, 'enabled', path),
    color: pColor(raw, 'color', path),
    opacity: pNum(raw, 'opacity', path, OPACITY_RANGE),
    offsetX: offset?.x,
    offsetY: offset?.y,
    blur: pNum(raw, 'blur', path, BLUR_RANGE)
  }
}

function parseBackgroundPatch(raw: Args | undefined, path: string): BackgroundPatch | undefined {
  if (!raw) return undefined
  validateUnknownKeys(raw, ['enabled', 'color', 'opacity', 'padding', 'center', 'cornerRadius', 'outline'], path)
  const padding = pPair(raw, 'padding', path, PADDING_RANGE)
  const center = pPair(raw, 'center', path, CENTER_RANGE)
  const outline = pObj(raw, 'outline', path)
  if (outline) validateUnknownKeys(outline, ['color', 'width'], `${path}.outline`)
  return {
    enabled: pBool(raw, 'enabled', path),
    color: pColor(raw, 'color', path),
    opacity: pNum(raw, 'opacity', path, OPACITY_RANGE),
    paddingX: padding?.x,
    paddingY: padding?.y,
    offsetX: center?.x,
    offsetY: center?.y,
    cornerRadius: pNum(raw, 'cornerRadius', path, CORNER_RADIUS_RANGE),
    outlineColor: outline ? pColor(outline, 'color', `${path}.outline`)?.value : undefined,
    outlineWidth: outline ? pNum(outline, 'width', `${path}.outline`, OUTLINE_WIDTH_RANGE) : undefined
  }
}

function applyStylePatch(patch: StylePatch, style: TextStyle): void {
  if (patch.fontName !== undefined) style.fontName = patch.fontName
  if (patch.fontSize !== undefined) style.fontSize = patch.fontSize
  if (patch.widthScale !== undefined) style.widthScale = patch.widthScale
  if (patch.heightScale !== undefined) style.heightScale = patch.heightScale
  if (patch.isBold !== undefined) style.isBold = patch.isBold
  if (patch.isItalic !== undefined) style.isItalic = patch.isItalic
  if (patch.isUnderlined !== undefined) style.isUnderlined = patch.isUnderlined
  if (patch.isStruckThrough !== undefined) style.isStruckThrough = patch.isStruckThrough
  if (patch.isOverlined !== undefined) style.isOverlined = patch.isOverlined
  if (patch.tracking !== undefined) style.tracking = patch.tracking
  if (patch.lineSpacing !== undefined) style.lineSpacing = patch.lineSpacing
  if (patch.fontCase !== undefined) style.fontCase = patch.fontCase
  if (patch.color !== undefined) style.color = patch.color
  if (patch.alignment !== undefined) style.alignment = patch.alignment
  if (patch.blur !== undefined) style.blur = patch.blur

  const outline = patch.outline
  if (outline) {
    if (outline.enabled !== undefined) style.border.enabled = outline.enabled
    if (outline.color !== undefined) style.border.color = outline.color
    if (outline.width !== undefined) style.border.width = outline.width
  }
  const shadow = patch.shadow
  if (shadow) {
    if (shadow.enabled !== undefined) style.shadow.enabled = shadow.enabled
    if (shadow.color) {
      if (shadow.color.includesOpacity) style.shadow.color = { ...shadow.color.value }
      else style.shadow.color = { ...style.shadow.color, ...rgbOnly(shadow.color.value) }
    }
    if (shadow.opacity !== undefined) style.shadow.color.a = shadow.opacity
    if (shadow.offsetX !== undefined) style.shadow.offsetX = shadow.offsetX
    if (shadow.offsetY !== undefined) style.shadow.offsetY = shadow.offsetY
    if (shadow.blur !== undefined) style.shadow.blur = shadow.blur
  }
  const background = patch.background
  if (background) {
    if (background.enabled !== undefined) style.background.enabled = background.enabled
    if (background.color) {
      if (background.color.includesOpacity) style.background.color = { ...background.color.value }
      else style.background.color = { ...style.background.color, ...rgbOnly(background.color.value) }
    }
    if (background.opacity !== undefined) style.background.color.a = background.opacity
    if (background.paddingX !== undefined) style.background.paddingX = background.paddingX
    if (background.paddingY !== undefined) style.background.paddingY = background.paddingY
    if (background.offsetX !== undefined) style.background.offsetX = background.offsetX
    if (background.offsetY !== undefined) style.background.offsetY = background.offsetY
    if (background.cornerRadius !== undefined) style.background.cornerRadius = background.cornerRadius
    if (background.outlineColor !== undefined) style.background.outlineColor = background.outlineColor
    if (background.outlineWidth !== undefined) style.background.outlineWidth = background.outlineWidth
  }
}

const rgbOnly = (c: RGBA): RGBA => ({ r: c.r, g: c.g, b: c.b, a: 1 })

// ---------------------------------------------------------------------------
// animation / fill mode / transform parsing
// ---------------------------------------------------------------------------

function parseTextAnimation(presetRaw: string | undefined, highlightRaw: string | undefined, path: string): TextAnimation | undefined {
  if (presetRaw === undefined || presetRaw === 'off') return undefined
  if (!ANIMATION_PRESETS.includes(presetRaw as TextAnimationPreset)) {
    throw new ToolError(`${path}: animation must be one of ${ANIMATION_AGENT_VALUES.join(', ')}`)
  }
  const anim: TextAnimation = { preset: presetRaw as TextAnimationPreset, perWordFrames: 6 }
  if (highlightRaw !== undefined) anim.highlight = parseColorHex(highlightRaw, path)
  return anim
}

function parseTextFillMode(raw: string | undefined, path: string): TextFillMode | undefined {
  if (raw === undefined) return undefined
  if (!FILL_MODES.includes(raw as TextFillMode)) {
    throw new ToolError(`${path}.fillMode: expected ${FILL_MODES.join(', ')}`)
  }
  return raw as TextFillMode
}

const DEFAULT_TEXT_ANIMATION = (): TextAnimation => ({ preset: 'none', perWordFrames: 6 })

function setTextFillMode(clip: Clip, mode: TextFillMode, footageMatteColor?: RGBA): void {
  if (mode === 'footage' && clip.textFillMode !== 'footage') {
    const style = clip.textStyle ?? defaultTextStyle()
    style.color = footageMatteColor ?? { r: 0, g: 0, b: 0, a: 1 }
    clip.textStyle = style
  }
  clip.textFillMode = mode === 'color' ? undefined : mode
}

interface ParsedTransform {
  x?: number
  y?: number
  rotation?: number
  rotationX?: number
  rotationY?: number
}

function parseTextTransform(raw: unknown, path: string): ParsedTransform | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError(`${path}: expected object`)
  const args = raw as Args
  validateUnknownKeys(args, ['x', 'y', 'rotation', 'rotationX', 'rotationY'], path)
  const t: ParsedTransform = {
    x: pNum(args, 'x', path),
    y: pNum(args, 'y', path),
    rotation: pNum(args, 'rotation', path),
    rotationX: pNum(args, 'rotationX', path, TILT_RANGE),
    rotationY: pNum(args, 'rotationY', path, TILT_RANGE)
  }
  return t.x !== undefined || t.y !== undefined || t.rotation !== undefined ||
    t.rotationX !== undefined || t.rotationY !== undefined ? t : undefined
}

function textAnchorX(centerX: number, width: number, alignment: TextAlignment): number {
  if (alignment === 'left') return centerX - width / 2
  if (alignment === 'right') return centerX + width / 2
  return centerX
}

function textCenterX(anchorX: number, width: number, alignment: TextAlignment): number {
  if (alignment === 'left') return anchorX + width / 2
  if (alignment === 'right') return anchorX - width / 2
  return anchorX
}

function makeAddTextTransform(
  parsed: ParsedTransform | undefined,
  content: string,
  style: TextStyle,
  canvas: { w: number; h: number }
): Transform | undefined {
  if (!parsed) return undefined
  const natural = naturalTextSize(content, style, canvas.w * 0.9, canvas.h)
  const width = natural.width / canvas.w
  return {
    ...defaultTransform(),
    centerX: parsed.x !== undefined ? textCenterX(parsed.x, width, style.alignment) : 0.5,
    centerY: parsed.y ?? 0.5,
    width,
    height: natural.height / canvas.h,
    rotation: parsed.rotation ?? 0,
    rotationX: parsed.rotationX ?? 0,
    rotationY: parsed.rotationY ?? 0
  }
}

// ---------------------------------------------------------------------------
// blur keyframe helpers (text clips keep blur in `style.blur`)
// ---------------------------------------------------------------------------

const gaussianBlur = (clip: Clip): Effect | undefined =>
  (clip.effects ?? []).find((e) => e.type === 'blur.gaussian')

const hasBlurKeyframes = (clip: Clip): boolean =>
  (gaussianBlur(clip)?.params.radius?.track?.keyframes.length ?? 0) > 0

function clearBlurKeyframes(clip: Clip): void {
  const stack = clip.effects ?? []
  const index = stack.findIndex((e) => e.type === 'blur.gaussian')
  if (index === -1) return
  const next = [...stack]
  const effect = { ...next[index], params: { ...next[index].params } }
  const param = { ...(effect.params.radius ?? {}) }
  delete param.track
  effect.params.radius = param
  if (clip.mediaType === 'text' || clip.mediaType === 'caption' || (param.value ?? 0) === 0) {
    next.splice(index, 1)
  } else {
    next[index] = effect
  }
  clip.effects = next.length ? next : undefined
}

// ---------------------------------------------------------------------------
// placement
// ---------------------------------------------------------------------------

export interface TextClipSpec {
  trackIndex: number
  startFrame: number
  durationFrames: number
  content: string
  style: TextStyle
  transform?: Transform
  animation?: TextAnimation
  fillMode?: TextFillMode
  captionGroupId?: string
  words?: { text: string; startFrame: number; endFrame: number }[]
  /** 'caption' marks the clip as part of a caption group (hidden from normal track rows). */
  mediaType?: 'text' | 'caption'
}

/** Port of `EditorViewModel.placeTextClips`. Returns the created clip ids. */
function placeTextClips(timeline: Timeline, specs: TextClipSpec[], clearExistingRegions = true): string[] {
  if (!specs.length) return []
  const canvasW = timeline.width
  const canvasH = timeline.height
  const createdIds: (string | undefined)[] = new Array(specs.length).fill(undefined)

  let order: number[]
  if (clearExistingRegions) {
    const grouped = new Map<number, number[]>()
    specs.forEach((spec, i) => {
      const bucket = grouped.get(spec.trackIndex) ?? []
      bucket.push(i)
      grouped.set(spec.trackIndex, bucket)
    })
    order = []
    for (const bucket of grouped.values()) {
      bucket.sort((a, b) => specs[a].startFrame - specs[b].startFrame)
      order.push(...bucket)
    }
  } else {
    order = specs.map((_, i) => i)
  }

  const touched = new Set<number>()
  for (const i of order) {
    const spec = specs[i]
    const track = timeline.tracks[spec.trackIndex]
    if (!track) continue
    const start = Math.max(0, spec.startFrame)
    const duration = Math.max(1, spec.durationFrames)
    if (clearExistingRegions) ops.clearRegion(track, start, start + duration)

    let transform = spec.transform
    if (!transform) {
      const natural = naturalTextSize(spec.content, spec.style, canvasW * 0.9, canvasH)
      const w = natural.width / canvasW
      const h = natural.height / canvasH
      transform = { ...defaultTransform(), centerX: (1 - w) / 2, centerY: (1 - h) / 2, width: w, height: h }
    }

    const mediaType = spec.mediaType ?? 'text'
    const clip = makeClip({
      id: newClipId(),
      mediaRef: '',
      mediaType,
      sourceClipType: mediaType,
      startFrame: start,
      durationFrames: duration,
      transform,
      textContent: spec.content,
      textStyle: spec.style
    })
    if (spec.captionGroupId) clip.captionGroupId = spec.captionGroupId
    if (spec.words) clip.wordTimings = spec.words
    if (spec.animation) clip.textAnimation = spec.animation
    if (spec.fillMode) setTextFillMode(clip, spec.fillMode, spec.style.color)

    track.clips.push(clip)
    ops.sortClips(track)
    createdIds[i] = clip.id
    touched.add(spec.trackIndex)
  }

  if (clearExistingRegions) {
    for (const index of touched) ops.sortClips(timeline.tracks[index])
  } else {
    for (const index of touched) ops.sortClips(timeline.tracks[index])
  }
  return createdIds.filter((id): id is string => !!id)
}

function fitTextClipToContentIfNeeded(clip: Clip, canvasW: number, canvasH: number): boolean {
  if (clip.mediaType !== 'text' && clip.mediaType !== 'caption') return false
  const natural = naturalTextSize(
    clip.textContent ?? ' ',
    clip.textStyle ?? defaultTextStyle(),
    canvasW * 0.9,
    canvasH
  )
  const needW = natural.width / canvasW
  const needH = natural.height / canvasH
  const currentW = clip.transform.width
  const currentH = clip.transform.height
  if (Math.abs(needW - currentW) < 0.0001 && Math.abs(needH - currentH) < 0.0001) return false

  const topLeftX = clip.transform.centerX - currentW / 2
  const topLeftY = clip.transform.centerY - currentH / 2
  const cy = topLeftY + currentH / 2
  const alignment = (clip.textStyle ?? defaultTextStyle()).alignment
  let cx: number
  if (alignment === 'left') cx = topLeftX + needW / 2
  else if (alignment === 'right') cx = topLeftX + currentW - needW / 2
  else cx = topLeftX + currentW / 2

  const track = clip.scaleTrack
  if (track && currentW > 0 && currentH > 0) {
    clip.scaleTrack = {
      ...track,
      keyframes: track.keyframes.map((kf) => ({
        ...kf,
        value: { a: kf.value.a * (needW / currentW), b: kf.value.b * (needH / currentH) }
      }))
    }
  }
  clip.transform = { ...clip.transform, centerX: cx, centerY: cy, width: needW, height: needH }
  return true
}

// ---------------------------------------------------------------------------
// add_texts
// ---------------------------------------------------------------------------

interface PartialTextSpec {
  trackId?: string
  startFrame: number
  durationFrames: number
  content: string
  style: TextStyle
  transform?: Transform
  animation?: TextAnimation
  fillMode?: TextFillMode
}

export const addTexts = (args: Args): ToolOutput => {
  validateUnknownKeys(args, ['entries'], 'add_texts')
  const rawEntries = args.entries
  if (!Array.isArray(rawEntries) || !rawEntries.length) throw new ToolError("Missing or empty 'entries' array")

  const timeline = store.activeTimeline()
  const canvas = { w: timeline.width, h: timeline.height }
  const partials: PartialTextSpec[] = []

  rawEntries.forEach((raw, index) => {
    const path = `entries[${index}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError(`${path} must be an object`)
    const entry = raw as Args
    validateUnknownKeys(entry, ADD_TEXTS_KEYS, path)

    const trackIndex = pNum(entry, 'trackIndex', path)
    if (trackIndex !== undefined && !Number.isInteger(trackIndex)) throw new ToolError(`${path}.trackIndex: expected an integer`)
    const startFrame = pNum(entry, 'startFrame', path)
    if (startFrame === undefined) throw new ToolError(`Missing required argument: startFrame`)
    const endFrame = pNum(entry, 'endFrame', path)
    if (endFrame === undefined) throw new ToolError(`Missing required argument: endFrame`)
    const content = pStr(entry, 'content', path)
    if (content === undefined) throw new ToolError(`Missing required argument: content`)

    let trackId: string | undefined
    if (trackIndex !== undefined) {
      if (trackIndex < 0 || trackIndex >= timeline.tracks.length) {
        throw new ToolError(`${path}: track index ${trackIndex} out of range (0..${timeline.tracks.length - 1})`)
      }
      if (!isVisual(timeline.tracks[trackIndex].type)) {
        throw new ToolError(`${path}: track ${trackIndex} is an audio track; text requires a video/image/text track`)
      }
      trackId = timeline.tracks[trackIndex].id
    }
    if (startFrame < 0) throw new ToolError(`${path}: startFrame must be >= 0 (got ${startFrame})`)
    if (endFrame <= startFrame) {
      throw new ToolError(`${path}: endFrame (${endFrame}) must be greater than startFrame (${startFrame})`)
    }

    const stylePatch = parseStylePatch(entry, path)
    const fillMode = parseTextFillMode(pStr(entry, 'fillMode', path), path)
    const style = defaultTextStyle()
    if (stylePatch) applyStylePatch(stylePatch, style)
    if (fillMode === 'footage' && (!stylePatch || stylePatch.color === undefined)) {
      style.color = { r: 0, g: 0, b: 0, a: 1 }
    }

    partials.push({
      trackId,
      startFrame,
      durationFrames: endFrame - startFrame,
      content,
      style,
      transform: makeAddTextTransform(parseTextTransform(entry.transform, `${path}.transform`), content, style, canvas),
      animation: parseTextAnimation(pStr(entry, 'animation', path), pStr(entry, 'highlightColor', path), path),
      fillMode
    })
  })

  // All-or-none: a new track at index 0 would shift any explicit indices.
  const omitted = partials.filter((p) => p.trackId === undefined).length
  if (omitted !== 0 && omitted !== partials.length) {
    throw new ToolError(
      `Mixed trackIndex: ${omitted} of ${partials.length} entries omitted trackIndex. Either set it on every ` +
      'entry or omit it on every entry (to auto-create a shared new track).'
    )
  }

  const trackIdsBefore = new Set(timeline.tracks.map((t) => t.id))
  const actionName = partials.length === 1 ? 'Add Text (Agent)' : 'Add Texts (Agent)'
  const createdIds = store.perform(actionName, () => {
    let createdTrack: Track | undefined
    // Auto-created text track goes BEHIND existing visuals (firstFreeIndex), matching
    // add_clips — not on top of everything at index 0.
    if (omitted === partials.length) createdTrack = ops.createTrackAt(timeline, ops.firstFreeIndex('video', timeline), 'video')

    const specs: TextClipSpec[] = []
    for (const p of partials) {
      const trackId = createdTrack ? createdTrack.id : p.trackId
      const trackIndex = timeline.tracks.findIndex((t) => t.id === trackId)
      if (trackIndex === -1) continue
      specs.push({
        trackIndex,
        startFrame: p.startFrame,
        durationFrames: p.durationFrames,
        content: p.content,
        style: p.style,
        transform: p.transform,
        animation: p.animation,
        fillMode: p.fillMode
      })
    }

    const ids = placeTextClips(timeline, specs)
    if (!ids.length) {
      if (createdTrack) {
        const at = timeline.tracks.indexOf(createdTrack)
        if (at !== -1) timeline.tracks.splice(at, 1)
      }
      throw new ToolError('Failed to place any text clips')
    }
    return ids
  })

  const createdTracks = timeline.tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => !trackIdsBefore.has(track.id))
    .map(({ track, index }) => ({ trackId: track.id, index, label: track.name ?? `V${index + 1}`, type: track.type }))

  const usedTracks = new Set(
    rowsFor(timeline, createdIds).map((r) => r.trackIndex)
  )
  const notes: string[] = []
  if (createdTracks.length) {
    const at = createdTracks[0].index
    notes.push(`New track created at index ${at} (behind existing visuals — track 0 renders on top).`)
    notes.push('Track indices shifted — re-read get_timeline before the next index-based call.')
  }

  return ok({
    clips: rowsFor(timeline, createdIds),
    ...(createdTracks.length ? { createdTracks } : {}),
    ...(notes.length ? { notes } : {}),
    summary: `Added ${createdIds.length} text clip${createdIds.length === 1 ? '' : 's'} ` +
      `on ${createdTracks.length ? 'a new video track behind existing visuals' : `${usedTracks.size} existing track(s)`}.`
  })
}

// ---------------------------------------------------------------------------
// update_text
// ---------------------------------------------------------------------------

export const updateText = (args: Args): ToolOutput => {
  validateUnknownKeys(args, UPDATE_TEXT_KEYS, 'update_text')
  const timeline = store.activeTimeline()

  const hasContent = args.content !== undefined && args.content !== null
  let content: string | undefined
  if (hasContent) {
    if (typeof args.content !== 'string') throw new ToolError('update_text.content: expected String')
    content = args.content
  }

  let clipIds: string[] = []
  if (args.clipIds !== undefined && args.clipIds !== null) {
    if (!Array.isArray(args.clipIds)) throw new ToolError('clipIds: expected an array.')
    clipIds = args.clipIds.map((x) => String(x))
  }
  const groupId = pStr(args, 'captionGroupId', 'update_text')
  if (groupId) {
    const groupIds = captionGroupClipIds(timeline, groupId)
    if (!groupIds.length) throw new ToolError(`No caption clips found for captionGroupId: ${groupId}`)
    const seen = new Set(clipIds)
    for (const id of groupIds) if (!seen.has(id)) { seen.add(id); clipIds.push(id) }
  }
  if (!clipIds.length) throw new ToolError("Provide a non-empty 'clipIds' array or a 'captionGroupId'")

  const stylePatch = parseStylePatch(args, 'update_text')
  const transform = parseTextTransform(args.transform, 'update_text.transform')
  const rawAnimation = pStr(args, 'animation', 'update_text')
  const animation = parseTextAnimation(rawAnimation, pStr(args, 'highlightColor', 'update_text'), 'update_text')
  const shouldSetAnimation = rawAnimation !== undefined
  const highlightOnly = shouldSetAnimation
    ? undefined
    : (args.highlightColor !== undefined && args.highlightColor !== null
        ? parseColorHex(String(args.highlightColor), 'update_text')
        : undefined)
  const fillMode = parseTextFillMode(pStr(args, 'fillMode', 'update_text'), 'update_text')

  const hasAnyField = stylePatch ? patchHasAnyField(stylePatch) : false
  if (!hasContent && !hasAnyField && !transform && !shouldSetAnimation && !highlightOnly && !fillMode) {
    throw new ToolError('update_text needs at least one text property to apply')
  }

  const targets = resolveClips(timeline, clipIds).map(({ track, clip }) => ({ track, clip, clipId: clip.id }))
  for (const { clip, clipId } of targets) {
    if (clip.mediaType !== 'text' && clip.mediaType !== 'caption') {
      throw new ToolError(`update_text only applies to text clips: ${clipId} is ${clip.mediaType}`)
    }
  }

  const notes: string[] = []
  if (hasContent) {
    const cleared = targets.filter(({ clip }) => clip.wordTimings !== undefined && clip.textContent !== content)
    if (cleared.length) {
      notes.push(`Content change cleared word timings on ${cleared.length} clip${cleared.length === 1 ? '' : 's'} — karaoke highlighting falls back to plain text there.`)
    }
  }
  if (transform?.rotation !== undefined) {
    const cleared = targets.filter(({ clip }) => clip.rotationTrack !== undefined).map(({ clipId }) => clipId)
    if (cleared.length) notes.push(`Static rotation cleared existing rotation keyframes on: ${cleared.join(', ')}.`)
  }
  if (stylePatch?.blur !== undefined) {
    const cleared = targets.filter(({ clip }) => hasBlurKeyframes(clip)).map(({ clipId }) => clipId)
    if (cleared.length) notes.push(`Static blur cleared existing blur keyframes on: ${cleared.join(', ')}.`)
  }

  const before = targets.map(({ clip }) => JSON.stringify(clip))
  const actionName = clipIds.length === 1 ? 'Update Text (Agent)' : 'Update Texts (Agent)'
  const shouldFit = hasContent || (stylePatch ? patchAffectsLayout(stylePatch) : false)
  const canvasW = timeline.width
  const canvasH = timeline.height

  store.perform(actionName, () => {
    for (const { clip } of targets) {
      const originalStyle = clip.textStyle ?? defaultTextStyle()
      const originalAnchorX = textAnchorX(clip.transform.centerX, clip.transform.width, originalStyle.alignment)

      if (content !== undefined) {
        if (clip.textContent !== content) clip.wordTimings = undefined
        clip.textContent = content
      }
      if (stylePatch && hasAnyField) {
        const style = clip.textStyle ?? defaultTextStyle()
        applyStylePatch(stylePatch, style)
        clip.textStyle = style
        if (stylePatch.blur !== undefined) clearBlurKeyframes(clip)
      }
      if (shouldFit) fitTextClipToContentIfNeeded(clip, canvasW, canvasH)

      const updatedStyle = clip.textStyle ?? defaultTextStyle()
      if (shouldFit || stylePatch?.alignment !== undefined || transform?.x !== undefined) {
        clip.transform = {
          ...clip.transform,
          centerX: textCenterX(transform?.x ?? originalAnchorX, clip.transform.width, updatedStyle.alignment)
        }
      }
      if (transform?.y !== undefined) clip.transform = { ...clip.transform, centerY: transform.y }
      if (transform?.rotation !== undefined) {
        clip.transform = { ...clip.transform, rotation: transform.rotation }
        clip.rotationTrack = undefined
      }
      if (transform?.rotationX !== undefined) clip.transform = { ...clip.transform, rotationX: transform.rotationX }
      if (transform?.rotationY !== undefined) clip.transform = { ...clip.transform, rotationY: transform.rotationY }

      if (shouldSetAnimation) {
        if (animation) {
          const current = clip.textAnimation ?? DEFAULT_TEXT_ANIMATION()
          current.preset = animation.preset
          if (animation.highlight) current.highlight = animation.highlight
          clip.textAnimation = current
        } else {
          clip.textAnimation = undefined
        }
      }
      if (highlightOnly) {
        const anim = clip.textAnimation ?? DEFAULT_TEXT_ANIMATION()
        anim.highlight = highlightOnly
        clip.textAnimation = anim
      }
      if (fillMode) setTextFillMode(clip, fillMode, stylePatch?.color)
    }
  })

  const changed = targets.some(({ clip }, i) => JSON.stringify(clip) !== before[i])
  return ok({
    clips: rowsFor(timeline, clipIds),
    changed,
    ...(notes.length ? { notes } : {}),
    summary: changed
      ? `Updated ${clipIds.length} text clip${clipIds.length === 1 ? '' : 's'}.`
      : 'No change — the provided properties already matched.'
  })
}

function captionGroupClipIds(timeline: Timeline, groupId: string): string[] {
  const ids: string[] = []
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.captionGroupId === groupId && (clip.mediaType === 'text' || clip.mediaType === 'caption')) {
        ids.push(clip.id)
      }
    }
  }
  return ids
}

// ---------------------------------------------------------------------------
// add_captions
// ---------------------------------------------------------------------------

function captionLimit(key: string, args: Args): number | undefined {
  if (!present(args, key)) return undefined
  const v = args[key]
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new ToolError(`add_captions: ${key} must be an integer >= 1.`)
  }
  return v
}

function captionTransform(content: string, style: TextStyle, timeline: Timeline): Transform {
  const natural = naturalTextSize(content, style, timeline.width * 0.9, timeline.height)
  return {
    ...defaultTransform(),
    centerX: CAPTION_CENTER.x,
    centerY: CAPTION_CENTER.y,
    width: natural.width / timeline.width,
    height: natural.height / timeline.height
  }
}

interface TimedCaption { spec: TextClipSpec; originalDurationFrames: number }

const captionEnd = (spec: TextClipSpec): number => spec.startFrame + spec.durationFrames

/** Port of `CaptionSpecBuilder.resolveOverlap` — with zero gap settings only collisions resolve. */
function resolveOverlaps(captions: TimedCaption[]): void {
  for (let i = 1; i < captions.length; i++) {
    const previous = captions[i - 1]
    const next = captions[i]
    const previousEnd = captionEnd(previous.spec)
    if (next.spec.startFrame >= previousEnd) continue

    if (next.spec.startFrame <= previous.spec.startFrame) {
      previous.spec.durationFrames = 1
      next.spec.startFrame = captionEnd(previous.spec)
      continue
    }
    const overlap = previousEnd - next.spec.startFrame
    if (overlap === 1 && previous.originalDurationFrames < next.originalDurationFrames) {
      next.spec.startFrame = previousEnd
      continue
    }
    previous.spec.durationFrames = next.spec.startFrame - previous.spec.startFrame
  }
}

/** Port of `CaptionSpecBuilder.build(cues:)` — honors the file's authored timing. */
function cueSpecs(cues: Cue[], timeline: Timeline): { specs: TextClipSpec[]; captionGroupId: string } {
  const style = { ...defaultTextStyle(), fontSize: CAPTION_FONT_SIZE }
  const captionGroupId = newId('cap')
  const specs: TextClipSpec[] = cues.map((cue) => ({
    trackIndex: 0,
    startFrame: Math.round(cue.startSeconds * timeline.fps),
    durationFrames: Math.max(1, Math.round(cue.endSeconds * timeline.fps) - Math.round(cue.startSeconds * timeline.fps)),
    content: cue.text,
    style,
    transform: captionTransform(cue.text, style, timeline),
    captionGroupId,
    mediaType: 'caption' as const
  }))
  const captions = specs.map((spec) => ({ spec, originalDurationFrames: spec.durationFrames }))
  captions.sort((a, b) => (a.spec.startFrame === b.spec.startFrame ? 0 : a.spec.startFrame - b.spec.startFrame))
  resolveOverlaps(captions)
  return { specs: captions.map((c) => c.spec), captionGroupId }
}

export const addCaptions = async (args: Args): Promise<ToolOutput> => {
  validateUnknownKeys(args, ADD_CAPTIONS_KEYS, 'add_captions')

  if (present(args, 'subtitleMediaRef')) {
    const ref = args.subtitleMediaRef
    if (typeof ref !== 'string' || !ref.length) {
      throw new ToolError('add_captions: subtitleMediaRef must be a non-empty media asset id string.')
    }
    const extra = Object.keys(args).filter((k) => k !== 'subtitleMediaRef' && present(args, k)).sort()
    if (extra.length) {
      throw new ToolError(
        `add_captions: subtitleMediaRef uses the file's text, timing, and default styling as-is; remove ${extra.join(', ')}.`
      )
    }
    return importSubtitleCaptions(ref)
  }

  // Parameters, validated in the original executor's order.
  const stylePatch = parseStylePatch(args, 'add_captions')
  const style: TextStyle = { ...defaultTextStyle(), fontSize: CAPTION_FONT_SIZE }
  if (stylePatch) applyStylePatch(stylePatch, style)

  const parsedTransform = parseTextTransform(args.transform, 'add_captions.transform')
  const center = { x: CAPTION_CENTER.x, y: CAPTION_CENTER.y }
  if (parsedTransform?.x !== undefined) center.x = parsedTransform.x
  if (parsedTransform?.y !== undefined) center.y = parsedTransform.y

  const rawAnimation = pStr(args, 'animation', 'add_captions')
  const animation = parseTextAnimation(rawAnimation, pStr(args, 'highlightColor', 'add_captions'), 'add_captions')

  const maxWords = captionLimit('maxWords', args)
  const maxCharacters = captionLimit('maxCharacters', args)
  const censor = pBool(args, 'censorProfanity', 'add_captions') ?? false

  let maximumGapSeconds = CAPTION_GAP_DEFAULT_SECONDS
  if (present(args, 'maximumGapSeconds')) {
    const v = args.maximumGapSeconds
    if (typeof v !== 'number' || !Number.isFinite(v) || v < MAX_GAP_RANGE[0] || v > MAX_GAP_RANGE[1]) {
      throw new ToolError(
        `add_captions: maximumGapSeconds must be a finite number from ${MAX_GAP_RANGE[0]} through ${MAX_GAP_RANGE[1]}.`
      )
    }
    maximumGapSeconds = v
  }

  const timeline = store.activeTimeline()
  const scope = resolveTranscriptionScope(args, timeline, 'add_captions')

  let language: string | undefined
  const languageRaw = pStr(args, 'language', 'add_captions')
  if (languageRaw !== undefined) {
    try {
      language = validateLanguage(languageRaw, 'add_captions')
    } catch (e) {
      throw new ToolError((e as Error).message)
    }
  }

  let targets = scopeTargets(scope, timeline)
  if (!targets.length) throw new ToolError('No audio clips to caption.')

  const { frags, byMediaRef, skipped } = await transcribeTargets(targets, timeline, language)
  if (!byMediaRef.size) throw new ToolError(skipped[0]?.reason ?? 'No speech detected to caption.')
  if (censor) {
    for (const [ref, t] of byMediaRef) byMediaRef.set(ref, censorTranscript(t))
  }

  // Automatic scope: keep only the track that speaks the most — camera audio
  // plus a separate mic would otherwise caption the same words twice
  // (`EditorViewModel.dominantSpeechTrack`).
  let active = frags.filter((f) => byMediaRef.has(f.clip.mediaRef))
  if (scope.kind === 'automatic') {
    const winner = dominantSpeechTrack(active, (ref) => byMediaRef.get(ref), timeline.fps)
    active = winner === null ? [] : active.filter((f) => f.trackIndex === winner)
  }

  const captionGroupId = newId('cap')
  let specs: TextClipSpec[] = []
  for (const frag of active) {
    const transcript = byMediaRef.get(frag.clip.mediaRef)
    if (!transcript) continue
    const phrases = captionPhrases(
      frag.clip, transcript, timeline.fps, maxWords, maxCharacters,
      (text) => captionLineFits(text, style, timeline.width, timeline.height)
    )
    if (!phrases.length) continue
    specs.push(...specsForPhrases(
      phrases, frag.clip, 0, timeline.fps, style, captionGroupId, animation,
      (text) => captionTransformFor(text, style, center, timeline.width, timeline.height)
    ).map((spec) => ({ ...spec, mediaType: 'caption' as const })))
  }

  specs = adjustedCaptionTiming(specs, { maximumGapSeconds }, timeline.fps, timelineTotalFrames(timeline))
  if (!specs.length) throw new ToolError('No speech detected to caption.')

  const createdIds = store.perform('Generate Captions (Agent)', () => {
    const track = ops.createTrackAt(timeline, 0, 'video')
    const ids = placeTextClips(timeline, specs, false)
    if (!ids.length) {
      timeline.tracks.splice(timeline.tracks.indexOf(track), 1)
      throw new ToolError('No speech detected to caption.')
    }
    // `Transform Captions (Agent)` commit: anchor X + rotation are only fully
    // known once every caption box exists.
    applyCaptionTransformAdjustments(timeline, ids, parsedTransform, style.alignment)
    return ids
  })

  const rows = rowsFor(timeline, createdIds)
  const start = rows.reduce((m, r) => Math.min(m, r.startFrame), Number.MAX_SAFE_INTEGER)
  const end = rows.reduce((m, r) => Math.max(m, r.endFrame), 0)
  const preview = specs.map((s) => s.content).join(' ').slice(0, 120)

  return ok({
    captionGroupId,
    clipCount: createdIds.length,
    frameRange: { startFrame: start, endFrame: end },
    style: {
      fontSize: style.fontSize,
      color: style.color,
      alignment: style.alignment,
      centerX: center.x,
      centerY: center.y
    },
    textPreview: preview,
    transcriptionSource: 'local',
    model: modelLabel(language),
    clips: rows,
    createdTracks: [{ trackId: timeline.tracks[0].id, index: 0, label: timeline.tracks[0].name ?? 'V1', type: timeline.tracks[0].type }],
    ...(skipped.length ? { skipped } : {}),
    notes: ['Track indices shifted — re-read get_timeline before the next index-based call.'],
    summary:
      `Generated ${createdIds.length} caption clip${createdIds.length === 1 ? '' : 's'} from speech ` +
      'as one group on a new top track.'
  })
}

/** `Timeline.totalFrames` — the last frame any clip occupies. */
function timelineTotalFrames(timeline: Timeline): number {
  let max = 0
  for (const track of timeline.tracks) {
    for (const clip of track.clips) max = Math.max(max, clipEnd(clip))
  }
  return max
}

/** The executor's `commitClipProperties` pass: anchor X + rotation on placed captions. */
function applyCaptionTransformAdjustments(
  timeline: Timeline,
  ids: string[],
  parsed: ParsedTransform | undefined,
  alignment: TextAlignment
): void {
  if (!parsed) return
  if (parsed.x === undefined && parsed.rotation === undefined &&
      parsed.rotationX === undefined && parsed.rotationY === undefined) return
  for (const id of ids) {
    const hit = ops.findClip(timeline, id)
    if (!hit) continue
    const clip = hit.clip
    const t = { ...clip.transform }
    if (parsed.x !== undefined) t.centerX = textCenterX(parsed.x, t.width, alignment)
    if (parsed.rotation !== undefined) {
      t.rotation = parsed.rotation
      clip.rotationTrack = undefined
    }
    if (parsed.rotationX !== undefined) t.rotationX = parsed.rotationX
    if (parsed.rotationY !== undefined) t.rotationY = parsed.rotationY
    clip.transform = t
  }
}

function importSubtitleCaptions(mediaRef: string): ToolOutput {
  const entry = store.manifest.entries.find((e) => e.id === mediaRef)
  if (!entry) throw new ToolError(`add_captions: media asset not found: ${mediaRef}`)
  if ((entry.type as string) !== 'subtitle') {
    throw new ToolError(`add_captions: '${mediaRef}' is ${entry.type}, not a subtitle file. Omit subtitleMediaRef to caption spoken audio.`)
  }
  const file = store.resolveSource(entry)
  if (!fs.existsSync(file)) throw new ToolError(`add_captions: the subtitle file for '${mediaRef}' is offline.`)

  let content: string
  try {
    content = fs.readFileSync(file, 'utf8')
  } catch (e) {
    throw new ToolError(`add_captions: failed to read the subtitle file: ${(e as Error).message}`)
  }
  const cues = parseSubtitles(content)
  if (!cues.length) throw new ToolError('add_captions: The subtitle file contains no captions.')

  const timeline = store.activeTimeline()
  const { specs, captionGroupId } = cueSpecs(cues, timeline)

  const actionName = 'Add Captions (Agent)'
  const createdIds = store.perform(actionName, () => {
    const track = ops.createTrackAt(timeline, 0, 'video')
    const ids = placeTextClips(timeline, specs, false)
    if (!ids.length) {
      timeline.tracks.splice(timeline.tracks.indexOf(track), 1)
      throw new ToolError('add_captions: failed to place any caption clips')
    }
    return ids
  })

  const rows = rowsFor(timeline, createdIds)
  const start = rows.reduce((m, r) => Math.min(m, r.startFrame), Number.MAX_SAFE_INTEGER)
  const end = rows.reduce((m, r) => Math.max(m, r.endFrame), 0)
  const preview = specs.map((s) => s.content).join(' ').slice(0, 120)

  return ok({
    captionGroupId,
    clipCount: createdIds.length,
    frameRange: { startFrame: start, endFrame: end },
    style: { fontSize: CAPTION_FONT_SIZE, color: '#ffffff', alignment: 'center', centerX: CAPTION_CENTER.x, centerY: CAPTION_CENTER.y },
    textPreview: preview,
    clips: rows,
    createdTracks: [{ trackId: timeline.tracks[0].id, index: 0, label: timeline.tracks[0].name ?? 'V1', type: timeline.tracks[0].type }],
    notes: ['Track indices shifted — re-read get_timeline before the next index-based call.'],
    summary: `Imported ${createdIds.length} caption clip${createdIds.length === 1 ? '' : 's'} from '${mediaRef}' as one group on a new top track.`
  })
}
