// FFmpeg timeline exporter.
//
// buildFilterGraph() is a pure function: given a timeline + media manifest +
// export options it returns the complete ffmpeg argument vector (minus the
// executable itself), any warnings about approximations it had to make, and any
// temp files that must be written to disk before the run and deleted after
// (drawtext textfile= payloads and generated .cube LUTs). Keeping it pure makes
// the compositing pipeline testable without spawning a process.
//
// Chain order (mirrors FrameRenderer.swift):
//   trim -> crop -> effects -> edge -> transform(scale/flip/rotate) -> opacity -> blend -> stack
// Tracks are iterated in REVERSE so track 0 (topmost) is composited last.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  Clip,
  Effect,
  MediaManifest,
  MediaManifestEntry,
  ProjectFile,
  RGBA,
  TextStyle,
  Timeline,
  Track,
  Transform,
} from '@shared/model'
import { EFFECT_BY_ID, resolveParamValue, sampleTrack } from '@shared/effects'
import { measureText } from '@shared/textmetrics'
import type { ExportJobRow } from '@shared/api'
import { resolveFfmpeg } from '../ffmpeg'
import { DENOISE_NR } from '../analysis/denoiseBake'
import { evenSize, storageDir, writePackage } from '../store'
import { roundedMaskPng } from './edgeMask'
import { prepareTextLayers, type TextLayerAsset } from './textLayers'

// ---------------------------------------------------------------- types

export type ExportJobStatus =
  | 'waiting'
  | 'preparing'
  | 'exporting'
  | 'canceling'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'queued'

export type ExportMode = 'palmier' | 'xml' | 'fcpxml' | 'video' | 'audio'
export type ExportCodec = 'H.264' | 'H.265' | 'ProRes' | 'HEVC 10-bit HDR'

/** `ExportFormat.isHDR` - the HEVC Main10 BT.2020 HLG codec. */
export function isHdrCodec(codec?: string): boolean {
  return /hdr|10-bit/i.test((codec ?? '').trim())
}

/** `FCPXMLVersion.allCases` - the literal allow-list Resolve/FCP gate import on. */
export const FCPXML_VERSIONS = ['1.10', '1.11', '1.12', '1.13', '1.14'] as const

/**
 * `ExportJobSource` in `Export/ExportQueue.swift` — only `.agent` exports post a system
 * notification (the manual export sheet is already on screen).
 */
export type ExportSource = 'agent' | 'manual'

/** Rendered frame size of a completed media export (the `size:` of `exportComplete`). */
export interface ExportOutputSize {
  width: number
  height: number
}

export interface ExportJob {
  jobId: string
  filename: string
  path: string
  mode: ExportMode
  codec: ExportCodec
  status: ExportJobStatus
  progress: number
  warnings: string[]
  /** who queued the job: the agent/MCP (`agent`) or the in-app Export sheet (`manual`) */
  source: ExportSource
  /** `ExportJob.createdAt` — wall-clock enqueue time, shown as the queue row timestamp. */
  createdAt: number
  /** frame size actually produced, once known (media exports only) */
  outputSize?: ExportOutputSize
  error?: string
  startedAt?: number
  finishedAt?: number
}

export interface ExportOptions {
  mode?: string
  format?: string
  codec?: string
  fps?: number
  resolution?: string
  quality?: string
  overwrite?: boolean
  includeAudio?: boolean
  includeVideo?: boolean
  filters?: boolean
  fcpxmlTarget?: string
  /** FCPXML `version` attribute (allow-list 1.10-1.14, default 1.10) */
  fcpxmlVersion?: string
  timelineId?: string
  /**
   * Export only this project-frame window (video mode). The window is shifted to
   * start at output frame 0; source trims advance by the same frames × clip speed.
   */
  rangeStartFrame?: number
  rangeEndFrame?: number
  /** base directory for `project:` manifest sources (defaults to none) */
  projectPath?: string
  /** media ids known to carry an audio stream (probed by the queue) */
  audioMediaIds?: ReadonlySet<string>
  /**
   * Exact transparent text rasters prepared by the editor renderer, keyed by clip id.
   * When absent (no editor window, dry-run failure) text clips fall back to drawtext.
   */
  textLayers?: ReadonlyMap<string, TextLayerAsset>
  /** warnings from `prepareTextLayers` (fallback/frozen pose), seeded into the graph */
  textLayerWarnings?: readonly string[]
}

export interface TempFile {
  path: string
  content: string | Buffer
}

export interface FilterGraph {
  args: string[]
  warnings: string[]
  tempFiles: TempFile[]
  /** output duration the graph renders (range-sliced timeline length) */
  durationFrames: number
  /** the filtergraph text itself — args carry `-filter_complex_script <path>` instead
   *  (Windows CreateProcess line-length limit), so callers/tests read it here */
  filterGraph: string
  /** length of the filtergraph text — the old inline `-filter_complex` limit's unit */
  graphChars: number
}

interface GraphCtx {
  fps: number
  width: number
  height: number
  warnings: string[]
  tempFiles: TempFile[]
  /** text clips carrying an animation preset: preset -> count (aggregated warning) */
  animatedText: Map<string, number>
  /** resolved source path -> ffmpeg input index */
  mediaInputs: Map<string, number>
  /** input index -> path ('' for lavfi inputs) */
  inputPaths: string[]
  /** media ids registered for video layers */
  videoMediaIds: Set<string>
}

// ---------------------------------------------------------------- helpers

function uid(len = 8): string {
  return createHash('sha1').update(`${Date.now()}-${Math.random()}-${os.tmpdir()}`).digest('hex').slice(0, len)
}

function n(v: number): string {
  if (!Number.isFinite(v)) return '0'
  return String(Math.round(v * 1e6) / 1e6)
}

function round(v: number, places = 4): number {
  const f = 10 ** places
  return Math.round(v * f) / f
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

function clamp01(v: number): number {
  return clamp(v, 0, 1)
}

function dedupe(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of list) if (!seen.has(s)) (seen.add(s), out.push(s))
  return out
}

/** Visual tracks carry video/text; audio tracks carry audio. */
function isAudioTrack(t: Track): boolean {
  return t.type === 'audio'
}

function isTextClip(clip: Clip): boolean {
  return clip.mediaType === 'text' || clip.mediaType === 'caption'
}

function clipDurationFrames(clip: Clip): number {
  return Math.max(0, Math.round(clip.durationFrames))
}

function clipEndFrame(clip: Clip): number {
  return Math.max(0, Math.round(clip.startFrame) + clipDurationFrames(clip))
}

function timelineEndFrames(timeline: Timeline): number {
  let max = 0
  for (const t of timeline.tracks) for (const c of t.clips) max = Math.max(max, clipEndFrame(c))
  return Math.max(1, max)
}

function resolveEntrySource(entry: MediaManifestEntry, projectPath?: string): string | null {
  if ('external' in entry.source) return entry.source.external.absolutePath
  const rel = entry.source.project.relativePath
  if (!projectPath) return null
  // `projectPath` is the `.palmier` package DIRECTORY (`store.projectPath`),
  // and `relativePath` is relative to that directory (`media/foo.png`), so it
  // joins directly. `path.dirname` here pointed one level above the package and
  // made every project-owned asset (matte, bytes import, capture_frame) vanish.
  return path.resolve(projectPath, rel)
}

function findEntry(manifest: MediaManifest, id: string): MediaManifestEntry | undefined {
  return manifest.entries.find((e) => e.id === id)
}

function rgbaHex(c: RGBA): string {
  const h = (x: number): string => Math.round(clamp01(x) * 255).toString(16).padStart(2, '0').toUpperCase()
  return `0x${h(c.r)}${h(c.g)}${h(c.b)}`
}

function hsvHex(h01: number): string {
  const h = ((h01 % 1) + 1) % 1
  const x = h * 6
  const f = x - Math.floor(x)
  const seq = [
    [1, f, 0],
    [1 - f, 1, 0],
    [0, 1, f],
    [0, 1 - f, 1],
    [f, 0, 1],
    [1, 0, 1 - f],
  ][Math.floor(x) % 6]
  const to = (v: number): string => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0').toUpperCase()
  return `0x${to(seq[0])}${to(seq[1])}${to(seq[2])}`
}

// ---------------------------------------------------------------- effects

/** inline: appended to the layer chain. work: labelled split/blend segment
 *  with {{IN}}/{{OUT}} placeholders. null: skipped (warning already pushed). */
type Eff = { kind: 'inline'; filter: string } | { kind: 'work'; template: string } | null

function pval(fx: Effect, key: string, frame = 0): number {
  const spec = EFFECT_BY_ID[fx.type]?.params[key]
  return resolveParamValue(fx.params, key, fx.type, frame) ?? (spec ? spec.def : 0)
}

function pstr(fx: Effect, key: string): string | undefined {
  return fx.params?.[key]?.string
}

function hasKeyframeTrack(fx: Effect): boolean {
  for (const p of Object.values(fx.params ?? {})) if (p?.track?.keyframes?.length) return true
  return false
}

function curvesPointString(points: { x: number; y: number }[] | undefined): string | null {
  if (!Array.isArray(points) || points.length < 2) return null
  const pts = points
    .map((p) => ({ x: clamp01(Number(p.x)), y: clamp01(Number(p.y)) }))
    .sort((a, b) => a.x - b.x)
  return pts.map((p) => `${round(p.x)}/${round(p.y)}`).join(' ')
}

/** colorbalance shadow/mid/high offsets derived from the grade wheels'
 *  luma-neutral chroma offsets + master scalars (ColorWheels.swift). */
function wheelsToBalance(fx: Effect, ctx: GraphCtx): string | null {
  const chroma = (x: number, y: number): [number, number, number] => {
    const r = Math.min(1, Math.hypot(x, y))
    if (r <= 1e-6) return [0, 0, 0]
    const hh = (((Math.atan2(y, x) / (2 * Math.PI)) % 1) + 1) % 1
    const s = hh * 6
    const f = s - Math.floor(s)
    const seq = [
      [1, f, 0],
      [1 - f, 1, 0],
      [0, 1, f],
      [0, 1 - f, 1],
      [f, 0, 1],
      [1, 0, 1 - f],
    ][Math.floor(s) % 6]
    const mean = (seq[0] + seq[1] + seq[2]) / 3
    return [(seq[0] - mean) * r, (seq[1] - mean) * r, (seq[2] - mean) * r]
  }
  const liftM = pval(fx, 'lift_m')
  const gammaM = pval(fx, 'gamma_m')
  const gainM = pval(fx, 'gain_m')
  const lc = chroma(pval(fx, 'lift_x'), pval(fx, 'lift_y'))
  const gc = chroma(pval(fx, 'gamma_x'), pval(fx, 'gamma_y'))
  const hc = chroma(pval(fx, 'gain_x'), pval(fx, 'gain_y'))
  const rs = clamp(liftM + lc[0] * 0.2, -1, 1)
  const gs = clamp(liftM + lc[1] * 0.2, -1, 1)
  const bs = clamp(liftM + lc[2] * 0.2, -1, 1)
  const rm = clamp(gammaM * (1 + gc[0] * 0.35) - 1, -1, 1)
  const gm = clamp(gammaM * (1 + gc[1] * 0.35) - 1, -1, 1)
  const bm = clamp(gammaM * (1 + gc[2] * 0.35) - 1, -1, 1)
  const rh = clamp(gainM * (1 + hc[0] * 0.35) - 1, -1, 1)
  const gh = clamp(gainM * (1 + hc[1] * 0.35) - 1, -1, 1)
  const bh = clamp(gainM * (1 + hc[2] * 0.35) - 1, -1, 1)
  if (![rs, gs, bs, rm, gm, bm, rh, gh, bh].some((v) => Math.abs(v) > 1e-4)) return null
  ctx.warnings.push('effect "Color Wheels" approximated with colorbalance (approx)')
  return (
    `colorbalance=rs=${n(round(rs, 4))}:gs=${n(round(gs, 4))}:bs=${n(round(bs, 4))}` +
    `:rm=${n(round(rm, 4))}:gm=${n(round(gm, 4))}:bm=${n(round(bm, 4))}` +
    `:rh=${n(round(rh, 4))}:gh=${n(round(gh, 4))}:bh=${n(round(bh, 4))}`
  )
}

/** 33^3 .cube built from hueVsHue / hueVsSat / hueVsLum sample arrays.
 *  Sample i covers hue i / N (0…360°, wrapping), matching the interpretation in
 *  executor.ts (hueShift ±30°, sat scale 1±1, luma ±0.5).
 *  Simplification: hue maps are applied as post-transforms on the LUT grid
 *  rather than as true HSL round-trips (caller emits the warning). */
function buildHueCube(
  hueVsHue: number[] | undefined,
  hueVsSat: number[] | undefined,
  hueVsLum: number[] | undefined,
): string {
  const size = 33
  const lines: string[] = ['TITLE "Palmier Hue Curves"', `LUT_3D_SIZE ${size}`]
  const sRGBtoLin = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  const linToSRGB = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)
  // Cyclic sample: hue 360° wraps onto bin 0, so the curve is seamless at the red seam.
  const sampleAt = (arr: number[] | undefined, x: number): number => {
    if (!arr || !arr.length) return 0.5
    if (arr.length === 1) return arr[0]
    const pos = clamp01(x) * arr.length
    const whole = Math.floor(pos)
    const lo = ((whole % arr.length) + arr.length) % arr.length
    const hi = (lo + 1) % arr.length
    return arr[lo] * (1 - (pos - whole)) + arr[hi] * (pos - whole)
  }

  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        let rr = r / (size - 1)
        let gg = g / (size - 1)
        let bb = b / (size - 1)
        if (hueVsHue || hueVsSat || hueVsLum) {
          const lum = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb
          const mx0 = Math.max(rr, gg, bb)
          const mn = Math.min(rr, gg, bb)
          const d = mx0 - mn
          let h = 0
          if (d > 1e-9) {
            if (mx0 === rr) h = ((gg - bb) / d) % 6
            else if (mx0 === gg) h = (bb - rr) / d + 2
            else h = (rr - gg) / d + 4
            h /= 6
            if (h < 0) h += 1
          }
          let sat = mx0 <= 1e-9 ? 0 : d / mx0
          if (hueVsHue) h = (((h + (sampleAt(hueVsHue, h) - 0.5) / 6) % 1) + 1) % 1
          if (hueVsSat) sat = clamp01(sat * (2 * sampleAt(hueVsSat, h)))
          if (hueVsLum) {
            const target = clamp01(lum + (sampleAt(hueVsLum, h) - 0.5))
            const k = lum > 1e-6 ? target / lum : 1
            rr *= k
            gg *= k
            bb *= k
          }
          const mx1 = Math.max(rr, gg, bb)
          const newMax = clamp01(mx1 + sat * (1 - mx1))
          if (mx1 > 1e-9) {
            const k = newMax / mx1
            rr *= k
            gg *= k
            bb *= k
          }
          rr = clamp01(rr)
          gg = clamp01(gg)
          bb = clamp01(bb)
        }
        lines.push(
          `${round(linToSRGB(sRGBtoLin(rr)), 5)} ${round(linToSRGB(sRGBtoLin(gg)), 5)} ${round(linToSRGB(sRGBtoLin(bb)), 5)}`,
        )
      }
    }
  }
  return lines.join('\n') + '\n'
}

/** Map one effect onto ffmpeg filters. Pushes a warning for every
 *  approximation or skip. */
function mapEffect(fx: Effect, ctx: GraphCtx): Eff {
  const w = (msg: string): null => {
    ctx.warnings.push(msg)
    return null
  }
  const name = EFFECT_BY_ID[fx.type]?.display ?? fx.type
  const approx = (what: string): string => `effect "${name}" ${what}`

  if (hasKeyframeTrack(fx)) {
    ctx.warnings.push(`effect "${name}" is keyframed; exported at its clip-start value (approx)`)
  }

  switch (fx.type) {
    case 'color.exposure':
      ctx.warnings.push(approx('approximated with eq=brightness (approx)'))
      return { kind: 'inline', filter: `eq=brightness=${n(round(pval(fx, 'ev') / 4, 4))}` }

    case 'color.contrast':
      return { kind: 'inline', filter: `eq=contrast=${n(pval(fx, 'amount'))}` }

    case 'color.saturation':
      return { kind: 'inline', filter: `eq=saturation=${n(pval(fx, 'amount'))}` }

    case 'color.vibrance':
      return { kind: 'inline', filter: `vibrance=intensity=${n(pval(fx, 'amount'))}` }

    case 'color.temperature': {
      const temp = pval(fx, 'temperature')
      const tint = pval(fx, 'tint')
      const parts = [`colortemperature=temperature=${n(temp)}:mix=0.5`]
      if (tint !== 0) {
        ctx.warnings.push(approx('tint approximated with colorbalance (approx)'))
        parts.push(`colorbalance=gm=${n(round(tint / 200, 4))}`)
      }
      return { kind: 'inline', filter: parts.join(',') }
    }

    case 'color.highlightsShadows': {
      ctx.warnings.push(approx('approximated with curves (approx)'))
      const hi = pval(fx, 'highlights')
      const sh = pval(fx, 'shadows')
      const pts: string[] = ['0/0', '1/1']
      if (sh !== 0) pts.push(`0.25/${round(clamp01(0.25 + sh * 0.15))}`)
      if (hi !== 0) pts.push(`0.75/${round(clamp01(0.75 + hi * 0.15))}`)
      return { kind: 'inline', filter: `curves=master='${pts.join(' ')}'` }
    }

    case 'color.blacksWhites': {
      const rimin = n(clamp01(-pval(fx, 'blacks') / 4))
      const rimax = n(clamp01(1 - pval(fx, 'whites') / 4))
      return {
        kind: 'inline',
        filter: `colorlevels=rimin=${rimin}:rimax=${rimax}:gimin=${rimin}:gimax=${rimax}:bimin=${rimin}:bimax=${rimax}`,
      }
    }

    case 'color.wheels': {
      const balance = wheelsToBalance(fx, ctx)
      return balance ? { kind: 'inline', filter: balance } : null
    }

    case 'color.curves': {
      const json = pstr(fx, 'curve')
      if (!json) return w(approx('skipped: no curve data'))
      try {
        const parsed = JSON.parse(json) as Record<string, { x: number; y: number }[]>
        const parts: string[] = []
        const master = curvesPointString(parsed.master)
        if (master) parts.push(`master='${master}'`)
        const r = curvesPointString(parsed.red)
        if (r) parts.push(`r='${r}'`)
        const g = curvesPointString(parsed.green)
        if (g) parts.push(`g='${g}'`)
        const b = curvesPointString(parsed.blue)
        if (b) parts.push(`b='${b}'`)
        if (!parts.length) return w(approx('skipped: no control points supplied'))
        return { kind: 'inline', filter: `curves=${parts.join(':')}` }
      } catch {
        return w(approx('skipped: unreadable curve data'))
      }
    }

    case 'color.hueCurves': {
      const json = pstr(fx, 'curves')
      if (!json) return w(approx('skipped: no curve data'))
      try {
        const parsed = JSON.parse(json) as { hueVsHue?: number[]; hueVsSat?: number[]; hueVsLum?: number[] }
        if (!parsed.hueVsHue && !parsed.hueVsSat && !parsed.hueVsLum) return w(approx('skipped: no curve data'))
        ctx.warnings.push(
          'effect "Hue Curves" applied via a generated .cube LUT (approx: hue maps applied as post-transforms)',
        )
        const p = path.join(storageDir(), 'export-tmp', `hue-${uid(10)}.cube`)
        ctx.tempFiles.push({ path: p, content: buildHueCube(parsed.hueVsHue, parsed.hueVsSat, parsed.hueVsLum) })
        return { kind: 'inline', filter: `lut3d=file='${escapeFilterPath(p)}':interp=trilinear` }
      } catch {
        return w(approx('skipped: unreadable curve data'))
      }
    }

    case 'color.lut': {
      const lutPath = pstr(fx, 'path')
      if (!lutPath) return w(approx('skipped: no .cube path'))
      const intensity = clamp01(pval(fx, 'intensity'))
      const l = `lut3d=file='${escapeFilterPath(lutPath)}':interp=trilinear`
      if (intensity >= 0.999) return { kind: 'inline', filter: l }
      ctx.warnings.push(`effect "LUT" mixed at ${Math.round(intensity * 100)}% via blend=all_opacity`)
      return {
        kind: 'work',
        template:
          `split[pre{{IN}}];[pre{{IN}}]${l}[post{{IN}}];` +
          `[pre{{IN}}][post{{IN}}]blend=all_mode=normal:all_opacity=${n(intensity)}[{{OUT}}]`,
      }
    }

    case 'detail.clarity': {
      const clarity = pval(fx, 'clarity')
      const dehaze = pval(fx, 'dehaze')
      const parts: string[] = []
      ctx.warnings.push(approx('approximated with unsharp (approx)'))
      if (clarity !== 0) parts.push(`unsharp=7:7:${n(round(clarity * 1.5, 4))}`)
      if (dehaze !== 0) ctx.warnings.push('effect "Clarity & Haze" dehaze not supported by the FFmpeg exporter (skipped)')
      if (!parts.length) return null
      return { kind: 'inline', filter: parts.join(',') }
    }

    case 'key.chroma': {
      ctx.warnings.push(approx('approximated with chromakey (approx; spill control unsupported)'))
      const color = hsvHex(pval(fx, 'keyHue'))
      const similarity = n(round(0.1 + pval(fx, 'tolerance') * 0.4, 4))
      const blend = n(round(pval(fx, 'softness') * 0.5, 4))
      if (pval(fx, 'spill') !== 0.5) {
        ctx.warnings.push('effect "Chroma Key" spill suppression not supported by the FFmpeg exporter (skipped)')
      }
      return { kind: 'inline', filter: `chromakey=color=${color}:similarity=${similarity}:blend=${blend}` }
    }

    case 'blur.gaussian':
      return { kind: 'inline', filter: `gblur=sigma=${n(Math.max(0.1, pval(fx, 'radius') / 2))}` }

    case 'blur.sharpen':
      return { kind: 'inline', filter: `unsharp=5:5:${n(pval(fx, 'amount'))}` }

    case 'blur.noiseReduction':
      return { kind: 'inline', filter: `hqdn3d=2:1.5:3:3` }

    case 'blur.motion':
      return w(approx('not supported by the FFmpeg exporter (skipped)'))

    case 'stylize.invert':
      return { kind: 'inline', filter: 'negate' }

    case 'stylize.grain': {
      const amount = pval(fx, 'amount')
      const size = pval(fx, 'size')
      if (size !== 1.5) ctx.warnings.push('effect "Film Grain" size not supported by the FFmpeg exporter (skipped)')
      return { kind: 'inline', filter: `noise=alls=${n(round(amount * 89, 2))}:allf=t+u` }
    }

    case 'stylize.vignette':
      ctx.warnings.push(approx('approximated with vignette=angle=PI/4 (approx; midpoint/roundness/feather unsupported)'))
      return {
        kind: 'inline',
        filter: `vignette=angle=${n(round((pval(fx, 'amount') * Math.PI) / 4, 4))}:mode=forward`,
      }

    case 'stylize.glow': {
      const intensity = clamp01(pval(fx, 'intensity'))
      const radius = Math.max(1, pval(fx, 'radius'))
      if (pval(fx, 'threshold') !== 0.6) {
        ctx.warnings.push('effect "Glow" threshold not supported by the FFmpeg exporter (skipped)')
      }
      if (pval(fx, 'warmth') !== 0) ctx.warnings.push('effect "Glow" warmth not supported by the FFmpeg exporter (skipped)')
      ctx.warnings.push(approx('approximated with split+gblur+blend=screen (approx)'))
      if (intensity <= 0) return null
      return {
        kind: 'work',
        template:
          `split[ga{{IN}}][gb{{IN}}];[gb{{IN}}]gblur=sigma=${n(round(radius / 4, 4))}[gblur{{IN}}];` +
          `[ga{{IN}}][gblur{{IN}}]blend=all_mode=screen:all_opacity=${n(intensity)}[{{OUT}}]`,
      }
    }

    case 'audio.denoise':
      // handled in the audio chain (see audioChain)
      return null

    default:
      return w(approx('not supported by the FFmpeg exporter (skipped)'))
  }
}

function buildFx(effects: Effect[] | undefined, ctx: GraphCtx): { inline: string[]; works: Eff[] } {
  const inline: string[] = []
  const works: Eff[] = []
  if (!effects?.length) return { inline, works }
  for (const fx of effects) {
    if (!fx || fx.enabled === false) continue
    const mapped = mapEffect(fx, ctx)
    if (!mapped) continue
    if (mapped.kind === 'inline') inline.push(mapped.filter)
    else works.push(mapped)
  }
  return { inline, works }
}

/** Escapes a filesystem path for use inside an ffmpeg filter argument.
 *  Forward slashes everywhere (backslashes get eaten by the filter parser,
 *  which processes escapes twice) and an escaped drive colon. Verified. */
function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:')
}

// ---------------------------------------------------------------- geometry

interface LayerGeom {
  /** box top-left in canvas pixels (can be negative) */
  x0: number
  y0: number
  /** box size in canvas pixels */
  w: number
  h: number
  /** expanded frame size used when rotating, so corners are not clipped */
  rw: number
  rh: number
  /** offset between expanded frame and box (px) */
  ex: number
  ey: number
}

/**
 * The preview draws X/Y tilt as a cosine scale about the box centre (`drawPlaced` in
 * `compositor.ts`; the original's `TextTiltGeometry` perspective is not modelled).
 * Folding the same cosine into the box geometry makes the FFmpeg layer land at the
 * preview's size and position for static tilts.
 */
function tiltedTransform(t: Transform): Transform {
  if (!t.rotationX && !t.rotationY) return t
  const cos = (deg: number): number => Math.max(0.02, Math.cos((deg * Math.PI) / 180))
  return { ...t, width: t.width * cos(t.rotationY), height: t.height * cos(t.rotationX) }
}

function layerGeom(t: Transform, ctx: GraphCtx, expand: boolean): LayerGeom {
  const w = Math.max(2, Math.round(t.width * ctx.width))
  const h = Math.max(2, Math.round(t.height * ctx.height))
  const x0 = Math.round((t.centerX - t.width / 2) * ctx.width)
  const y0 = Math.round((t.centerY - t.height / 2) * ctx.height)
  if (!expand) return { x0, y0, w, h, rw: w, rh: h, ex: 0, ey: 0 }
  const rw = evenSize(Math.ceil(Math.hypot(w, h)))
  const rh = evenSize(Math.ceil(Math.hypot(w, h)))
  return { x0, y0, w, h, rw, rh, ex: Math.round((rw - w) / 2), ey: Math.round((rh - h) / 2) }
}

/** Source-normalized crop -> ffmpeg crop filter (source pixel space).
 *  Factors stay normalized (0..1); the result is floored to even pixels so
 *  yuv420p never gets an odd width, and x/y floor too so w+x stays inside. */
function cropFilter(clip: Clip): string | null {
  const c = clip.crop
  if (!c) return null
  const cw = round(1 - c.left - c.right, 6)
  const ch = round(1 - c.top - c.bottom, 6)
  if (cw <= 0 || ch <= 0) return null
  const w = cw >= 0.999999 ? 'iw' : `floor(iw*${cw}/2)*2`
  const h = ch >= 0.999999 ? 'ih' : `floor(ih*${ch}/2)*2`
  const x = c.left > 0 ? `floor(iw*${round(c.left, 6)})` : '0'
  const y = c.top > 0 ? `floor(ih*${round(c.top, 6)})` : '0'
  return `crop=w=${w}:h=${h}:x=${x}:y=${y}`
}

// ---------------------------------------------------------------- text

function applyFontCase(s: string, fc?: TextStyle['fontCase']): string {
  if (!fc || fc === 'mixed') return s
  if (fc === 'uppercase') return s.toUpperCase()
  if (fc === 'lowercase') return s.toLowerCase()
  return s
}

/** Windows font resolution: explicit file > family candidates > omit. */
function resolveFontFile(style: TextStyle): string | null {
  const fontsDir = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts')
  const family = (style.fontName ?? 'Helvetica').toLowerCase().replace(/[^a-z]/g, '')
  const bold = !!style.isBold
  const candidates: Record<string, string[]> = {
    helvetica: bold ? ['arialbd.ttf', 'arial.ttf'] : ['arial.ttf', 'arialbd.ttf'],
    helveticaneue: bold ? ['arialbd.ttf', 'segoeuib.ttf'] : ['arial.ttf', 'segoeui.ttf'],
    arial: bold ? ['arialbd.ttf', 'arial.ttf'] : ['arial.ttf', 'arialbd.ttf'],
    arialblack: ['ariblk.ttf'],
    segoeui: bold ? ['segoeuib.ttf', 'segoeui.ttf'] : ['segoeui.ttf', 'segoeuib.ttf'],
    segoeuisemibold: ['seguisb.ttf'],
    calibri: bold ? ['calibrib.ttf', 'calibri.ttf'] : ['calibri.ttf', 'calibrib.ttf'],
    tahoma: bold ? ['tahomabd.ttf', 'tahoma.ttf'] : ['tahoma.ttf', 'tahomabd.ttf'],
    verdana: bold ? ['verdanab.ttf', 'verdana.ttf'] : ['verdana.ttf', 'verdanab.ttf'],
    couriernew: bold ? ['courbd.ttf', 'cour.ttf'] : ['cour.ttf', 'courbd.ttf'],
    georgia: bold ? ['georgiab.ttf', 'georgia.ttf'] : ['georgia.ttf', 'georgiab.ttf'],
    impact: ['impact.ttf'],
    comic: bold ? ['comicbd.ttf', 'comic.ttf'] : ['comic.ttf', 'comicbd.ttf'],
    timesnewroman: bold ? ['timesbd.ttf', 'times.ttf'] : ['times.ttf', 'timesbd.ttf'],
  }
  const files = candidates[family] ?? (bold ? ['arialbd.ttf', 'segoeuib.ttf', 'arial.ttf'] : ['arial.ttf', 'segoeuib.ttf', 'calibri.ttf'])
  for (const f of files) {
    const p = path.join(fontsDir, f)
    if (fs.existsSync(p)) return p
  }
  return null
}

/** Horizontal placement of the text inside the box, left/center/right. */
function drawtextX(align: TextStyle['alignment'], bx: number, bw: number): string {
  if (align === 'left') return `w*${round(bx, 6)}`
  if (align === 'right') return `w*${round(bx, 6)}+(w*${round(bw, 6)}-tw)`
  return `w*${round(bx, 6)}+(w*${round(bw, 6)}-tw)/2`
}

/**
 * Scripts the resolved Windows font files do not carry (verified against this build's
 * ffmpeg: CJK with arial.ttf draws tofu boxes — drawtext has no per-glyph fallback).
 * Latin/Greek/Cyrillic/Arabic/Hebrew are absent on purpose: arial.ttf covers them.
 */
const TOFU_SCRIPTS =
  /[ᄀ-ᇿ⺀-〿぀-ヿ㐀-䶿一-鿿가-힯豈-﫿　-〿＀-｠ༀ-༿਀-੷઀-૿଀-୷஀-௿ಀ-೷ก-๛฀-๿က-Ⴟ]/

/**
 * Build a drawtext filter for a text clip. Font size follows TextLayout:
 *  px = fontSize * fontScale * (renderHeight / 1080), vertically centred on
 *  the box midY, aligned horizontally inside the box width.
 *
 * The preview wraps at 0.9 of the canvas through `textmetrics`, and this used to hand
 * the whole unwrapped string to drawtext — a wrapped caption at a big size became one
 * long line in the export, cropped at both frame edges. So the same module wraps here,
 * and each resulting line becomes its own drawtext: drawtext evaluates `x` once per
 * filter (every line starts at the same point — verified against this build), so one
 * multi-line filter would left-rag the short lines instead of aligning them per the
 * style, while per-line filters each center their own line in the box.
 */
function buildDrawtext(clip: Clip, ctx: GraphCtx, fps: number, enableFromSec?: number): string | null {
  const style = clip.textStyle
  if (!style) return null
  const raw = clip.textContent ?? ''
  if (!raw.trim()) return null
  const text = applyFontCase(raw, style.fontCase)

  const canvasScale = ctx.height / 1080
  const fontScale = style.fontScale > 0 && Number.isFinite(style.fontScale) ? style.fontScale : 1
  const fontSize = Math.max(4, Math.round(style.fontSize * fontScale * canvasScale))
  const alpha = clamp01(style.color.a * clip.opacity)

  const t = clip.transform
  const bx = t.centerX - t.width / 2
  const bw = t.width
  const cy = t.centerY

  const lines: string[] = (() => {
    try {
      return measureText(text, style, ctx.width * 0.9, ctx.height).lines.map((l) => l.text)
    } catch {
      return text.split(/\r?\n/)
    }
  })()
  const nLines = Math.max(1, lines.length)
  const lineSpacingPx = Math.max(0, Math.round(style.lineSpacing * fontScale * canvasScale))
  // Line pitch: `LINE_HEIGHT_FACTOR * renderSize` plus the gap — TextMeasure's
  // `lineHeight + lineSpacing`, so stacked export lines land where the preview puts them.
  const pitch = 1.16 * fontSize + lineSpacingPx

  const start = round(
    enableFromSec !== undefined ? Math.max(0, enableFromSec) : Math.max(0, clip.startFrame) / fps,
    3,
  )
  const end = round(clipEndFrame(clip) / fps, 3)

  // The clip's own fade, as an expression on drawtext's per-frame `alpha`: it multiplies
  // fontcolor's alpha rather than replacing it, so this lands on `base * fade` exactly as
  // the preview's `opacityAt` computes it. `start` is the fade's anchor (see above).
  const fadeParts: string[] = []
  if (clip.fadeInFrames > 0) {
    const d = round(clip.fadeInFrames / fps, 6)
    const s = clampExpr(`(t-${n(start)})/${n(d)}`)
    fadeParts.push(clip.fadeInInterpolation === 'smooth' ? smoothstepExpr(s) : s)
  }
  if (clip.fadeOutFrames > 0) {
    const d = round(clip.fadeOutFrames / fps, 6)
    const s = clampExpr(`(${n(end)}-t)/${n(d)}`)
    fadeParts.push(clip.fadeOutInterpolation === 'smooth' ? smoothstepExpr(s) : s)
  }

  if (style.shadow?.enabled && style.shadow.blur > 0) {
    ctx.warnings.push('text shadow blur is not supported by the FFmpeg exporter (skipped)')
  }
  if (style.background?.enabled) {
    ctx.warnings.push('text background approximated with drawtext box (approx; corner radius/offset unsupported)')
    if (style.background.paddingY !== style.background.paddingX) {
      ctx.warnings.push('text background vertical padding approximated with horizontal padding (approx)')
    }
  }
  if (style.tracking !== 0) ctx.warnings.push('text tracking (letter spacing) is not supported by the FFmpeg exporter (skipped)')
  if (style.blur > 0) ctx.warnings.push('text blur is not supported by the FFmpeg exporter (skipped)')
  if (style.isUnderlined) ctx.warnings.push('text underline is not supported by the FFmpeg exporter (skipped)')
  if (style.isStruckThrough) ctx.warnings.push('text strikethrough is not supported by the FFmpeg exporter (skipped)')
  if (style.isOverlined) ctx.warnings.push('text overline is not supported by the FFmpeg exporter (skipped)')
  if (clip.textFillMode && clip.textFillMode !== 'color') {
    ctx.warnings.push(`text fill mode "${clip.textFillMode}" is not supported by the FFmpeg exporter (skipped)`)
  }
  if (clip.textAnimation && clip.textAnimation.preset && clip.textAnimation.preset !== 'none') {
    // Aggregated into one loud warning at the end of the graph build — a buried
    // per-cue line was how 36 animated captions exported as static text unnoticed.
    const preset = clip.textAnimation.preset
    ctx.animatedText.set(preset, (ctx.animatedText.get(preset) ?? 0) + 1)
  }
  if (t.rotation !== 0) ctx.warnings.push('text rotation is not supported by the FFmpeg exporter (skipped)')
  if (t.rotationX !== 0 || t.rotationY !== 0) {
    ctx.warnings.push('text X/Y tilt is not supported by the FFmpeg drawtext fallback (skipped)')
  }
  // CJK/Thai/Indic/Hangul run past the resolved Windows font files (verified: tofu
  // boxes), and drawtext has no per-glyph font fallback to save them.
  if (TOFU_SCRIPTS.test(text)) {
    ctx.warnings.push('text contains characters the export font cannot draw (tofu in the file; the preview renders them)')
  }

  const fontFile = resolveFontFile(style)

  const filterFor = (line: string, yExpr: string): string | null => {
    if (!line.length) return null // an empty line keeps its slot as spacing only
    const tmp = path.join(storageDir(), 'export-tmp', `text-${clip.id}-${uid(6)}.txt`)
    ctx.tempFiles.push({ path: tmp, content: line.replace(/\r\n/g, '\n') })
    const parts: string[] = [
      `textfile='${escapeFilterPath(tmp)}'`,
      `fontsize=${fontSize}`,
      `fontcolor=${rgbaHex(style.color)}${alpha < 0.999 ? `@${round(alpha, 3)}` : ''}`,
      `x=${drawtextX(style.alignment, bx, bw)}`,
      `y=${yExpr}`,
      `line_spacing=${lineSpacingPx}`,
      'fix_bounds=1',
    ]
    if (fontFile) parts.push(`fontfile='${escapeFilterPath(fontFile)}'`)

    // A transition can pull this clip backwards over its neighbour, in which case it has to
    // start showing at the window's start instead of its own startFrame.
    parts.push(`enable='between(t,${n(start)},${n(end)})'`)

    if (fadeParts.length) parts.push(`alpha='${fadeParts.join('*')}'`)

    if (style.border?.enabled && style.border.width > 0) {
      parts.push(`borderw=${Math.max(1, Math.round(2 * style.border.width * fontScale * canvasScale))}`)
      parts.push(`bordercolor=${rgbaHex(style.border.color)}`)
    }
    if (style.shadow?.enabled) {
      parts.push(`shadowcolor=${rgbaHex(style.shadow.color)}${style.shadow.color.a < 0.999 ? `@${round(style.shadow.color.a, 3)}` : ''}`)
      parts.push(
        `shadowx=${Math.round(style.shadow.offsetX * fontScale * canvasScale)}:shadowy=${Math.round(style.shadow.offsetY * fontScale * canvasScale)}`,
      )
    }
    if (style.background?.enabled) {
      parts.push('box=1')
      parts.push(`boxcolor=${rgbaHex(style.background.color)}${style.background.color.a < 0.999 ? `@${round(style.background.color.a, 3)}` : ''}`)
      parts.push(`boxborderw=${Math.max(0, Math.round(style.background.paddingX * fontScale * canvasScale))}`)
    }
    return `drawtext=${parts.join(':')}`
  }

  if (nLines === 1) return filterFor(lines[0] ?? '', `h*${round(cy, 6)}-th/2`)

  // Block-centered slots: line i's slot spans [blockTop + i*pitch, +pitch], and each
  // filter vertically centers its own `th` in that slot (for n=1 this reduces to the
  // plain `h*cy-th/2` above).
  const filters = lines
    .map((line, i) => {
      const slot = pitch / 2 - (nLines * pitch) / 2 + i * pitch
      return filterFor(line, `h*${round(cy, 6)}+${round(slot, 3)}-th/2`)
    })
    .filter((f): f is string => f !== null)
  return filters.length ? filters.join(',') : null
}

// ---------------------------------------------------------------- audio

/** atempo only accepts 0.5..2.0 per instance; chain for other rates. */
function atempoChain(speed: number): string[] {
  const out: string[] = []
  let s = speed > 0 && Number.isFinite(speed) ? speed : 1
  let guard = 0
  while (s > 2 && guard++ < 8) {
    out.push('atempo=2.0')
    s /= 2
  }
  while (s < 0.5 && guard++ < 8) {
    out.push('atempo=0.5')
    s *= 2
  }
  out.push(`atempo=${n(round(s, 5))}`)
  return out
}

function audioChain(clip: Clip, ctx: GraphCtx, fps: number, tag: string): string {
  const speed = clip.speed > 0 && Number.isFinite(clip.speed) ? clip.speed : 1
  // source window = [trimStart, trimStart + durationFrames * speed] in source frames
  const srcIn = Math.max(0, clip.trimStartFrame) / fps
  const srcOut = srcIn + (clipDurationFrames(clip) * speed) / fps

  // Split at the gate point: `afftdn` must see the RAW signal (that is what the
  // renderer's bake runs on), while both blend branches share the clip's trims,
  // tempo, volume and fades. `tail` (the placement delay) rides after the mix.
  const pre = ['aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo']
  const body: string[] = [
    `atrim=start=${n(round(srcIn, 4))}:end=${n(round(srcOut, 4))}`,
    'asetpts=PTS-STARTPTS',
    ...atempoChain(speed),
  ]

  if (clip.volumeTrack?.keyframes?.length) {
    const db = sampleTrack(clip.volumeTrack, 0) ?? 0
    ctx.warnings.push(`clip "${clip.id}" volume is keyframed; exported at its clip-start value (approx)`)
    body.push(`volume=${n(round(db, 3))}dB`)
  } else if (Math.abs(clip.volume - 1) > 1e-6) {
    body.push(`volume=${n(Math.max(0, clip.volume))}`)
  }

  if (clip.fadeInFrames > 0) body.push(`afade=t=in:st=0:d=${n(round(clip.fadeInFrames / fps, 3))}`)
  if (clip.fadeOutFrames > 0) {
    const d = round(clip.fadeOutFrames / fps, 3)
    body.push(`afade=t=out:st=${n(round(Math.max(0, clipDurationFrames(clip) / fps - d), 3))}:d=${n(d)}`)
  }

  const tail = clip.startFrame > 0
    ? [`adelay=${Math.round((clip.startFrame / fps) * 1000)}:all=1`]
    : []

  const denoise = clip.effects?.find((e) => e.type === 'audio.denoise' && e.enabled !== false)
  if (denoise) {
    const amount = Math.min(1, Math.max(0, pval(denoise, 'amount')))
    ctx.warnings.push('effect "Voice Denoise" is approximated with afftdn and dry/wet-blended like the preview (approx)')
    // `insertDenoisedTwin`'s mix in one graph: wet = afftdn(raw) through the clip's
    // chain at `amount`, dry = the same chain at `1 − amount` (both branches must
    // consume their split output; volume=0 is the silent sink at amount 1). `tag`
    // keeps the local labels unique across the whole filter_complex.
    const parts = [
      `${pre.join(',')},asplit=2[dn0${tag}][dn1${tag}]`,
      `[dn0${tag}]${body.join(',')},volume=${n(round(1 - amount, 4))}[dry${tag}]`,
      `[dn1${tag}]afftdn=nr=${DENOISE_NR},${body.join(',')}[wet${tag}]`,
      `[dry${tag}][wet${tag}]amix=inputs=2:normalize=0`
    ]
    if (tail.length) parts[parts.length - 1] += `,${tail.join(',')}`
    return parts.join(';')
  }

  return [...pre, ...body, ...tail].join(',')
}

// ---------------------------------------------------------------- graph

/**
 * Export-resolution presets (`720p`/`1080p`/`2K`/`4K`) scale the canvas' SHORT edge
 * while preserving the aspect ratio; the result is always even-sized.
 * `Match Timeline` (or an unknown value) means no resize.
 */
function outputSizeFor(
  width: number,
  height: number,
  resolution?: string,
): { w: number; h: number } | null {
  const raw = (resolution ?? '').trim().toLowerCase().replace(/[\s_-]/g, '')
  const shortEdge = raw === '720p' ? 720 : raw === '1080p' ? 1080 : raw === '2k' ? 1440 : raw === '4k' ? 2160 : 0
  if (!shortEdge) return null
  const current = Math.min(width, height)
  if (current === shortEdge) return null
  const factor = shortEdge / current
  const w = evenSize(width * factor)
  const h = evenSize(height * factor)
  if (w === width && h === height) return null
  return { w, h }
}

/** Pure filter-graph + argument builder. */
/** How the FFmpeg graph renders an incoming transition (see `transitionState`). */
interface XfadePlan {
  /** alpha ramp on the incoming clip, in timeline seconds */
  fade?: { st: number; d: number }
  /** dipToColor: solid colour layer composited between the two clips */
  dip?: { st: number; d: number; color: string }
  /** horizontal reveal; `frames` is how many frames of this clip it takes */
  wipe?: { dir: 'left' | 'right'; frames: number }
}

/**
 * The filter tail that realises a transition on the incoming layer.
 *
 * - `crossDissolve` (and the incoming half of `dipToColor`) is a plain alpha ramp — the
 *   outgoing clip stays opaque underneath, so the ramp alone produces a linear crossfade.
 * - `wipeLeft`/`wipeRight` reveal the layer's columns with `geq`, entering from the right
 *   and left edge respectively (FFmpeg's wipeleft/wiperight naming). `p(X,Y)` keeps the
 *   layer's own alpha so rotated/rounded edges stay soft, and `enable` leaves every frame
 *   after the reveal untouched instead of walking every pixel of the whole clip.
 */
function xfadeTail(plan: XfadePlan, fps: number): string {
  if (plan.fade) {
    const ramp = alphaRampTail('in', plan.fade.st, plan.fade.d, fps)
    return ramp ? `,${ramp}` : ''
  }
  if (plan.wipe) {
    const frames = Math.max(1, Math.round(plan.wipe.frames))
    const prog = `min(max(N/${frames},0),1)`
    const reveal = plan.wipe.dir === 'left'
      ? `if(gte(X,(W-1)*(1-${prog})),p(X,Y),0)`
      : `if(lte(X,(W-1)*${prog}),p(X,Y),0)`
    return `,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${reveal}':enable='lt(n,${frames})'`
  }
  return ''
}

/** Clamp an FFmpeg expression to 0..1 — `min`/`max` behave like their JS namesakes. */
function clampExpr(e: string): string {
  return `min(max(${e},0),1)`
}

/** smoothstep(s) = s²(3−2s), with `s` already clamped to 0..1. */
function smoothstepExpr(s: string): string {
  return `${s}*${s}*(3-2*${s})`
}

/** Is `sec` a whole number of `1/fps` ticks? (`fade` quantizes into the timebase.) */
function tickExact(sec: number, fps: number): boolean {
  const ticks = sec * fps
  // 1e-4 ticks = 0.001 frames: absorbs the 6-decimal rounding above (10/30 → 0.333333
  // is 9.99999 ticks) while a genuine half-frame (7.5) is nowhere near.
  return Math.abs(ticks - Math.round(ticks)) < 1e-4
}

/**
 * A clip's own alpha ramp — `fade in` starting at `st`, or `fade out` ending at
 * `st + d` — as a filter string (empty when the ramp has no duration).
 *
 * `fade` is fast but it quantizes `st`/`d` into the layer's timebase (`1/fps`, set by
 * the `fps` filter every layer passes through), rounding to the nearest tick. A ramp
 * that lands on a half-frame — dipToColor ramps over half the window, so `1.75s` at
 * 30fps is 52.5 ticks — would evaluate at the rounded tick (53) with a rounded
 * duration (8), shifting the whole curve away from the preview's. Whenever either
 * value is not an exact number of ticks we walk the ramp per pixel with `geq` instead:
 * its expression evaluates `T` (timestamp in seconds) as a double, matching the
 * preview exactly. `smooth` always takes that path since it needs a curve anyway.
 *
 * geq's expression wants uppercase `T`, while the `enable` gate around it wants
 * lowercase `t` — mixing them is a parse error.
 */
function alphaRampTail(
  dir: 'in' | 'out',
  rawSt: number,
  rawD: number,
  fps: number,
  curve: 'linear' | 'smooth' = 'linear',
): string {
  const st = round(rawSt, 6)
  const d = round(rawD, 6)
  if (d <= 0) return ''
  if (curve === 'linear' && tickExact(st, fps) && tickExact(d, fps)) {
    return `fade=t=${dir}:st=${n(st)}:d=${n(d)}:alpha=1`
  }
  const end = round(st + d, 6)
  const s = dir === 'in'
    ? clampExpr(`(T-${n(st)})/${n(d)}`)
    : clampExpr(`(${n(end)}-T)/${n(d)}`)
  const expr = curve === 'smooth' ? smoothstepExpr(s) : s
  const gate = dir === 'in' ? `lt(t,${n(end)})` : `gt(t,${n(st)})`
  return `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='p(X,Y)*${expr}':enable='${gate}'`
}

/**
 * A clip's own fade in/out as alpha ramps on its layer, in timeline seconds.
 *
 * `startSec` is where the layer begins: an incoming transition pulls a clip backwards
 * over its neighbour, and the preview anchors the fade-in to that first visible frame
 * too (`opacityAt(clip, frame, fadeOrigin)`) — anchored at startFrame instead the fade
 * would restart from zero mid-dissolve and punch a hole in the crossfade. The fade-out
 * stays at the clip's own end, because only the layer's start moves with `lead`.
 *
 * `curve` picks between the two ramps; see `alphaRampTail` for why linear ramps don't
 * always use FFmpeg's `fade`.
 */
function clipFadeTail(clip: Clip, startSec: number, fps: number): string[] {
  const out: string[] = []
  const ramp = (dir: 'in' | 'out', st: number, d: number, smooth: boolean): void => {
    const s = alphaRampTail(dir, st, d, fps, smooth ? 'smooth' : 'linear')
    if (s) out.push(s)
  }

  // Fade-out is anchored at the clip's own end, not at `startSec`: only the layer's
  // start moves back with `lead`, so deriving this from `startSec` lands it early.
  const clipEndSec = (clip.startFrame + clip.durationFrames) / fps
  if (clip.fadeInFrames > 0) {
    ramp('in', startSec, clip.fadeInFrames / fps, clip.fadeInInterpolation === 'smooth')
  }
  if (clip.fadeOutFrames > 0) {
    const d = clip.fadeOutFrames / fps
    ramp('out', clipEndSec - d, d, clip.fadeOutInterpolation === 'smooth')
  }
  return out
}

/**
 * Shift a project-frame window `[startF, endF)` to timeline frame 0 for range
 * exports. Clips fully outside are dropped; a clip straddling the window start
 * loses that many output frames from its head — its source trim advances by the
 * same frames × speed (the exporter's trim math consumes `trimStartFrame` in
 * source frames). Clip tails clamp to the window so the lavfi canvas duration and
 * the final `-t` agree. A transition whose neighbour is cut away degrades to the
 * same hard cut the graph already warns about in `resolveXfade`.
 */
export function sliceTimelineForRange(timeline: Timeline, startF: number, endF?: number): Timeline {
  const out = structuredClone(timeline)
  const tlEnd = timelineEndFrames(out)
  const hi = endF !== undefined ? Math.min(Math.round(endF), tlEnd) : tlEnd
  if (startF <= 0 && hi >= tlEnd) return out
  for (const track of out.tracks) {
    const kept: Clip[] = []
    for (const clip of track.clips) {
      const s = clip.startFrame
      const e = clipEndFrame(clip)
      if (e <= startF || s >= hi) continue
      const cut = Math.max(0, startF - s)
      if (cut > 0) {
        const speed = clip.speed > 0 && Number.isFinite(clip.speed) ? clip.speed : 1
        clip.trimStartFrame = Math.max(0, clip.trimStartFrame) + cut * speed
      }
      const ns = Math.max(s, startF) - startF
      const ne = Math.min(e, hi) - startF
      clip.startFrame = ns
      clip.durationFrames = Math.max(1, ne - ns)
      kept.push(clip)
    }
    track.clips = kept
  }
  return out
}

export interface ExportPlan {
  fps: number
  width: number
  height: number
  durationFrames: number
  durationSeconds: number
  /** filtergraph text length — what used to hit Windows' 32k command-line cap */
  graphChars: number
  warnings: string[]
}

/**
 * Builds the ffmpeg filter graph WITHOUT rendering — the pre-flight behind
 * `export_project { dryRun }` and the submit response. Every approximation the
 * render would silently make (skipped text animation, keyframed effects frozen
 * at clip start, …) is listed before a single frame is encoded, so a 125-second
 * render can never surprise anyone again.
 */
export async function planExport(req: ExportRequest): Promise<ExportPlan | null> {
  const timeline = resolveTimeline(req.doc, req)
  if (!timeline) return null
  if (req.mode === 'xml' || req.mode === 'fcpxml' || req.mode === 'palmier') return null
  const includeVideo = req.includeVideo !== false && req.mode !== 'audio'
  const includeAudio = req.includeAudio !== false
  if (!includeVideo && !includeAudio) return null
  const options: ExportOptions = { ...req, includeVideo, includeAudio, audioMediaIds: await probeAudioIds(req) }
  if (includeVideo) {
    // The renderer owns text shaping; pre-render its transparent rasters now so the
    // preflight warnings describe the real export path. `buildFilterGraph` only
    // records the image inputs — a dry run never writes them to disk.
    const text = await prepareTextLayers(timeline)
    options.textLayers = text.layers
    options.textLayerWarnings = text.warnings
  }
  const graph = buildFilterGraph(timeline, req.manifest, options)
  const fps = req.fps && req.fps > 0 ? req.fps : timeline.fps
  return {
    fps,
    width: Math.max(16, Math.round(timeline.width)),
    height: Math.max(16, Math.round(timeline.height)),
    durationFrames: graph.durationFrames,
    durationSeconds: round(graph.durationFrames / fps, 3),
    graphChars: graph.graphChars,
    warnings: graph.warnings,
  }
}

export function buildFilterGraph(
  timeline: Timeline,
  manifest: MediaManifest,
  options: ExportOptions = {},
): FilterGraph {
  // Range export: shift the requested project-frame window to output frame 0.
  // Every downstream expression is derived from clip.startFrame, so one slice
  // moves clips, text, transitions and audio together.
  const rangeStart = Math.max(0, Math.round(options.rangeStartFrame ?? 0))
  const rangeEnd =
    options.rangeEndFrame !== undefined && options.rangeEndFrame > 0 ? Math.round(options.rangeEndFrame) : undefined
  if (rangeStart > 0 || rangeEnd !== undefined) {
    timeline = sliceTimelineForRange(timeline, rangeStart, rangeEnd)
  }
  const width = Math.max(16, Math.round(timeline.width))
  const height = Math.max(16, Math.round(timeline.height))
  const fps = options.fps && options.fps > 0 ? options.fps : timeline.fps
  const durationFrames = Math.max(1, timelineEndFrames(timeline))
  const durationSec = round(durationFrames / fps, 3)

  const ctx: GraphCtx = {
    fps,
    width,
    height,
    warnings: [...(options.textLayerWarnings ?? [])],
    tempFiles: [],
    animatedText: new Map(),
    mediaInputs: new Map(),
    inputPaths: ['', ''],
    videoMediaIds: new Set(),
  }

  // input [0]: solid black canvas; input [1]: silent audio fallback
  const args: string[] = [
    '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${n(fps)}:d=${n(durationSec)}`,
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
  ]

  const visualTracks = timeline.tracks.filter((t) => !isAudioTrack(t) && !t.hidden)
  const audioTracks = timeline.tracks.filter((t) => isAudioTrack(t) && !t.muted)

  const mediaHasAudio = (entry: MediaManifestEntry): boolean => {
    if (entry.type === 'audio') return true
    if (options.audioMediaIds) return options.audioMediaIds.has(entry.id)
    return entry.hasAudio === true
  }

  const registerMedia = (entry: MediaManifestEntry, forVideo: boolean): number | null => {
    const src = resolveEntrySource(entry, options.projectPath)
    if (!src) {
      ctx.warnings.push(`media "${entry.name}": source unavailable (skipped)`)
      return null
    }
    const existing = ctx.mediaInputs.get(src)
    if (forVideo) ctx.videoMediaIds.add(entry.id)
    if (existing !== undefined) return existing
    const idx = ctx.inputPaths.length
    ctx.inputPaths.push(src)
    ctx.mediaInputs.set(src, idx)
    args.push('-i', src)
    return idx
  }

  /**
   * Rounded/soft edges are a static alpha mask over the scaled layer. The mask
   * is rasterized once per unique geometry (`edgeMask.ts`) and looped at the
   * project rate; the mask stream is shifted to the layer's start so
   * `alphamerge` sees the same timestamps as the layer. This keeps the export
   * exact without a per-frame filter.
   */
  const maskInputs = new Map<string, number>()
  const registerMask = (w: number, h: number, rounding: number, softness: number): number => {
    const key = `${w}x${h}:${round(rounding, 4)}:${round(softness, 4)}`
    const hit = maskInputs.get(key)
    if (hit !== undefined) return hit
    const file = `edge-mask-${uid(8)}.png`
    const p = path.join(storageDir(), 'export-tmp', file)
    ctx.tempFiles.push({ path: p, content: roundedMaskPng(w, h, rounding, softness) })
    const idx = ctx.inputPaths.length
    ctx.inputPaths.push(p)
    args.push('-loop', '1', '-framerate', n(fps), '-i', p)
    maskInputs.set(key, idx)
    return idx
  }

  // register media bottom-to-top for stable input ordering
  for (const track of [...visualTracks].reverse()) {
    for (const clip of track.clips) {
      if (isTextClip(clip)) continue
      const entry = findEntry(manifest, clip.mediaRef)
      if (!entry) {
        ctx.warnings.push(`clip ${clip.id}: media source unavailable (skipped)`)
        continue
      }
      if (entry.type !== 'audio') registerMedia(entry, true)
    }
  }
  const audioClipList: { clip: Clip; entry: MediaManifestEntry }[] = []
  for (const track of audioTracks) {
    for (const clip of track.clips) {
      if (isTextClip(clip) || clip.volume === 0) continue
      const entry = findEntry(manifest, clip.mediaRef)
      if (!entry || !mediaHasAudio(entry)) continue
      audioClipList.push({ clip, entry })
      registerMedia(entry, false)
    }
  }
  // linked audio from visual-track clips (video with a sound stream)
  for (const track of visualTracks) {
    if (track.muted) continue
    for (const clip of track.clips) {
      if (isTextClip(clip)) continue
      const entry = findEntry(manifest, clip.mediaRef)
      if (!entry || !mediaHasAudio(entry)) continue
      audioClipList.push({ clip, entry })
      registerMedia(entry, false)
    }
  }

  // ---- video segments
  const vseg: string[] = ['[0:v]format=rgba,setsar=1[base]']
  let acc = '[base]'
  let seq = 0

  for (const track of [...visualTracks].reverse()) {
    const clips = [...track.clips].sort((a, b) => a.startFrame - b.startFrame)
    for (let ci = 0; ci < clips.length; ci++) {
      const clip = clips[ci]
      const durFrames = clipDurationFrames(clip)
      if (durFrames <= 0) continue

      // --- incoming transition from the previous clip on this track. Mirrors the
      // preview's `transitionState`: the window always starts on this clip's first
      // frame, either because the pair already overlaps or because this clip is pulled
      // backwards over its neighbour by `lead` frames of head handle. `headHandle` is how
      // far back its source actually goes — footage is limited by trimStartFrame, stills
      // and generators can be pulled back as far as the transition needs.
      const prev = ci > 0 ? clips[ci - 1] : undefined
      const tr = prev?.transitionOut
      let lead = 0
      let winStartSec = 0
      let winDurSec = 0
      let xfade: XfadePlan | undefined
      const resolveXfade = (headHandle: number): void => {
        if (!prev || !tr || tr.durationFrames <= 0) return
        const durA = clipDurationFrames(prev)
        const endA = prev.startFrame + durA
        const overlap = endA - clip.startFrame
        if (clip.startFrame > endA) {
          ctx.warnings.push(
            `clip "${prev.id}" outgoing transition "${tr.type}" cannot render: the next clip ` +
            `starts ${clip.startFrame - endA} frames after it ends (hard cut)`,
          )
          return
        }
        if (overlap > 0) {
          winStartSec = round(clip.startFrame / fps, 6)
          winDurSec = round(Math.min(tr.durationFrames, overlap, durFrames) / fps, 6)
        } else {
          lead = Math.min(tr.durationFrames, durA, durFrames, headHandle)
          if (lead <= 0) {
            ctx.warnings.push(
              `clip "${prev.id}" outgoing transition "${tr.type}" cannot render: the next clip ` +
              `starts on its source's first frame (no head handle, hard cut)`,
            )
            return
          }
          winStartSec = round((clip.startFrame - lead) / fps, 6)
          winDurSec = round(lead / fps, 6)
        }

        let plan: XfadePlan
        if (tr.type === 'crossDissolve') {
          plan = { fade: { st: winStartSec, d: winDurSec } }
        } else if (tr.type === 'dipToColor') {
          const c = tr.color
          const hex = c
            ? '0x' + [c.r, c.g, c.b]
                .map((v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0'))
                .join('')
            : '0x000000'
          plan = {
            dip: { st: winStartSec, d: winDurSec, color: hex },
            fade: { st: round(winStartSec + winDurSec / 2, 6), d: round(winDurSec / 2, 6) },
          }
        } else {
          plan = {
            wipe: {
              dir: tr.type === 'wipeLeft' ? 'left' : 'right',
              frames: Math.max(1, Math.round(winDurSec * fps)),
            },
          }
        }
        xfade = plan

        // dipToColor's colour layer is composited between the two clips of the pair.
        // Its ramp covers the first half of the window, which at 15 frames is 7.5
        // ticks — `alphaRampTail` therefore walks it with `geq` rather than `fade`.
        if (plan.dip) {
          const dipSeq = seq++
          const dipRamp = alphaRampTail('in', plan.dip.st, plan.dip.d / 2, fps)
          vseg.push(
            `color=c=${plan.dip.color}:s=${width}x${height}:r=${n(fps)}:d=${n(round(plan.dip.d, 3))},` +
            `format=rgba,setsar=1,setpts=PTS-STARTPTS+${n(plan.dip.st)}/TB` +
            `${dipRamp ? `,${dipRamp}` : ''}[dip${dipSeq}]`,
          )
          vseg.push(`${acc}[dip${dipSeq}]overlay=x=0:y=0:eof_action=pass[acc${dipSeq}]`)
          acc = `[acc${dipSeq}]`
        }
      }

      // --- text clips: exact raster overlay when the renderer supplied one,
      // falling back to drawtext when it could not (no window, animated preset,
      // footage/inverted fill).
      if (isTextClip(clip)) {
        resolveXfade(Number.POSITIVE_INFINITY)
        const exact = options.textLayers?.get(clip.id)
        if (exact) {
          const t = clip.transform
          const warped = exact.warped
          // A tilt-warped PNG already carries tilt, rotation and flips; a plain raster
          // still gets the cosine fold + FFmpeg rotate it always had.
          const rotating = !warped && t.rotation !== 0
          const g = warped ? null : layerGeom(tiltedTransform(t), ctx, rotating)
          const startSec = round(Math.max(0, xfade ? winStartSec : clip.startFrame / fps), 6)
          const durSec = Math.max(1 / fps, round(clipEndFrame(clip) / fps - startSec, 6))
          const inputIdx = ctx.inputPaths.length
          ctx.inputPaths.push(exact.path)
          ctx.tempFiles.push({ path: exact.path, content: exact.buffer })
          args.push('-loop', '1', '-framerate', n(fps), '-i', exact.path)

          // The PNG is the natural text box (`rasterizeText`); scale it into the
          // clip's transform rect exactly as `drawTextClip` does in the preview.
          // `trim` bounds the looped still to its visible window so the overlay
          // cannot linger after the clip ends.
          const chain: string[] = [
            `[${inputIdx}:v]fps=${n(fps)}`,
            `trim=duration=${n(durSec)}`,
            `setpts=PTS-STARTPTS+${n(startSec)}/TB`,
          ]
          if (warped) {
            const gw = Math.max(2, Math.round(warped.w * ctx.width))
            const gh = Math.max(2, Math.round(warped.h * ctx.height))
            chain.push(`scale=${gw}:${gh}:flags=bicubic`)
          } else {
            chain.push(`scale=${g!.w}:${g!.h}:flags=bicubic`)
            if (t.flipHorizontal) chain.push('hflip')
            if (t.flipVertical) chain.push('vflip')
          }
          chain.push('format=rgba', 'setsar=1')
          if (rotating) {
            chain.push(`rotate=${n(round((t.rotation * Math.PI) / 180, 6))}:c=none:ow=${g!.rw}:oh=${g!.rh}`)
          }
          if (clip.opacity < 1) chain.push(`colorchannelmixer=aa=${n(clamp01(clip.opacity))}`)
          if (xfade) {
            const seg = xfadeTail(xfade, fps)
            if (seg) chain.push(seg.slice(1))
          }
          chain.push(...clipFadeTail(clip, startSec, fps))

          if (clip.blendMode && clip.blendMode !== 'normal') {
            ctx.warnings.push(
              `text clip "${clip.id}" blend mode "${clip.blendMode}" is not supported by the FFmpeg exporter (approximated with normal)`,
            )
          }
          const label = `[txl${seq}]`
          const out = `[acc${seq}]`
          const ox = warped ? Math.round(warped.x * ctx.width) : g!.x0 - g!.ex
          const oy = warped ? Math.round(warped.y * ctx.height) : g!.y0 - g!.ey
          vseg.push(`${chain.join(',')}${label}`)
          vseg.push(
            `${acc}${label}overlay=x=${ox}:y=${oy}:eof_action=pass${out}`,
          )
          acc = out
          seq++
          continue
        }
        const dt = buildDrawtext(clip, ctx, fps, xfade ? winStartSec : undefined)
        if (dt) {
          if (xfade) {
            // The text needs a transparent layer of its own: fading drawtext's output
            // would fade the whole composition underneath it, not just the glyphs.
            const layerSeq = seq++
            const durSec = Math.max(0.04, round(clipEndFrame(clip) / fps - winStartSec, 3))
            vseg.push(
              `color=c=black:s=${width}x${height}:r=${n(fps)}:d=${n(durSec)},format=rgba,lut=a=0,` +
              `setsar=1,setpts=PTS-STARTPTS+${n(winStartSec)}/TB,${dt}${xfadeTail(xfade, fps)},[txl${layerSeq}]`,
            )
            vseg.push(`${acc}[txl${layerSeq}]overlay=x=0:y=0:eof_action=pass[acc${layerSeq}]`)
            acc = `[acc${layerSeq}]`
          } else {
            const out = `[txt${seq++}]`
            vseg.push(`${acc}${dt}${out}`)
            acc = out
          }
        }
        continue
      }

      const entry = findEntry(manifest, clip.mediaRef)
      if (!entry || entry.type === 'audio') {
        if (entry?.type !== 'audio') ctx.warnings.push(`clip ${clip.id}: media source unavailable (skipped)`)
        continue
      }
      const src = resolveEntrySource(entry, options.projectPath)
      const inputIdx = src ? ctx.mediaInputs.get(src) : undefined
      if (inputIdx === undefined) {
        ctx.warnings.push(`clip ${clip.id}: media source unavailable (skipped)`)
        continue
      }

      resolveXfade(
        entry.type === 'video' || entry.type === 'caption'
          ? Math.max(0, clip.trimStartFrame ?? 0)
          : Number.POSITIVE_INFINITY,
      )

      const speed = clip.speed > 0 && Number.isFinite(clip.speed) ? clip.speed : 1
      // trimStartFrame is source time (CompositionBuilder: startSeconds = trimStart / fps);
      // only the consumed duration scales with speed: sourceFrames = durationFrames * speed.
      // A transition pulls this clip backwards over its neighbour, so its source window
      // grows by the same `lead` frames of head handle (preview: sourceSeconds()).
      const srcIn = Math.max(0, (clip.trimStartFrame ?? 0) - lead * speed) / fps
      const srcOut = srcIn + ((durFrames + lead) * speed) / fps
      const startSec = round(Math.max(0, clip.startFrame - lead) / fps, 6)

      const t = clip.transform
      const rotating = t.rotation !== 0
      const g = layerGeom(tiltedTransform(t), ctx, rotating)
      const lay = `[lay${seq}]`
      const out = `[acc${seq}]`

      const chain: string[] = [`[${inputIdx}:v]`]
      if (entry.type === 'image') {
        chain.push(`tpad=stop_mode=clone:stop_duration=${n(round(srcOut + 1, 3))},`)
      }
      chain.push(
        `trim=start=${n(round(srcIn, 4))}:end=${n(round(srcOut, 4))},setpts=PTS-STARTPTS+${n(startSec)}/TB,fps=${n(fps)},`,
      )

      const crop = cropFilter(clip)
      if (crop) chain.push(`${crop},`)

      const fx = buildFx(clip.effects, ctx)
      if (fx.inline.length) chain.push(`${fx.inline.join(',')},`)

      // transform: stretch to box, flip, optional rotation (expanded frame),
      // then opacity. Rotation is about the box centre (= layer centre).
      // Every chain element carries its own trailing comma except the last,
      // which is followed directly by the output label.
      const tail: string[] = [`scale=${g.w}:${g.h}:flags=bicubic`]
      if (t.flipHorizontal) tail.push('hflip')
      if (t.flipVertical) tail.push('vflip')
      tail.push('format=rgba')

      // Edge rounding happens on the scaled layer, before rotation — the
      // preview rounds the source layer then transforms it (`applyEdgeRounding`
      // runs in `buildSourceLayer`). The mask is a separate looped PNG input.
      if (clip.edgeRounding > 0) {
        const maskIdx = registerMask(g.w, g.h, clip.edgeRounding, clip.edgeSoftness ?? 0)
        vseg.push(`${chain.join('')}${tail.join(',')}[ra${seq}]`)
        vseg.push(`[${maskIdx}:v]format=gray,setpts=PTS+${n(startSec)}/TB[rm${seq}]`)
        chain.length = 0
        tail.length = 0
        tail.push(`[ra${seq}][rm${seq}]alphamerge`)
      }

      if (rotating) {
        tail.push(`rotate=${n(round((t.rotation * Math.PI) / 180, 6))}:c=none:ow=${g.rw}:oh=${g.rh}`)
      }
      if (clip.opacity < 1) tail.push(`colorchannelmixer=aa=${n(clamp01(clip.opacity))}`)
      if (xfade) {
        const seg = xfadeTail(xfade, fps)
        if (seg) tail.push(seg.slice(1))
      }
      tail.push(...clipFadeTail(clip, startSec, fps))
      if (chain.length) chain.push(tail.join(','))

      if (clip.blendMode && clip.blendMode !== 'normal') {
        ctx.warnings.push(
          `clip "${clip.id}" blend mode "${clip.blendMode}" is not supported by the FFmpeg exporter (approximated with normal)`,
        )
      }
      if (
        clip.opacityTrack?.keyframes?.length ||
        clip.positionTrack?.keyframes?.length ||
        clip.scaleTrack?.keyframes?.length ||
        clip.rotationTrack?.keyframes?.length ||
        clip.cropTrack?.keyframes?.length
      ) {
        ctx.warnings.push(
          `clip "${clip.id}" has keyframed animation; exported at its clip-start pose (approx)`,
        )
      }

      // apply split/blend "work" effects as labelled segments
      let current = lay
      vseg.push(chain.length ? `${chain.join('')}${current}` : `${tail.join(',')}${current}`)
      for (const eff of fx.works) {
        if (!eff || eff.kind !== 'work') continue
        seq++
        const inName = current.slice(1, -1)
        const outName = `wk${seq}`
        vseg.push(
          `${current}${eff.template.split('{{IN}}').join(inName).split('{{OUT}}').join(outName)}`,
        )
        current = `[${outName}]`
      }

      const ox = g.x0 - g.ex
      const oy = g.y0 - g.ey
      vseg.push(`${acc}${current}overlay=x=${ox}:y=${oy}:eof_action=pass${out}`)
      acc = out
      seq++
    }

    const lastClip = clips[clips.length - 1]
    if (lastClip?.transitionOut) {
      ctx.warnings.push(
        `clip "${lastClip.id}" outgoing transition "${lastClip.transitionOut.type}" has no clip ` +
        `following it on its track (hard cut)`,
      )
    }
  }

  // export-resolution presets resize the SHORT edge of the canvas, preserving aspect
  const targetSize = outputSizeFor(width, height, options.resolution)
  // HEVC 10-bit HDR - `HDRVideoExporter` converts every SDR BT.709 frame to BT.2020 HLG
  // instead of merely relabelling the stream (relabelling blows out SDR midtones). zscale
  // does the same conversion here, with BT.2408's ~203-nit mapping for SDR white.
  const hdr = isHdrCodec(options.codec)
  const hdrChain =
    'zscale=matrixin=bt709:transferin=bt709:primariesin=bt709:matrix=bt2020nc:' +
    'transfer=arib-std-b67:primaries=bt2020:rangein=tv:range=tv:dither=error_diffusion,' +
    'format=yuv420p10le'
  const vTail = targetSize ? '[vpre]' : hdr ? '[vhdr]' : '[vout]'
  if (vseg.length === 1) {
    vseg.push(`[base]null${vTail}`)
  } else {
    const last = vseg[vseg.length - 1]
    if (/\[[^\]]+\]$/.test(last)) vseg[vseg.length - 1] = last.replace(/\[[^\]]+\]$/, vTail)
  }
  if (targetSize) {
    vseg.push(`${vTail}scale=${targetSize.w}:${targetSize.h}:flags=lanczos${hdr ? ',' + hdrChain : ''}[vout]`)
  } else if (hdr) {
    vseg.push(`[vhdr]${hdrChain}[vout]`)
  }

  // ---- audio segments
  const asegs: string[] = []
  const aLabels: string[] = []
  let aSeq = 0
  for (const { clip, entry } of audioClipList) {
    const src = resolveEntrySource(entry, options.projectPath)
    const idx = src ? ctx.mediaInputs.get(src) : undefined
    if (idx === undefined) continue
    const label = `[am${aSeq}]`
    asegs.push(`[${idx}:a]${audioChain(clip, ctx, fps, `a${aSeq}`)}${label}`)
    aLabels.push(label)
    aSeq++
  }

  if (aLabels.length === 1) {
    const m = /^(.*)(\[am0\])$/.exec(asegs[0])
    asegs[0] = m ? `${m[1]},apad=whole_dur=${n(durationSec)}[abase]` : '[1:a]anull[abase]'
  } else if (aLabels.length > 1) {
    asegs.push(
      `${aLabels.join('')}amix=inputs=${aLabels.length}:duration=longest:dropout_transition=0:normalize=0,` +
        `apad=whole_dur=${n(durationSec)}[abase]`,
    )
  } else {
    asegs.length = 0
    asegs.push('[1:a]anull[abase]')
  }

  const includeAudio = options.includeAudio !== false
  const includeVideo = options.includeVideo !== false

  const graphParts: string[] = []
  if (includeVideo) graphParts.push(vseg.join(';'))
  if (includeAudio) graphParts.push(asegs.join(';'))

  const mapArgs: string[] = []
  if (includeVideo) mapArgs.push('-map', '[vout]')
  if (includeAudio) mapArgs.push('-map', '[abase]')

  const filterGraph = graphParts.filter(Boolean).join(';')

  // Loud, aggregated pre-flight warnings — a buried per-cue line is how a whole
  // caption track silently exported as static text once already.
  if (ctx.animatedText.size) {
    const total = [...ctx.animatedText.values()].reduce((a, b) => a + b, 0)
    const byPreset = [...ctx.animatedText.entries()].map(([p, c]) => `${p} ×${c}`).join(', ')
    ctx.warnings.push(
      `TEXT ANIMATION IS NOT EXPORTED: ${total} text ${total === 1 ? 'clip carries' : 'clips carry'} animation ` +
        `presets (${byPreset}) — they will export as static text. The preview shows the animation.`,
    )
  }

  // PALMIER_FFMPEG_GRAPH=1 writes the graph out for diagnosis — the graph is the only
  // honest record of what an export actually does, and FFmpeg's own error output
  // truncates it to the tail by the time it reaches the job's `error` field.
  if (process.env.PALMIER_FFMPEG_GRAPH) {
    try {
      const dump = path.join(storageDir(), 'export-tmp', 'filter-graph.txt')
      fs.mkdirSync(path.dirname(dump), { recursive: true })
      fs.writeFileSync(dump, filterGraph)
    } catch {
      // diagnostics must never fail an export
    }
  }
  // The graph rides in a file, not on the command line: a 36-cue caption track
  // overflows Windows' 32k CreateProcess limit when passed as -filter_complex
  // (spawn ENAMETOOLONG). The file goes through tempFiles, which runJob writes
  // and deletes like every other staged payload.
  const graphFile = `filter-graph-${uid(8)}.txt`
  const graphPath = path.join(storageDir(), 'export-tmp', graphFile)
  ctx.tempFiles.push({ path: graphPath, content: filterGraph })
  const outArgs = ['-filter_complex_script', graphPath, ...mapArgs, '-t', n(durationSec)]

  return {
    args: [...args, ...outArgs],
    warnings: dedupe(ctx.warnings),
    tempFiles: ctx.tempFiles,
    durationFrames,
    filterGraph,
    graphChars: filterGraph.length,
  }
}

// ---------------------------------------------------------------- encoders

interface OutputProfile {
  vcodec: string[]
  acodec: string[]
  extra: string[]
}

export function outputProfile(options: ExportOptions): OutputProfile {
  const codec = (options.codec ?? 'H.264').trim()
  const audio = options.includeAudio !== false
  const acodec = audio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']
  if (/prores/i.test(codec)) {
    return {
      vcodec: ['-c:v', 'prores_ks', '-profile:v', '3'],
      acodec: audio ? ['-c:a', 'pcm_s16le'] : ['-an'],
      extra: ['-movflags', '+faststart'],
    }
  }
  if (isHdrCodec(codec)) {
    // HEVC Main10, BT.2020 + HLG - the QuickTime counterpart of `HDRVideoExporter`.
    // The zscale chain at the end of the graph already carried the pixels; these args
    // pin the container tags so a player reads HDR even if a filter drops frame metadata.
    return {
      vcodec: [
        '-c:v', 'libx265', '-preset', 'medium', '-crf', '20',
        '-profile:v', 'main10', '-pix_fmt', 'yuv420p10le',
        '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67',
        '-colorspace', 'bt2020nc', '-color_range', 'tv',
        '-tag:v', 'hvc1'
      ],
      acodec,
      extra: ['-movflags', '+faststart'],
    }
  }
  if (/265|hevc/i.test(codec)) {
    return {
      vcodec: ['-c:v', 'libx265', '-crf', '22', '-preset', 'medium', '-pix_fmt', 'yuv420p'],
      acodec,
      extra: ['-movflags', '+faststart'],
    }
  }
  return {
    vcodec: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p'],
    acodec,
    extra: ['-movflags', '+faststart'],
  }
}

// ---------------------------------------------------------------- XML

function xmlEscape(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function resolveClipPath(clip: Clip, manifest: MediaManifest, projectPath?: string): string | null {
  const entry = findEntry(manifest, clip.mediaRef)
  if (!entry) return null
  return resolveEntrySource(entry, projectPath)
}

/** Final Cut Pro XMEML (legacy FCP 7 XML). Omits text and effects. */
export function buildXMEML(
  timeline: Timeline,
  manifest: MediaManifest,
  options: ExportOptions = {},
): string {
  const seqDur = timelineEndFrames(timeline)
  const w = Math.round(timeline.width)
  const h = Math.round(timeline.height)
  const rate = timeline.fps
  const tb = Math.round(rate)
  const L: string[] = []
  L.push('<?xml version="1.0" encoding="UTF-8"?>')
  L.push('<!DOCTYPE xmeml>')
  L.push('<xmeml version="4">')
  L.push(`  <sequence id="${xmlEscape(timeline.id)}">`)
  L.push('    <name>' + xmlEscape(timeline.name || 'Timeline') + '</name>')
  L.push('    <duration>' + seqDur + '</duration>')
  L.push('    <rate>')
  L.push('      <timebase>' + tb + '</timebase>')
  L.push('      <ntsc>' + (Math.abs(rate - tb) > 0.01 ? 'TRUE' : 'FALSE') + '</ntsc>')
  L.push('    </rate>')
  L.push('    <timecode>')
  L.push('      <string>00:00:00:00</string>')
  L.push('      <frame>0</frame>')
  L.push('      <displayformat>NDF</displayformat>')
  L.push('      <rate><timebase>' + tb + '</timebase></rate>')
  L.push('    </timecode>')
  L.push('    <media>')
  L.push('      <video>')
  L.push('        <format><samplecharacteristics>')
  L.push('          <width>' + w + '</width>')
  L.push('          <height>' + h + '</height>')
  L.push('        </samplecharacteristics></format>')

  for (const track of timeline.tracks.filter((t) => !isAudioTrack(t))) {
    L.push('        <track>')
    L.push('          <enabled>' + (track.hidden ? 'FALSE' : 'TRUE') + '</enabled>')
    for (const clip of [...track.clips].sort((a, b) => a.startFrame - b.startFrame)) {
      if (isTextClip(clip)) continue // XMEML omits text
      const p = resolveClipPath(clip, manifest, options.projectPath)
      const entry = findEntry(manifest, clip.mediaRef)
      if (!p || !entry) continue
      const dur = clipDurationFrames(clip)
      const inFrame = Math.max(0, Math.round(clip.trimStartFrame))
      L.push('          <clipitem id="' + xmlEscape(clip.id) + '">')
      L.push('            <name>' + xmlEscape(entry.name ?? 'clip') + '</name>')
      L.push('            <duration>' + dur + '</duration>')
      L.push('            <rate><timebase>' + tb + '</timebase></rate>')
      L.push('            <start>' + clip.startFrame + '</start>')
      L.push('            <end>' + clipEndFrame(clip) + '</end>')
      L.push('            <in>' + inFrame + '</in>')
      L.push('            <out>' + (inFrame + dur) + '</out>')
      L.push('            <file id="' + xmlEscape('file-' + clip.mediaRef) + '">')
      L.push('              <name>' + xmlEscape(p) + '</name>')
      L.push('              <pathurl>file://localhost' + xmlEscape(p.replace(/\\/g, '/')) + '</pathurl>')
      L.push('              <rate><timebase>' + tb + '</timebase></rate>')
      L.push('              <duration>' + dur + '</duration>')
      L.push('              <media>')
      L.push('                <video><samplecharacteristics><width>' + w + '</width><height>' + h + '</height></samplecharacteristics></video>')
      if (entry.hasAudio || entry.type === 'audio') L.push('                <audio><channelcount>2</channelcount></audio>')
      L.push('              </media>')
      L.push('            </file>')
      L.push('            <sourcetrack><mediatype>video</mediatype><trackindex>1</trackindex></sourcetrack>')
      L.push('          </clipitem>')
    }
    L.push('        </track>')
  }
  L.push('      </video>')
  L.push('      <audio>')
  L.push('        <format><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></format>')
  for (const track of timeline.tracks.filter((t) => isAudioTrack(t))) {
    L.push('        <track>')
    L.push('          <enabled>' + (track.muted ? 'FALSE' : 'TRUE') + '</enabled>')
    for (const clip of [...track.clips].sort((a, b) => a.startFrame - b.startFrame)) {
      const p = resolveClipPath(clip, manifest, options.projectPath)
      if (!p || isTextClip(clip)) continue
      const dur = clipDurationFrames(clip)
      const inFrame = Math.max(0, Math.round(clip.trimStartFrame))
      L.push('          <clipitem id="' + xmlEscape(clip.id) + '-a">')
      L.push('            <name>' + xmlEscape('audio') + '</name>')
      L.push('            <duration>' + dur + '</duration>')
      L.push('            <rate><timebase>' + tb + '</timebase></rate>')
      L.push('            <start>' + clip.startFrame + '</start>')
      L.push('            <end>' + clipEndFrame(clip) + '</end>')
      L.push('            <in>' + inFrame + '</in>')
      L.push('            <out>' + (inFrame + dur) + '</out>')
      L.push('            <file id="' + xmlEscape('file-' + clip.mediaRef) + '-a">')
      L.push('              <name>' + xmlEscape(p) + '</name>')
      L.push('              <pathurl>file://localhost' + xmlEscape(p.replace(/\\/g, '/')) + '</pathurl>')
      L.push('              <rate><timebase>' + tb + '</timebase></rate>')
      L.push('              <duration>' + dur + '</duration>')
      L.push('              <media><audio><channelcount>2</channelcount><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></audio></media>')
      L.push('            </file>')
      L.push('            <sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack>')
      L.push('          </clipitem>')
    }
    L.push('        </track>')
  }
  L.push('      </audio>')
  L.push('    </media>')
  L.push('    <properties><framefixedaspect>TRUE</framefixedaspect></properties>')
  L.push('  </sequence>')
  L.push('</xmeml>')
  return L.join('\n') + '\n'
}

/** FCPXML frame duration rational for the timeline fps. */
function frameDurationAttr(fps: number): string {
  if (Math.abs(fps - Math.round(fps)) < 0.01) return `1/${Math.round(fps)}s`
  return `1001/${Math.round(fps * 1001)}s`
}

/** Final Cut Pro XML (FCPXML 1.9) with text, font, size, colour, alignment. */
export function buildFCPXML(
  timeline: Timeline,
  manifest: MediaManifest,
  options: ExportOptions = {},
): string {
  const w = Math.round(timeline.width)
  const h = Math.round(timeline.height)
  const rate = timeline.fps
  const fd = frameDurationAttr(rate)
  const dur = timelineEndFrames(timeline)
  const secs = (frames: number): string => `${round(frames / rate, 4)}s`
  const L: string[] = []
  // `FCPXMLVersion` - the version attribute is the only thing that changes between
  // releases; every element this writer emits has existed since FCPXML 1.1.
  const version = (FCPXML_VERSIONS as readonly string[]).includes(options.fcpxmlVersion ?? '')
    ? options.fcpxmlVersion!
    : '1.10'
  L.push('<?xml version="1.0" encoding="UTF-8"?>')
  L.push('<!DOCTYPE fcpxml>')
  L.push(`<fcpxml version="${version}">`)
  L.push(`  <format id="r1" name="FFVideoFormat1080p${Math.round(rate) <= 60 ? Math.round(rate) : 30}" frameDuration="${fd}" width="${w}" height="${h}"/>`)
  L.push('  <assets>')

  const assetIds = new Map<string, string>()
  let aIdx = 0
  const allClips: Clip[] = []
  for (const t of timeline.tracks) allClips.push(...t.clips)
  for (const clip of allClips) {
    if (isTextClip(clip) || assetIds.has(clip.mediaRef)) continue
    const entry = findEntry(manifest, clip.mediaRef)
    const p = entry ? resolveEntrySource(entry, options.projectPath) : null
    if (!entry || !p) continue
    const id = `a${aIdx++}`
    assetIds.set(clip.mediaRef, id)
    const kind = entry.type === 'image' ? 'image' : entry.type === 'audio' ? 'audio' : 'video'
    L.push(
      `    <asset id="${id}" name="${xmlEscape(entry.name ?? path.basename(p))}" src="file://${xmlEscape(p.replace(/\\/g, '/'))}" start="0s" duration="${secs(dur)}" hasVideo="${kind !== 'audio' ? 'YES' : 'NO'}" hasAudio="${kind !== 'image' && (entry.hasAudio || entry.type === 'audio') ? 'YES' : 'NO'}"/>`,
    )
  }
  L.push('  </assets>')
  L.push('  <library>')
  L.push('    <event name="Palmier Export">')
  L.push('      <project name="' + xmlEscape(timeline.name || 'Timeline') + '">')
  L.push(`        <sequence format="r1" duration="${secs(dur)}" tcStart="0s" tcFormat="NDF">`)

  const visualTracks = timeline.tracks.filter((t) => !isAudioTrack(t))
  if (visualTracks.length > 0) {
    L.push('          <spine>')
    for (const track of [...visualTracks].reverse()) {
      for (const clip of [...track.clips].sort((a, b) => a.startFrame - b.startFrame)) {
        const durFrames = clipDurationFrames(clip)
        if (durFrames <= 0) continue
        const offset = secs(Math.max(0, clip.startFrame))
        const clipDur = secs(durFrames)

        if (isTextClip(clip)) {
          const st = clip.textStyle
          if (!st) continue
          const canvasScale = h / 1080
          const fontScale = st.fontScale > 0 && Number.isFinite(st.fontScale) ? st.fontScale : 1
          const fs = round(st.fontSize * fontScale * canvasScale, 2)
          const align = st.alignment === 'left' ? 'start' : st.alignment === 'right' ? 'end' : 'middle'
          const rgb = rgbaHex(st.color).replace('0x', '#').toLowerCase()
          const alphaHex = Math.round(clamp01(st.color.a) * 255).toString(16).padStart(2, '0')
          const color = `${rgb}${st.color.a < 0.999 ? alphaHex : ''}`
          L.push(`          <title offset="${offset}" duration="${clipDur}" name="${xmlEscape('Text')}">`)
          L.push(
            `            <text><text-style fontFamily="${xmlEscape(st.fontName)}" fontSize="${fs}" fontColor="${color}" alignment="${align}">${xmlEscape(applyFontCase(clip.textContent ?? '', st.fontCase))}</text-style></text>`,
          )
          L.push('          </title>')
          continue
        }
        const srcId = assetIds.get(clip.mediaRef)
        if (!srcId) continue
        const startSec = secs((Math.max(0, clip.trimStartFrame) / rate) * (clip.speed || 1))
        L.push(
          `          <asset-clip ref="${srcId}" offset="${offset}" duration="${clipDur}" start="${startSec}" name="${xmlEscape('')}"/>`,
        )
      }
    }
    L.push('          </spine>')
  }
  L.push('        </sequence>')
  L.push('      </project>')
  L.push('    </event>')
  L.push('  </library>')
  L.push('</fcpxml>')
  return L.join('\n') + '\n'
}

// ---------------------------------------------------------------- queue

export interface ExportRequest extends ExportOptions {
  doc: ProjectFile
  manifest: MediaManifest
  outputPath: string
  filename?: string
  /** defaults to `manual` — the agent tool passes `agent` so it posts a notification */
  source?: ExportSource
}

interface QueueEntry {
  job: ExportJob
  request: ExportRequest
  seq: number
  cancelRequested: boolean
  child?: import('node:child_process').ChildProcess
}

export type JobListener = (job: ExportJob) => void

const TERMINAL_STATUSES: ReadonlySet<ExportJobStatus> = new Set(['completed', 'failed', 'canceled'])

export class ExportQueue {
  private entries: QueueEntry[] = []
  private seq = 0
  private running = false
  private listener: JobListener | null = null
  private finishListener: JobListener | null = null
  private notified = new Set<string>()

  onJobUpdate(fn: JobListener): void {
    this.listener = fn
  }

  /** Fires exactly once per job, the first time it reaches a terminal status. */
  onJobFinish(fn: JobListener): void {
    this.finishListener = fn
  }

  private emit(entry: QueueEntry): void {
    const snapshot = { ...entry.job }
    try {
      this.listener?.(snapshot)
    } catch {
      /* listener errors must never break the queue */
    }
    if (TERMINAL_STATUSES.has(entry.job.status) && !this.notified.has(entry.job.jobId)) {
      this.notified.add(entry.job.jobId)
      try {
        this.finishListener?.({ ...entry.job })
      } catch {
        /* listener errors must never break the queue */
      }
    }
  }

  /** Newest first. */
  listJobs(): ExportJob[] {
    return [...this.entries]
      .sort((a, b) => b.seq - a.seq)
      .map((e) => ({ ...e.job }))
  }

  getJob(id: string): ExportJob | null {
    const e = this.entries.find((x) => x.job.jobId === id)
    return e ? { ...e.job } : null
  }

  cancelJob(id: string): boolean {
    const e = this.entries.find((x) => x.job.jobId === id)
    if (!e) return false
    const s = e.job.status
    if (s === 'completed' || s === 'failed' || s === 'canceled') return false
    e.cancelRequested = true
    if (s === 'waiting' || s === 'queued') {
      e.job.status = 'canceled'
      e.job.finishedAt = Date.now()
      this.emit(e)
    } else {
      e.job.status = 'canceling'
      this.emit(e)
      try {
        e.child?.kill()
      } catch {
        /* ignore */
      }
    }
    return true
  }

  /**
   * `ExportQueue.clearFinished(for:)` — the Export sheet's "Clear Finished" button.
   * Drops completed/failed/canceled rows only; running work is untouched.
   */
  clearFinished(): number {
    const before = this.entries.length
    this.entries = this.entries.filter((e) => !TERMINAL_STATUSES.has(e.job.status))
    return before - this.entries.length
  }

  /** `ExportQueue.remove(_:)` — the Export sheet's per-row "Dismiss" for a finished job. */
  removeJob(id: string): boolean {
    const i = this.entries.findIndex((e) => e.job.jobId === id)
    if (i < 0 || !TERMINAL_STATUSES.has(this.entries[i].job.status)) return false
    this.entries.splice(i, 1)
    return true
  }

  enqueue(request: ExportRequest): ExportJob {
    const mode = normalizeMode(request.mode, request.format)
    const job: ExportJob = {
      jobId: uid(12),
      filename: request.filename ?? path.basename(request.outputPath),
      path: request.outputPath,
      mode,
      codec: normalizeCodec(request.codec),
      status: this.running ? 'queued' : 'waiting',
      progress: 0,
      warnings: [],
      source: request.source ?? 'manual',
      createdAt: Date.now(),
    }
    const entry: QueueEntry = { job, request: { ...request, mode }, seq: this.seq++, cancelRequested: false }
    this.entries.push(entry)
    this.emit(entry)
    void this.pump()
    return { ...job }
  }

  /** Serial execution: one export at a time, FIFO. */
  private async pump(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      for (;;) {
        const next = this.entries.find((e) => e.job.status === 'waiting' || e.job.status === 'queued')
        if (!next) break
        if (next.cancelRequested) {
          next.job.status = 'canceled'
          next.job.finishedAt = Date.now()
          this.emit(next)
          continue
        }
        await this.runJob(next)
      }
    } finally {
      this.running = false
    }
  }

  private async runJob(entry: QueueEntry): Promise<void> {
    const job = entry.job
    const req = entry.request
    job.status = 'preparing'
    job.startedAt = Date.now()
    this.emit(entry)

    const writtenTemps: string[] = []
    try {
      const timeline = resolveTimeline(req.doc, req)
      if (!timeline) throw new Error('timeline not found')

      const ext = path.extname(job.path).replace('.', '').toLowerCase() || defaultExt(job.mode)

      if (job.mode === 'palmier') {
        writePackage(job.path, req.doc, req.manifest)
        job.status = 'completed'
        job.progress = 1
        job.finishedAt = Date.now()
        this.emit(entry)
        return
      }

      if (job.mode === 'xml' || job.mode === 'fcpxml') {
        const xml =
          job.mode === 'xml' ? buildXMEML(timeline, req.manifest, req) : buildFCPXML(timeline, req.manifest, req)
        const staging = stagingPath(job.path, job.jobId, ext)
        fs.mkdirSync(path.dirname(job.path), { recursive: true })
        fs.writeFileSync(staging, xml, 'utf8')
        if (entry.cancelRequested) {
          fs.rmSync(staging, { force: true })
          job.status = 'canceled'
          job.finishedAt = Date.now()
          this.emit(entry)
          return
        }
        fs.renameSync(staging, job.path)
        job.status = 'completed'
        job.progress = 1
        job.finishedAt = Date.now()
        this.emit(entry)
        return
      }

      // ---- ffmpeg render
      const includeVideo = req.includeVideo !== false && job.mode !== 'audio'
      const includeAudio = req.includeAudio !== false
      if (!includeVideo && !includeAudio) throw new Error('export has neither video nor audio')
      const options: ExportOptions = {
        ...req,
        includeVideo,
        includeAudio,
        audioMediaIds: await probeAudioIds(req),
      }
      if (includeVideo) {
        const text = await prepareTextLayers(timeline)
        options.textLayers = text.layers
        options.textLayerWarnings = text.warnings
      }
      const graph = buildFilterGraph(timeline, req.manifest, options)
      job.warnings = [...graph.warnings]
      for (const tf of graph.tempFiles) {
        fs.mkdirSync(path.dirname(tf.path), { recursive: true })
        fs.writeFileSync(tf.path, tf.content as never)
        writtenTemps.push(tf.path)
      }
      if (entry.cancelRequested) {
        job.status = 'canceled'
        job.finishedAt = Date.now()
        this.emit(entry)
        return
      }

      const profile = outputProfile({ ...req, includeVideo, includeAudio })
      const staging = stagingPath(job.path, job.jobId, ext)
      fs.mkdirSync(path.dirname(job.path), { recursive: true })
      if (fs.existsSync(job.path) && req.overwrite === false) {
        throw new Error(`output already exists: ${job.path}`)
      }

      const args = [
        '-y',
        '-hide_banner',
        ...graph.args,
        ...(includeVideo ? profile.vcodec : ['-vn']),
        ...(includeAudio ? profile.acodec : ['-an']),
        ...profile.extra,
        '-progress', 'pipe:1',
        '-nostats',
        staging,
      ]

      const totalUs = (graph.durationFrames / (req.fps || timeline.fps)) * 1_000_000
      await this.spawnFfmpeg(entry, args, totalUs)

      const statusNow = job.status as ExportJobStatus
      if (entry.cancelRequested || statusNow === 'canceling' || statusNow === 'canceled') {
        fs.rmSync(staging, { force: true })
        job.status = 'canceled'
        job.finishedAt = Date.now()
        this.emit(entry)
        return
      }
      if (statusNow === 'failed') return

      if (includeVideo) {
        // what `exportComplete(size:)` reports — the frame size ffmpeg actually rendered
        const width = Math.max(16, Math.round(timeline.width))
        const height = Math.max(16, Math.round(timeline.height))
        const scaled = outputSizeFor(width, height, req.resolution)
        job.outputSize = scaled ? { width: scaled.w, height: scaled.h } : { width, height }
      }
      fs.renameSync(staging, job.path)
      job.status = 'completed'
      job.progress = 1
      job.finishedAt = Date.now()
      this.emit(entry)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (entry.cancelRequested) {
        job.status = 'canceled'
      } else {
        job.status = 'failed'
        job.error = msg
      }
      job.finishedAt = Date.now()
      this.emit(entry)
    } finally {
      for (const p of writtenTemps) {
        try {
          fs.rmSync(p, { force: true })
        } catch {
          /* best effort */
        }
      }
    }
  }

  private spawnFfmpeg(entry: QueueEntry, args: string[], totalUs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const bin = resolveFfmpeg()
      const child = spawn(bin, args, { windowsHide: true })
      entry.child = child
      const job = entry.job
      let stderrBuf = ''
      let settled = false
      const done = (fn: () => void): void => {
        if (settled) return
        settled = true
        fn()
      }

      child.stdout.on('data', (d: Buffer) => {
        for (const line of d.toString('utf8').split(/\r?\n/)) {
          const t = line.trim()
          const m = /^out_time_us=(\d+)$/.exec(t)
          if (m && totalUs > 0) {
            job.progress = round(Math.min(1, Number(m[1]) / totalUs), 3)
            if (job.status === 'preparing' || job.status === 'waiting' || job.status === 'queued') {
              job.status = 'exporting'
            }
            this.emit(entry)
          } else if (t === 'progress=end') {
            job.progress = 1
          }
        }
      })
      child.stderr.on('data', (d: Buffer) => {
        stderrBuf += d.toString('utf8')
        // Keep a generous tail: the failing filter/line is usually the last thing
        // ffmpeg prints, but a 600-char slice regularly cut it down to "Conversion
        // failed!" and hid the actual cause. 120k covers a full multi-line error block.
        if (stderrBuf.length > 120_000) stderrBuf = stderrBuf.slice(-120_000)
        if (job.status === 'preparing' || job.status === 'waiting' || job.status === 'queued') {
          job.status = 'exporting'
          this.emit(entry)
        }
      })
      child.on('error', (e) => done(() => reject(e)))
      child.on('close', (code) => {
        entry.child = undefined
        if (entry.cancelRequested) return done(() => resolve())
        if (code === 0) return done(() => resolve())
        done(() => {
          job.status = 'failed'
          job.error = `ffmpeg exited with code ${code}: ${tail(stderrBuf, 12_000)}`
          this.emit(entry)
          reject(new Error(job.error))
        })
      })
    })
  }
}

async function probeAudioIds(req: ExportRequest): Promise<Set<string>> {
  const ids = new Set<string>()
  const { probe } = await import('../ffmpeg')
  const seen = new Set<string>()
  for (const tl of req.doc.timelines) {
    for (const track of tl.tracks) {
      for (const clip of track.clips) {
        const entry = findEntry(req.manifest, clip.mediaRef)
        if (!entry || seen.has(entry.id)) continue
        seen.add(entry.id)
        if (entry.type === 'audio' || entry.hasAudio !== undefined) {
          if (entry.type === 'audio' || entry.hasAudio) ids.add(entry.id)
          continue
        }
        const p = resolveEntrySource(entry, req.projectPath)
        if (!p) continue
        try {
          const info = await probe(p)
          if (info.hasAudio) ids.add(entry.id)
        } catch {
          /* treat as no audio */
        }
      }
    }
  }
  return ids
}

function tail(s: string, nChars: number): string {
  return s.length <= nChars ? s : s.slice(-nChars)
}

/** Hidden staging file next to the destination: .<stem>-<jobid>.partial.<ext> */
function stagingPath(finalPath: string, jobId: string, ext: string): string {
  const dir = path.dirname(finalPath)
  const stem = path.basename(finalPath, path.extname(finalPath))
  return path.join(dir, `.${stem}-${jobId}.partial.${ext}`)
}

function defaultExt(mode: ExportMode, codec?: string): string {
  if (mode === 'xml' || mode === 'fcpxml') return mode
  if (mode === 'palmier') return 'palmier'
  if (mode === 'audio') return 'm4a'
  return isHdrCodec(codec) ? 'mov' : 'mp4'
}

function normalizeCodec(c?: string): ExportCodec {
  const s = (c ?? 'H.264').trim()
  if (/prores/i.test(s)) return 'ProRes'
  // Must precede the plain-HEVC test: "HEVC 10-bit HDR" also matches /hevc/.
  if (isHdrCodec(s)) return 'HEVC 10-bit HDR'
  if (/265|hevc/i.test(s)) return 'H.265'
  return 'H.264'
}

function normalizeMode(m?: string, format?: string): ExportMode {
  const s = (m ?? format ?? 'video').trim().toLowerCase()
  if (s === 'palmier' || s === 'xml' || s === 'fcpxml' || s === 'audio') return s
  return 'video'
}

function resolveTimeline(doc: ProjectFile, options: ExportOptions): Timeline | null {
  if (options.timelineId) {
    const t = doc.timelines.find((x) => x.id === options.timelineId)
    if (t) return t
  }
  const active = doc.activeTimelineId ? doc.timelines.find((t) => t.id === doc.activeTimelineId) : null
  return active ?? doc.timelines[0] ?? null
}

// ---------------------------------------------------------------- public API

let _queue: ExportQueue | null = null

export function getExportQueue(): ExportQueue {
  if (!_queue) _queue = new ExportQueue()
  return _queue
}

/**
 * `manage_exports`' queue-position projection: the queue runs oldest-first, so the
 * position of a pending job is counted from the tail of the newest-first list.
 */
export function queuePositions(jobs: ExportJob[]): Map<string, number> {
  const pending = jobs.filter((j) => j.status === 'waiting' || j.status === 'queued').reverse()
  const position = new Map<string, number>()
  pending.forEach((j, i) => position.set(j.jobId, i + 1))
  return position
}

/**
 * The Export sheet's queue rows: the same projection `manage_exports list` returns, plus
 * `createdAt` and `source` — the two things `ExportView` reads straight off `ExportJob`
 * in-process. Swift's MCP output stays untouched; the sheet talks to the queue directly.
 */
export function sheetRows(queue: ExportQueue = getExportQueue()): ExportJobRow[] {
  const all = queue.listJobs()
  const position = queuePositions(all)
  return all.map((job) => {
    const row: ExportJobRow = {
      jobId: job.jobId,
      filename: job.filename,
      path: job.path,
      status: job.status,
      progress: Math.round(job.progress * 100),
      createdAt: job.createdAt,
      source: job.source
    }
    const at = position.get(job.jobId)
    if (at !== undefined) row.queuePosition = at
    if (job.error) row.error = job.error
    if (job.warnings.length) row.warnings = job.warnings
    return row
  })
}

/** Enqueue an export; resolves with the job snapshot immediately. */
export async function exportTimeline(options: ExportRequest): Promise<ExportJob> {
  const queue = getExportQueue()
  const request: ExportRequest = {
    ...options,
    filename: options.filename ?? path.basename(options.outputPath),
  }
  return queue.enqueue(request)
}
