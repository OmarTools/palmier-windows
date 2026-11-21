/**
 * Color grading + effect-stack MCP tools — port of `ToolExecutor+Color.swift`,
 * `ToolExecutor+Effect.swift` and `ToolExecutor+Denoise.swift`.
 *
 * Hue-curve representation differs from the Swift model on purpose: the port stores the three
 * maps as sampled `number[]` arrays (36 bins, bin `i` centered on `i·10°`) so a grade stays a
 * plain JSON blob. `compileHueCurves` snaps every target onto that grid, samples the bump curve
 * cyclically at the bin centers and therefore round-trips exactly through `get_timeline` →
 * `apply_color`. `colorProjection` (executor.ts) performs the inverse mapping.
 *
 * Frame measurement round-trips through ffmpeg: the composited frame comes back as PNG (either
 * straight from ffmpeg for a raw asset, or from the renderer for a graded clip), is resampled to
 * a 256×256 RGB grid and measured with a direct port of `ColorScopes.measure`.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import {
  ToolOutput, ToolError, ok, validateUnknownKeys, resolveClips, store, clipEnd,
  optString, optBool, optInt, optNumber, optStringArray, optObject,
  Clip, Effect, clampParam, resolveParamValue, EFFECT_BY_ID
} from '../helpers'
import { EFFECT_CANONICAL_ORDER } from '@shared/effects'
import { extractFrame, resolveFfmpeg } from '../../ffmpeg'
import { renderTimelineFrame } from '../../framebridge'
import { rowsFor } from './clips'
import { colorProjection } from '../executor'
import { newId } from '@shared/model'

type Args = Record<string, unknown>

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

const KNOBS: [string, number, number][] = [
  ['exposure', -3, 3],
  ['contrast', 0.5, 1.5],
  ['saturation', 0, 2],
  ['vibrance', -1, 1],
  ['temperature', 2000, 11000],
  ['tint', -100, 100],
  ['highlights', -1, 1],
  ['shadows', -1, 1],
  ['blacks', -1, 1],
  ['whites', -1, 1],
  ['shadowsHue', 0, 360],
  ['shadowsAmount', 0, 1],
  ['shadowsLum', -0.5, 0.5],
  ['midsHue', 0, 360],
  ['midsAmount', 0, 1],
  ['midsGamma', 0.5, 2],
  ['highsHue', 0, 360],
  ['highsAmount', 0, 1],
  ['highsGain', 0.5, 1.5]
]
const KNOB_NAMES = KNOBS.map(([k]) => k)
const CURVE_NAMES = ['masterCurve', 'redCurve', 'greenCurve', 'blueCurve'] as const
const CURVE_CHANNELS = ['master', 'red', 'green', 'blue'] as const

const APPLY_COLOR_KEYS = [
  'clipIds', 'reset', 'color',
  ...KNOB_NAMES,
  ...CURVE_NAMES,
  'hueCurves', 'hueCurvesRaw', 'lut'
]
/**
 * The pasted `color` object is apply_color's own vocabulary; `hueCurvesRaw` is the extra
 * raw control-point form (the `hueCurves` targets compile one-way, so free shapes round-trip
 * through the points — the original emits the same key from its `colorObject`).
 */
const COLOR_OBJECT_KEYS = APPLY_COLOR_KEYS.filter((k) => k !== 'clipIds' && k !== 'reset')
const HUE_TARGET_KEYS = ['targetHue', 'hueShift', 'satScale', 'lumShift']

/** Bins of the sampled hue maps: bin i is centered on i·10°. */
const HUE_BINS = 36
/** ~22° selectivity around each target hue (x-units of the hue curve). */
const HUE_BAND = 0.06
const NEUTRAL_Y = 0.5

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))
const clamp3 = (v: number): number => Math.round(v * 1000) / 1000
const wrap360 = (v: number): number => ((v % 360) + 360) % 360
const wrap01 = (v: number): number => ((v % 1) + 1) % 1

// ---------------------------------------------------------------------------
// small parsers
// ---------------------------------------------------------------------------

function optFinite(args: Args, key: string, path_: string, range?: [number, number]): number | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${path_}.${key}: expected finite number`)
  if (range && (v < range[0] || v > range[1])) {
    throw new ToolError(`${path_}.${key}: must be between ${range[0]} and ${range[1]}`)
  }
  return v
}

function requireObject(value: unknown, path_: string): Args {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ToolError(`${path_}: expected object`)
  return value as Args
}

function parseOptionalBool(raw: unknown, path_: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'boolean') throw new ToolError(`${path_}: expected boolean`)
  return raw
}

function parseCurveRows(raw: unknown, path_: string): CurvePoint[] {
  if (!Array.isArray(raw)) throw new ToolError(`${path_}: expected an array of [x, y] control points`)
  return raw.map((row, i) => {
    if (!Array.isArray(row) || row.length < 2) throw new ToolError(`${path_}[${i}]: expected [x, y]`)
    const [x, y] = row
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
      throw new ToolError(`${path_}[${i}]: expected two finite numbers`)
    }
    return { x: clamp3(clamp01(x)), y: clamp3(clamp01(y)) }
  })
}

interface HueTarget {
  targetHue: number
  hueShift?: number
  satScale?: number
  lumShift?: number
}

function parseHueTargets(raw: unknown, path_: string): HueTarget[] {
  const holder = requireObject(raw, path_)
  validateUnknownKeys(holder, ['targets'], path_)
  const list = holder.targets
  if (!Array.isArray(list)) throw new ToolError(`${path_}.targets: expected an array`)
  return list.map((item, i) => {
    const p = `${path_}.targets[${i}]`
    const t = requireObject(item, p)
    validateUnknownKeys(t, HUE_TARGET_KEYS, p)
    const targetHue = optFinite(t, 'targetHue', p)
    if (targetHue === undefined) throw new ToolError(`${p}: targetHue is required`)
    const hueShift = optFinite(t, 'hueShift', p, [-30, 30])
    const satScale = optFinite(t, 'satScale', p, [0, 2])
    const lumShift = optFinite(t, 'lumShift', p, [-0.5, 0.5])
    return { targetHue, hueShift, satScale, lumShift }
  })
}

interface KnobPatch {
  values: Record<string, number>
  curves: Partial<Record<'master' | 'red' | 'green' | 'blue', CurvePoint[]>>
  hueCurves?: HueTarget[]
  /** Raw hue-curve points — a present channel replaces that channel, absent keeps the clip's. */
  hueRaw?: Partial<Record<'hueVsHue' | 'hueVsSat' | 'hueVsLum', CurvePoint[]>>
  lutPath?: string
  lutStrength?: number
  /** `lut: {}` (neither path nor strength) removes the LUT. */
  lutClear?: boolean
  any: boolean
}

function parseKnobs(args: Args, path_: string): KnobPatch {
  const values: Record<string, number> = {}
  let any = false
  for (const [name, min, max] of KNOBS) {
    const v = optFinite(args, name, path_, [min, max])
    if (v !== undefined) {
      values[name] = clamp3(v)
      any = true
    }
  }

  const curves: KnobPatch['curves'] = {}
  if (args.masterCurve !== undefined && args.masterCurve !== null) {
    curves.master = parseCurveRows(args.masterCurve, `${path_}.masterCurve`); any = true
  }
  if (args.redCurve !== undefined && args.redCurve !== null) {
    curves.red = parseCurveRows(args.redCurve, `${path_}.redCurve`); any = true
  }
  if (args.greenCurve !== undefined && args.greenCurve !== null) {
    curves.green = parseCurveRows(args.greenCurve, `${path_}.greenCurve`); any = true
  }
  if (args.blueCurve !== undefined && args.blueCurve !== null) {
    curves.blue = parseCurveRows(args.blueCurve, `${path_}.blueCurve`); any = true
  }

  let hueCurves: HueTarget[] | undefined
  if (args.hueCurves !== undefined && args.hueCurves !== null) {
    hueCurves = parseHueTargets(args.hueCurves, `${path_}.hueCurves`)
    if (hueCurves.length) any = true
  }

  // `hueCurvesRaw` — the Inspector's free-point form. Per channel: present replaces that
  // channel on each target clip, absent keeps the clip's own, flat/empty clears it.
  let hueRaw: KnobPatch['hueRaw']
  if (args.hueCurvesRaw !== undefined && args.hueCurvesRaw !== null) {
    const raw = requireObject(args.hueCurvesRaw, `${path_}.hueCurvesRaw`)
    validateUnknownKeys(raw, ['hueVsHue', 'hueVsSat', 'hueVsLum'], `${path_}.hueCurvesRaw`)
    hueRaw = {}
    for (const k of ['hueVsHue', 'hueVsSat', 'hueVsLum'] as const) {
      if (raw[k] !== undefined && raw[k] !== null) {
        hueRaw[k] = parseCurveRows(raw[k], `${path_}.hueCurvesRaw.${k}`)
      }
    }
    any = true
  }

  let lutPath: string | undefined
  let lutStrength: number | undefined
  let lutClear = false
  if (args.lut !== undefined && args.lut !== null) {
    const lut = requireObject(args.lut, `${path_}.lut`)
    validateUnknownKeys(lut, ['path', 'strength'], `${path_}.lut`)
    const p = lut.path
    if (p !== undefined && p !== null) {
      if (typeof p !== 'string' || !p.length) throw new ToolError(`${path_}.lut.path: expected non-empty string`)
      lutPath = p
      any = true
    }
    lutStrength = optFinite(lut, 'strength', `${path_}.lut`, [0, 1])
    if (lutStrength !== undefined) lutStrength = clamp3(lutStrength)
    if (lutPath === undefined && lutStrength === undefined) lutClear = true
    any = true
  }

  return { values, curves, hueCurves, hueRaw, lutPath, lutStrength, lutClear, any }
}

// ---------------------------------------------------------------------------
// grade state — port of `GradeState`
// ---------------------------------------------------------------------------

interface CurvePoint { x: number; y: number }

interface GradeCurve {
  master: CurvePoint[]
  red: CurvePoint[]
  green: CurvePoint[]
  blue: CurvePoint[]
}

interface HueCurves {
  hueVsHue?: number[]
  hueVsSat?: number[]
  hueVsLum?: number[]
}

interface GradeState {
  exposure?: number; temperature?: number; tint?: number; contrast?: number
  highlights?: number; shadows?: number; blacks?: number; whites?: number
  shadowsHue?: number; shadowsAmount?: number; shadowsLum?: number
  midsHue?: number; midsAmount?: number; midsGamma?: number
  highsHue?: number; highsAmount?: number; highsGain?: number
  vibrance?: number; saturation?: number
  curve?: GradeCurve
  hueCurves?: HueCurves
  lutPath?: string
  lutIntensity?: number
}

const pval = (e: Effect, key: string): number | undefined => {
  const v = e.params[key]?.value
  return typeof v === 'number' ? v : undefined
}
const pstr = (e: Effect, key: string): string | undefined => e.params[key]?.string

function parseGradeCurveJson(json: string | undefined): GradeCurve | undefined {
  if (!json) return undefined
  try {
    const raw = JSON.parse(json)
    const pick = (k: string): CurvePoint[] => (Array.isArray(raw?.[k]) ? raw[k] : [])
    const curve: GradeCurve = { master: pick('master'), red: pick('red'), green: pick('green'), blue: pick('blue') }
    return curve
  } catch {
    return undefined
  }
}

function parseHueCurvesJson(json: string | undefined): HueCurves | undefined {
  if (!json) return undefined
  try {
    const raw = JSON.parse(json)
    const pick = (k: string): number[] | undefined =>
      Array.isArray(raw?.[k]) && raw[k].length ? (raw[k] as number[]) : undefined
    const hc: HueCurves = { hueVsHue: pick('hueVsHue'), hueVsSat: pick('hueVsSat'), hueVsLum: pick('hueVsLum') }
    return hc.hueVsHue || hc.hueVsSat || hc.hueVsLum ? hc : undefined
  } catch {
    return undefined
  }
}

/** Reads the `color.*` effects off a clip (disabled ones still carry the grade's meaning). */
function gradeFromEffects(effects: Effect[] | undefined): GradeState {
  const state: GradeState = {}
  if (!effects) return state
  for (const e of effects) {
    switch (e.type) {
      case 'color.exposure': state.exposure = pval(e, 'ev'); break
      case 'color.temperature': state.temperature = pval(e, 'temperature'); state.tint = pval(e, 'tint'); break
      case 'color.contrast': state.contrast = pval(e, 'amount'); break
      case 'color.highlightsShadows': state.highlights = pval(e, 'highlights'); state.shadows = pval(e, 'shadows'); break
      case 'color.blacksWhites': state.blacks = pval(e, 'blacks'); state.whites = pval(e, 'whites'); break
      case 'color.vibrance': state.vibrance = pval(e, 'amount'); break
      case 'color.saturation': state.saturation = pval(e, 'amount'); break
      case 'color.curves': state.curve = parseGradeCurveJson(pstr(e, 'curve')); break
      case 'color.hueCurves': state.hueCurves = parseHueCurvesJson(pstr(e, 'curves')); break
      case 'color.lut': state.lutPath = pstr(e, 'path'); state.lutIntensity = pval(e, 'intensity'); break
      case 'color.wheels': {
        const lift = hueAmount(pval(e, 'lift_x') ?? 0, pval(e, 'lift_y') ?? 0)
        state.shadowsHue = lift.hue; state.shadowsAmount = lift.amount; state.shadowsLum = pval(e, 'lift_m')
        const gamma = hueAmount(pval(e, 'gamma_x') ?? 0, pval(e, 'gamma_y') ?? 0)
        state.midsHue = gamma.hue; state.midsAmount = gamma.amount; state.midsGamma = pval(e, 'gamma_m')
        const gain = hueAmount(pval(e, 'gain_x') ?? 0, pval(e, 'gain_y') ?? 0)
        state.highsHue = gain.hue; state.highsAmount = gain.amount; state.highsGain = pval(e, 'gain_m')
        break
      }
      default: break
    }
  }
  return state
}

function hueAmount(x: number, y: number): { hue?: number; amount?: number } {
  const amount = Math.sqrt(x * x + y * y)
  if (amount <= 1e-6) return {}
  let deg = (Math.atan2(y, x) * 180) / Math.PI
  if (deg < 0) deg += 360
  return { hue: deg, amount }
}

function xy(hue: number | undefined, amount: number | undefined): { x: number; y: number } {
  const a = ((hue ?? 0) * Math.PI) / 180
  const r = amount ?? 0
  return { x: r * Math.cos(a), y: r * Math.sin(a) }
}

/** A pasted `color` object — the shape `colorProjection` emits (plus `hueCurvesRaw` points). */
function gradeFromColorDict(d: Args): GradeState {
  const state: GradeState = {}
  for (const [name] of KNOBS) {
    const v = d[name]
    if (typeof v === 'number' && Number.isFinite(v)) state[name as keyof GradeState] = clamp3(v) as never
  }

  const hasCurves = CURVE_NAMES.some((k) => d[k] !== undefined && d[k] !== null)
  if (hasCurves) {
    state.curve = {
      master: d.masterCurve !== undefined && d.masterCurve !== null ? parseCurveRows(d.masterCurve, 'apply_color.color.masterCurve') : [],
      red: d.redCurve !== undefined && d.redCurve !== null ? parseCurveRows(d.redCurve, 'apply_color.color.redCurve') : [],
      green: d.greenCurve !== undefined && d.greenCurve !== null ? parseCurveRows(d.greenCurve, 'apply_color.color.greenCurve') : [],
      blue: d.blueCurve !== undefined && d.blueCurve !== null ? parseCurveRows(d.blueCurve, 'apply_color.color.blueCurve') : []
    }
  }

  if (d.hueCurves !== undefined && d.hueCurves !== null) {
    const targets = parseHueTargets(d.hueCurves, 'apply_color.color.hueCurves')
    if (targets.length) state.hueCurves = compileHueCurves(targets)
  } else if (d.hueCurvesRaw !== undefined && d.hueCurvesRaw !== null) {
    // The raw control-point form (free shapes — the original's `colorObject` key).
    const raw = requireObject(d.hueCurvesRaw, 'apply_color.color.hueCurvesRaw')
    validateUnknownKeys(raw, ['hueVsHue', 'hueVsSat', 'hueVsLum'], 'apply_color.color.hueCurvesRaw')
    const pick = (k: 'hueVsHue' | 'hueVsSat' | 'hueVsLum'): number[] | undefined => {
      const v = raw[k]
      if (v === undefined || v === null) return undefined
      return sampleBins(parseCurveRows(v, `apply_color.color.hueCurvesRaw.${k}`))
    }
    const hc: HueCurves = { hueVsHue: pick('hueVsHue'), hueVsSat: pick('hueVsSat'), hueVsLum: pick('hueVsLum') }
    if (hc.hueVsHue || hc.hueVsSat || hc.hueVsLum) state.hueCurves = hc
  }

  if (d.lut !== undefined && d.lut !== null) {
    const lut = requireObject(d.lut, 'apply_color.color.lut')
    validateUnknownKeys(lut, ['path', 'strength'], 'apply_color.color.lut')
    if (typeof lut.path === 'string') state.lutPath = lut.path
    if (typeof lut.strength === 'number' && Number.isFinite(lut.strength)) state.lutIntensity = clamp3(clamp01(lut.strength))
  }
  return state
}

// ---------------------------------------------------------------------------
// hue curve compilation
// ---------------------------------------------------------------------------

function bump(pts: CurvePoint[], center: number, y: number): void {
  pts.push({ x: wrap01(center), y })
  pts.push({ x: wrap01(center - HUE_BAND), y: NEUTRAL_Y })
  pts.push({ x: wrap01(center + HUE_BAND), y: NEUTRAL_Y })
}

/** Sort by x; on a collision keep the more extreme (non-neutral) point. */
function finalizePoints(pts: CurvePoint[]): CurvePoint[] {
  if (!pts.length) return []
  const byX = new Map<number, CurvePoint>()
  const ordered = [...pts].sort((a, b) => Math.abs(a.y - NEUTRAL_Y) - Math.abs(b.y - NEUTRAL_Y))
  for (const p of ordered) byX.set(p.x, { x: p.x, y: clamp3(p.y) })
  return [...byX.values()].sort((a, b) => a.x - b.x)
}

function lerp(a: CurvePoint, b: CurvePoint, x: number): number {
  const t = b.x - a.x === 0 ? 0 : (x - a.x) / (b.x - a.x)
  return a.y + (b.y - a.y) * t
}

/** Cyclic piecewise-linear eval — wraps across the hue seam (port of `HueCurves.eval`). */
function evalCyclic(pts: CurvePoint[], x: number): number {
  if (!pts.length) return NEUTRAL_Y
  const p = [...pts].sort((a, b) => a.x - b.x)
  const first = p[0]
  const last = p[p.length - 1]
  if (x < first.x) return lerp({ x: last.x - 1, y: last.y }, first, x)
  for (let i = 1; i < p.length; i++) if (x <= p[i].x) return lerp(p[i - 1], p[i], x)
  return lerp(last, { x: first.x + 1, y: first.y }, x)
}

function sampleBins(pts: CurvePoint[]): number[] | undefined {
  const finalized = finalizePoints(pts)
  if (!finalized.length) return undefined
  const out = new Array<number>(HUE_BINS)
  for (let i = 0; i < HUE_BINS; i++) out[i] = clamp3(evalCyclic(finalized, i / HUE_BINS))
  return out.some((y) => Math.abs(y - NEUTRAL_Y) >= 1e-4) ? out : undefined
}

/**
 * Compiles semantic hue targets into the sampled hue maps. Targets are snapped onto the 10°
 * bin grid first, so the bump peak lands exactly on a sample and the round trip is a fixed point.
 */
function compileHueCurves(targets: HueTarget[]): HueCurves {
  const hue: CurvePoint[] = []
  const sat: CurvePoint[] = []
  const lum: CurvePoint[] = []
  for (const t of targets) {
    const center = wrap360(Math.round(t.targetHue / 10) * 10) / 360
    if (t.hueShift !== undefined && Math.abs(t.hueShift) > 1e-6) {
      bump(hue, center, NEUTRAL_Y + Math.min(30, Math.max(-30, t.hueShift)) / 60)
    }
    if (t.satScale !== undefined && Math.abs(t.satScale - 1) > 1e-6) {
      bump(sat, center, NEUTRAL_Y + (Math.min(2, Math.max(0, t.satScale)) - 1) / 2)
    }
    if (t.lumShift !== undefined && Math.abs(t.lumShift) > 1e-6) {
      bump(lum, center, NEUTRAL_Y + Math.min(0.5, Math.max(-0.5, t.lumShift)))
    }
  }
  return { hueVsHue: sampleBins(hue), hueVsSat: sampleBins(sat), hueVsLum: sampleBins(lum) }
}

function isIdentityCurve(c: GradeCurve | undefined): boolean {
  if (!c) return true
  const identity = [{ x: 0, y: 0 }, { x: 1, y: 1 }]
  const neutral = (pts: CurvePoint[]): boolean =>
    pts.length === 0 || (pts.length === identity.length && pts.every((p, i) => p.x === identity[i].x && p.y === identity[i].y))
  return neutral(c.master) && neutral(c.red) && neutral(c.green) && neutral(c.blue)
}

// ---------------------------------------------------------------------------
// effect stack construction
// ---------------------------------------------------------------------------

function makeEffect(type: string, params: Record<string, { value?: number; string?: string }>): Effect {
  return { id: newId(), type, enabled: true, params }
}

/** Emits effects in `EFFECT_CANONICAL_ORDER` so an agent grade renders like the UI's. */
function buildStack(state: GradeState): Effect[] {
  const stack: Effect[] = []
  if (state.exposure !== undefined) stack.push(makeEffect('color.exposure', { ev: { value: clamp3(state.exposure) } }))
  if (state.contrast !== undefined) stack.push(makeEffect('color.contrast', { amount: { value: clamp3(state.contrast) } }))
  if (state.highlights !== undefined || state.shadows !== undefined) {
    stack.push(makeEffect('color.highlightsShadows', {
      highlights: { value: clamp3(state.highlights ?? 0) },
      shadows: { value: clamp3(state.shadows ?? 0) }
    }))
  }
  if (state.blacks !== undefined || state.whites !== undefined) {
    stack.push(makeEffect('color.blacksWhites', {
      blacks: { value: clamp3(state.blacks ?? 0) },
      whites: { value: clamp3(state.whites ?? 0) }
    }))
  }
  if (state.temperature !== undefined || state.tint !== undefined) {
    stack.push(makeEffect('color.temperature', {
      temperature: { value: clamp3(state.temperature ?? 6500) },
      tint: { value: clamp3(state.tint ?? 0) }
    }))
  }
  if (state.vibrance !== undefined) stack.push(makeEffect('color.vibrance', { amount: { value: clamp3(state.vibrance) } }))
  if (state.saturation !== undefined) stack.push(makeEffect('color.saturation', { amount: { value: clamp3(state.saturation) } }))

  const wheels: (number | undefined)[] = [
    state.shadowsHue, state.shadowsAmount, state.shadowsLum,
    state.midsHue, state.midsAmount, state.midsGamma,
    state.highsHue, state.highsAmount, state.highsGain
  ]
  // Neutral zones carry no meaning (a hue with zero amount already collapses to the origin
  // in `xy`), so a fully neutral wheel state emits no effect — the original's section Reset
  // leaves the stack without `color.wheels` too.
  const wheelsNeutral =
    (state.shadowsAmount ?? 0) === 0 && (state.shadowsLum ?? 0) === 0 &&
    (state.midsAmount ?? 0) === 0 && (state.midsGamma ?? 1) === 1 &&
    (state.highsAmount ?? 0) === 0 && (state.highsGain ?? 1) === 1
  if (wheels.some((v) => v !== undefined) && !wheelsNeutral) {
    const lift = xy(state.shadowsHue, state.shadowsAmount)
    const gamma = xy(state.midsHue, state.midsAmount)
    const gain = xy(state.highsHue, state.highsAmount)
    stack.push(makeEffect('color.wheels', {
      lift_x: { value: clamp3(lift.x) }, lift_y: { value: clamp3(lift.y) }, lift_m: { value: clamp3(state.shadowsLum ?? 0) },
      gamma_x: { value: clamp3(gamma.x) }, gamma_y: { value: clamp3(gamma.y) }, gamma_m: { value: clamp3(state.midsGamma ?? 1) },
      gain_x: { value: clamp3(gain.x) }, gain_y: { value: clamp3(gain.y) }, gain_m: { value: clamp3(state.highsGain ?? 1) }
    }))
  }

  if (state.curve && !isIdentityCurve(state.curve)) {
    stack.push(makeEffect('color.curves', { curve: { string: JSON.stringify(state.curve) } }))
  }
  if (state.hueCurves && (state.hueCurves.hueVsHue || state.hueCurves.hueVsSat || state.hueCurves.hueVsLum)) {
    stack.push(makeEffect('color.hueCurves', { curves: { string: JSON.stringify(state.hueCurves) } }))
  }
  if (state.lutPath) {
    stack.push(makeEffect('color.lut', {
      path: { string: state.lutPath },
      intensity: { value: clamp3(state.lutIntensity ?? 1) }
    }))
  }
  return stack
}

function applyKnobs(state: GradeState, patch: KnobPatch, lutDestPath: string | undefined): void {
  for (const [k, v] of Object.entries(patch.values)) {
    state[k as keyof GradeState] = v as never
  }
  const anyCurve = CURVE_CHANNELS.some((c) => patch.curves[c] !== undefined)
  if (anyCurve) {
    const curve = state.curve ?? { master: [], red: [], green: [], blue: [] }
    for (const c of CURVE_CHANNELS) {
      const pts = patch.curves[c]
      if (pts) curve[c] = pts
    }
    state.curve = curve
  }
  if (patch.hueCurves?.length) state.hueCurves = compileHueCurves(patch.hueCurves)
  if (patch.hueRaw) {
    const hc: HueCurves = { ...state.hueCurves }
    for (const k of ['hueVsHue', 'hueVsSat', 'hueVsLum'] as const) {
      const pts = patch.hueRaw[k]
      if (pts === undefined) continue
      const bins = sampleBins(pts)          // flat/empty channel → cleared
      if (bins) hc[k] = bins
      else delete hc[k]
    }
    state.hueCurves = hc.hueVsHue || hc.hueVsSat || hc.hueVsLum ? hc : undefined
  }
  if (patch.lutClear) {
    state.lutPath = undefined
    state.lutIntensity = undefined
  } else if (lutDestPath) {
    state.lutPath = lutDestPath
    state.lutIntensity = patch.lutStrength !== undefined ? patch.lutStrength : 1
  } else if (patch.lutStrength !== undefined) {
    state.lutIntensity = patch.lutStrength   // re-blend the existing LUT
  }
}

// ---------------------------------------------------------------------------
// .cube LUT storage — port of `LUTLoader.store`
// ---------------------------------------------------------------------------

function expandTilde(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

function isValidCube(text: string): boolean {
  return /^\s*LUT_3D_SIZE\s+\d+/m.test(text)
}

/** Validates a .cube file and copies it into `<project>/media/luts` so it survives saves. */
function storeLut(rawPath: string): string {
  const src = path.resolve(expandTilde(rawPath.trim()))
  if (!fs.existsSync(src)) throw new ToolError(`No file at path: ${src}`)
  const base = path.basename(src)
  if (path.extname(src).toLowerCase() !== '.cube') throw new ToolError(`Not a valid .cube 3D LUT: ${base}`)

  let text: string
  try {
    text = fs.readFileSync(src, 'utf8')
  } catch {
    throw new ToolError(`Not a valid .cube 3D LUT: ${base}`)
  }
  if (!isValidCube(text)) throw new ToolError(`Not a valid .cube 3D LUT: ${base}`)

  if (!store.projectPath) return src   // no project open — reference in place

  const lutsDir = path.join(store.projectPath, 'media', 'luts')
  fs.mkdirSync(lutsDir, { recursive: true })
  const stem = base.slice(0, -path.extname(base).length)
  let dest = path.join(lutsDir, base)
  if (path.resolve(dest) === src) return dest
  if (fs.existsSync(dest)) {
    let same = false
    try { same = fs.readFileSync(dest).equals(fs.readFileSync(src)) } catch { same = false }
    if (!same) {
      let n = 1
      while (fs.existsSync(path.join(lutsDir, `${stem}-${n}.cube`))) n++
      dest = path.join(lutsDir, `${stem}-${n}.cube`)
    }
  }
  fs.copyFileSync(src, dest)
  return dest
}

// ---------------------------------------------------------------------------
// apply_color
// ---------------------------------------------------------------------------

export const applyColor = (args: Args): ToolOutput => {
  validateUnknownKeys(args, APPLY_COLOR_KEYS, 'apply_color')

  const clipIds = optStringArray(args, 'clipIds') ?? []
  if (!clipIds.length) throw new ToolError('clipIds is empty.')

  const colorDict = optObject(args, 'color')
  const patch = parseKnobs(args, 'apply_color')
  const reset = optBool(args, 'reset') ?? false

  if (colorDict) {
    if (patch.any || reset) {
      throw new ToolError("'color' pastes a complete grade — don't combine it with individual knobs or reset.")
    }
    validateUnknownKeys(colorDict, COLOR_OBJECT_KEYS, 'apply_color.color')
  } else if (!patch.any && !reset) {
    throw new ToolError('No grade parameters provided.')
  }

  const timeline = store.activeTimeline()
  const targets = resolveClips(timeline, clipIds).map(({ track, clip }) => ({ track, clip, clipId: clip.id }))
  for (const { clip, clipId } of targets) {
    if (clip.mediaType !== 'video' && clip.mediaType !== 'image') {
      throw new ToolError(`Clip ${clipId} is a ${clip.mediaType} clip; apply_color needs a video or image clip.`)
    }
  }

  // LUT file I/O happens before any mutation so a bad path throws cleanly.
  const lutDestPath = patch.lutPath ? storeLut(patch.lutPath) : undefined
  let pastedStack: Effect[] | undefined
  if (colorDict) {
    const pasted = gradeFromColorDict(colorDict)
    if (pasted.lutPath) pasted.lutPath = storeLut(pasted.lutPath)
    if (pasted.lutIntensity !== undefined) pasted.lutIntensity = clamp3(clamp01(pasted.lutIntensity))
    pastedStack = buildStack(pasted)
  }

  const actionName = clipIds.length === 1 ? 'Color Grade (Agent)' : `Color Grade ×${clipIds.length} (Agent)`
  store.perform(actionName, () => {
    for (const { clip } of targets) {
      const nonColor = (clip.effects ?? []).filter((e) => !e.type.startsWith('color.'))
      if (pastedStack) {
        clip.effects = nonColor.concat(pastedStack.map((e) => ({ ...e, id: newId(), params: { ...e.params } })))
        continue
      }
      const disabledColor = reset
        ? new Set<string>()
        : new Set(
            (clip.effects ?? [])
              .filter((e) => e.type.startsWith('color.') && !e.enabled)
              .map((e) => e.type)
          )
      const state = gradeFromEffects(reset ? undefined : clip.effects)
      applyKnobs(state, patch, lutDestPath)
      const color = buildStack(state).map((e) => (disabledColor.has(e.type) ? { ...e, enabled: false } : e))
      clip.effects = nonColor.concat(color)
      if (!clip.effects.length) clip.effects = undefined
    }
  })

  const grades = targets.map(({ clip }) => JSON.stringify(colorProjection(clip)))
  const diverged = grades.some((g) => g !== grades[0])
  const notes = diverged
    ? ["Some clips' grades diverged — `color` echoes the first clip; get_timeline lists each clip's own grade."]
    : []
  const first = colorProjection(targets[0].clip)
  return ok({
    clips: rowsFor(timeline, clipIds),
    color: first,
    ...(notes.length ? { notes } : {}),
    summary: reset
      ? `Reset the grade on ${clipIds.length} clip${clipIds.length === 1 ? '' : 's'} and applied the new one.`
      : `Applied a color grade to ${clipIds.length} clip${clipIds.length === 1 ? '' : 's'}.`
  })
}

// ---------------------------------------------------------------------------
// apply_effect
// ---------------------------------------------------------------------------

interface EffectEntry {
  type: string
  params: Record<string, number>
  enabled?: boolean
}

function effectsOf(clip: Clip): { type: string; params: Record<string, number>; enabled?: boolean }[] {
  return (clip.effects ?? [])
    .filter((e) => !e.type.startsWith('color.'))
    .map((e) => ({
      type: e.type,
      params: Object.fromEntries(Object.keys(e.params).map((k) => [k, resolveParamValue(e.params, k, e.type, 0)])),
      ...(e.enabled ? {} : { enabled: false })
    }))
}

export const applyEffect = (args: Args): ToolOutput => {
  validateUnknownKeys(args, ['clipIds', 'effects', 'remove'], 'apply_effect')

  const clipIds = optStringArray(args, 'clipIds') ?? []
  if (!clipIds.length) throw new ToolError('clipIds is empty.')

  const rawAdds = args.effects === undefined || args.effects === null ? [] : args.effects
  if (!Array.isArray(rawAdds)) throw new ToolError('effects: expected an array.')
  const rawRemoves = args.remove === undefined || args.remove === null ? [] : args.remove
  if (!Array.isArray(rawRemoves)) throw new ToolError('remove: expected an array.')
  const removes = rawRemoves.map((x) => String(x))
  if (!rawAdds.length && !removes.length) {
    throw new ToolError('Provide effects to add/update or remove types to delete.')
  }

  const adds: EffectEntry[] = rawAdds.map((raw, i) => {
    const p = `effects[${i}]`
    const e = requireObject(raw, p)
    validateUnknownKeys(e, ['type', 'params', 'enabled'], p)
    const type = e.type
    if (typeof type !== 'string' || !type.length) throw new ToolError(`${p}.type: expected non-empty string`)
    const desc = EFFECT_BY_ID[type]
    if (!desc) throw new ToolError(`Unknown effect '${type}'. See the apply_effect description for available types.`)
    if (type.startsWith('color.')) throw new ToolError(`'${type}' is a color grade — use apply_color, not apply_effect.`)

    const params: Record<string, number> = {}
    if (e.params !== undefined && e.params !== null) {
      const rawParams = requireObject(e.params, `${p}.params`)
      const allowed = Object.keys(desc.params)
      const unknown = Object.keys(rawParams).filter((k) => !allowed.includes(k))
      if (unknown.length) {
        throw new ToolError(
          `${type}: unknown param(s) '${unknown.sort().join("', '")}'. Allowed: ${allowed.sort().join(', ')}.`
        )
      }
      for (const [k, v] of Object.entries(rawParams)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${p}.params.${k}: expected a finite number`)
        params[k] = clamp3(clampParam(type, k, v))
      }
    }
    const enabled = parseOptionalBool(e.enabled, `${p}.enabled`)
    return { type, params, enabled }
  })

  const timeline = store.activeTimeline()
  const targets = resolveClips(timeline, clipIds).map(({ track, clip }) => ({ track, clip, clipId: clip.id }))
  for (const { clip, clipId } of targets) {
    if (clip.mediaType !== 'video' && clip.mediaType !== 'image') {
      throw new ToolError(`Clip ${clipId} is a ${clip.mediaType} clip; apply_effect needs a video or image clip.`)
    }
  }

  const clearsBlur = adds.some((a) => a.type === 'blur.gaussian' && a.params.radius !== undefined)
  const clearedBlurIds = clearsBlur
    ? targets.filter(({ clip }) => (clip.effects ?? []).some(
        (e) => e.type === 'blur.gaussian' && (e.params.radius?.track?.keyframes.length ?? 0) > 0
      )).map(({ clipId }) => clipId)
    : []
  const notes = clearedBlurIds.length
    ? [`Static blur cleared existing blur keyframes on: ${clearedBlurIds.join(', ')}.`]
    : []

  const actionName = clipIds.length === 1 ? 'Apply Effect (Agent)' : `Apply Effect ×${clipIds.length} (Agent)`
  store.perform(actionName, () => {
    for (const { clip } of targets) {
      const stack = [...(clip.effects ?? [])]
      for (const type of removes) {
        for (let i = stack.length - 1; i >= 0; i--) if (stack[i].type === type) stack.splice(i, 1)
      }
      for (const entry of adds) {
        const desc = EFFECT_BY_ID[entry.type]
        if (!desc) continue
        let effect = stack.find((e) => e.type === entry.type)
        if (!effect) {
          effect = makeEffect(
            entry.type,
            Object.fromEntries(Object.entries(desc.params).map(([k, spec]) => [k, { value: spec.def }]))
          )
        } else {
          effect = { ...effect, params: { ...effect.params } }
        }
        if (entry.enabled !== undefined) effect.enabled = entry.enabled
        for (const [k, v] of Object.entries(entry.params)) effect.params[k] = { value: v }
        for (let i = stack.length - 1; i >= 0; i--) if (stack[i].type === entry.type) stack.splice(i, 1)
        const at = effectInsertIndex(stack, entry.type)
        stack.splice(at, 0, effect)
      }
      clip.effects = stack.length ? stack : undefined
    }
  })

  return ok({
    clips: rowsFor(timeline, clipIds),
    effects: effectsOf(targets[0].clip),
    ...(notes.length ? { notes } : {}),
    summary: `Edited the effect stack on ${clipIds.length} clip${clipIds.length === 1 ? '' : 's'}.`
  })
}

function effectInsertIndex(stack: Effect[], type: string): number {
  const rankOf = (t: string): number => {
    const i = EFFECT_CANONICAL_ORDER.indexOf(t)
    return i === -1 ? Number.MAX_SAFE_INTEGER : i
  }
  const rank = rankOf(type)
  const at = stack.findIndex((e) => rankOf(e.type) > rank)
  return at === -1 ? stack.length : at
}

// ---------------------------------------------------------------------------
// denoise_audio
// ---------------------------------------------------------------------------

export const denoiseAudio = (args: Args): ToolOutput => {
  validateUnknownKeys(args, ['clipIds', 'strength', 'enabled'], 'denoise_audio')

  const clipIds = optStringArray(args, 'clipIds') ?? []
  if (!clipIds.length) throw new ToolError('clipIds is empty.')

  const strength = optNumber(args, 'strength')
  if (strength !== undefined && (strength < 0 || strength > 1)) {
    throw new ToolError(`strength must be 0–1 (got ${strength})`)
  }
  const enabled = optBool(args, 'enabled') ?? true

  const timeline = store.activeTimeline()
  const targets = resolveClips(timeline, clipIds).map(({ track, clip }) => ({ track, clip, clipId: clip.id }))
  for (const { clip, clipId } of targets) {
    if (clip.mediaType !== 'audio') {
      throw new ToolError(`Clip ${clipId} is a ${clip.mediaType} clip; denoise_audio needs an audio clip.`)
    }
  }

  const actionName = enabled ? 'Denoise Audio (Agent)' : 'Disable Denoise (Agent)'
  store.perform(actionName, () => {
    for (const { clip } of targets) {
      const stack = [...(clip.effects ?? [])]
      const index = stack.findIndex((e) => e.type === 'audio.denoise')
      if (!enabled) {
        if (index !== -1) stack.splice(index, 1)   // the port removes rather than bypasses
      } else if (index === -1) {
        const spec = EFFECT_BY_ID['audio.denoise']?.params.amount
        const amount = clamp3(clampParam('audio.denoise', 'amount', strength ?? spec?.def ?? 0.6))
        stack.push(makeEffect('audio.denoise', { amount: { value: amount } }))
      } else if (strength !== undefined) {
        // `setDenoise`: `amount: nil` leaves the clip's current Strength alone — only
        // an explicit `strength` overwrites it (a Strength-less enable must not reset).
        const amount = clamp3(clampParam('audio.denoise', 'amount', strength))
        stack[index] = { ...stack[index], enabled: true, params: { ...stack[index].params, amount: { value: amount } } }
      } else {
        stack[index] = { ...stack[index], enabled: true }
      }
      clip.effects = stack.length ? stack : undefined
    }
  })

  return ok({
    clips: rowsFor(timeline, clipIds),
    ...(enabled ? {} : { removed: true }),
    ...(enabled ? { notes: ['Denoise bakes in the background; the preview picks it up automatically when it finishes.'] } : {}),
    summary: enabled
      ? `Denoise applied to ${clipIds.length} clip${clipIds.length === 1 ? '' : 's'}.`
      : `Denoise removed from ${clipIds.length} clip${clipIds.length === 1 ? '' : 's'}.`
  })
}

// ---------------------------------------------------------------------------
// inspect_color
// ---------------------------------------------------------------------------

export const inspectColor = async (args: Args): Promise<ToolOutput> => {
  validateUnknownKeys(args, ['clipId', 'mediaRef', 'atFrame', 'reference'], 'inspect_color')

  const clipId = optString(args, 'clipId')
  const mediaRef = optString(args, 'mediaRef')
  if (!clipId && !mediaRef) {
    throw new ToolError('Provide either clipId (measures the graded clip) or mediaRef (measures the raw asset).')
  }
  const atFrame = optInt(args, 'atFrame')
  const reference = optString(args, 'reference')

  const timeline = store.activeTimeline()
  let png: Buffer
  let subjectKey: 'clip' | 'media'

  if (clipId) {
    const hit = resolveClips(timeline, [clipId])[0]
    const clip = hit.clip
    if (clip.mediaType !== 'video' && clip.mediaType !== 'image') {
      throw new ToolError(`Clip ${clipId} is a ${clip.mediaType} clip; inspect_color needs a video or image clip.`)
    }
    const frame = atFrame !== undefined
      ? Math.max(clip.startFrame, Math.min(clipEnd(clip) - 1, atFrame))
      : Math.floor((clip.startFrame + clipEnd(clip)) / 2)
    // The renderer owns decoding + grading, so the returned frame is the clip's real look.
    png = bufferFromDataUrl(await renderTimelineFrame({ timelineId: timeline.id, frame, width: 640, clipId }))
    subjectKey = 'clip'
  } else {
    png = await rawAssetFrame(mediaRef!, 'Media')
    subjectKey = 'media'
  }

  const scopes = await measurePng(png)
  if (!scopes) throw new ToolError('Could not measure the frame.')

  const payload: Record<string, unknown> = {
    [subjectKey]: readout(scopes),
    image: `data:image/png;base64,${png.toString('base64')}`
  }

  if (reference) {
    const refPng = await rawAssetFrame(reference, 'Reference')
    const refScopes = await measurePng(refPng)
    if (!refScopes) throw new ToolError(`Could not measure ${reference}.`)
    payload.reference = readout(refScopes)
    payload.referenceImage = `data:image/png;base64,${refPng.toString('base64')}`
    payload.gap = gap(scopes, refScopes)
  }

  return ok({
    ...payload,
    summary: reference
      ? `Measured ${subjectKey === 'clip' ? `clip ${clipId}` : `asset ${mediaRef}`} against reference ${reference}.`
      : `Measured ${subjectKey === 'clip' ? `clip ${clipId}` : `asset ${mediaRef}`}.`
  })
}

function bufferFromDataUrl(dataUrl: string): Buffer {
  const idx = dataUrl.indexOf('base64,')
  if (idx === -1) return Buffer.from(dataUrl)
  return Buffer.from(dataUrl.slice(idx + 'base64,'.length), 'base64')
}

async function rawAssetFrame(mediaRef: string, label: string): Promise<Buffer> {
  const entry = store.asset(mediaRef)
  const kind = entry.type as string
  if (kind !== 'video' && kind !== 'image') {
    throw new ToolError(`${label} ${mediaRef} is a ${kind} asset; inspect_color needs a video or image asset.`)
  }
  const file = store.resolveSource(entry)
  if (!fs.existsSync(file)) throw new ToolError(`Media file not on disk: ${path.basename(file)}`)
  return extractFrame(file, (entry.duration ?? 0) / 2, 640)
}

/** Decodes a PNG to a `size × size` RGB grid and measures it. */
async function measurePng(png: Buffer, size = 256): Promise<Scopes | null> {
  const pixels = await decodeGrid(png, size)
  if (!pixels || pixels.length < size * size * 3) return null
  return measureScopes(pixels, size)
}

function decodeGrid(png: Buffer, size: number): Promise<Buffer | null> {
  const args = [
    '-f', 'image2pipe', '-i', 'pipe:0',
    '-vf', `scale=${size}:${size}`,
    '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
  ]
  return new Promise((resolve) => {
    const child = spawn(resolveFfmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true })
    const chunks: Buffer[] = []
    child.stdout.on('data', (d) => chunks.push(d as Buffer))
    child.stderr.on('data', () => {})
    child.on('error', () => resolve(null))
    child.on('close', (code) => resolve(code === 0 ? Buffer.concat(chunks) : null))
    child.stdin.on('error', () => {})
    child.stdin.end(png)
  })
}

// ---------------------------------------------------------------------------
// ColorScopes — direct port of the Swift measurement
// ---------------------------------------------------------------------------

interface Scopes {
  lumaMean: number
  lumaBlack: number
  lumaWhite: number
  clipLow: number
  clipHigh: number
  lumaHistogram: number[]
  meanRGB: [number, number, number]
  blackRGB: [number, number, number]
  whiteRGB: [number, number, number]
  shadowRGB: [number, number, number]
  midRGB: [number, number, number]
  highRGB: [number, number, number]
  saturationMean: number
  warmCoolBias: number
  greenMagentaBias: number
  hueHistogram: number[]
  colorfulPct: number
}

function measureScopes(px: Buffer, n: number): Scopes | null {
  if (n <= 0) return null
  const count = n * n
  if (px.length < count * 3) return null

  const rs = new Float32Array(count)
  const gs = new Float32Array(count)
  const bs = new Float32Array(count)
  const ys = new Float32Array(count)
  let sumR = 0, sumG = 0, sumB = 0, sumY = 0, sumSat = 0
  let shadowR = 0, shadowG = 0, shadowB = 0, nShadow = 0
  let midR = 0, midG = 0, midB = 0, nMid = 0
  let highR = 0, highG = 0, highB = 0, nHigh = 0
  let clipLow = 0, clipHigh = 0
  const hist = new Float32Array(16)
  const hueHist = new Float32Array(12)
  let hueWeight = 0, nColorful = 0

  for (let i = 0; i < count; i++) {
    const o = i * 3
    const r = px[o] / 255
    const g = px[o + 1] / 255
    const b = px[o + 2] / 255
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    rs[i] = r; gs[i] = g; bs[i] = b; ys[i] = y
    sumR += r; sumG += g; sumB += b; sumY += y

    const mx = Math.max(r, g, b)
    const mn = Math.min(r, g, b)
    const sat = mx > 0 ? (mx - mn) / mx : 0
    sumSat += sat
    if (sat > 0.15) {
      nColorful++
      const d = mx - mn
      let h = 0
      if (d > 1e-6) {
        if (mx === r) h = (g - b) / d
        else if (mx === g) h = 2 + (b - r) / d
        else h = 4 + (r - g) / d
        h /= 6
        if (h < 0) h += 1
      }
      hueHist[Math.min(11, Math.floor(h * 12))] += sat
      hueWeight += sat
    }

    if (y < 1 / 3) { shadowR += r; shadowG += g; shadowB += b; nShadow++ }
    else if (y > 2 / 3) { highR += r; highG += g; highB += b; nHigh++ }
    else { midR += r; midG += g; midB += b; nMid++ }
    if (y < 0.02) clipLow++
    if (y > 0.98) clipHigh++
    hist[Math.min(15, Math.floor(y * 16))]++
  }

  rs.sort(); gs.sort(); bs.sort(); ys.sort()
  const fc = count
  const pct = (a: Float32Array, p: number): number =>
    a[Math.min(a.length - 1, Math.max(0, Math.floor(p * (a.length - 1))))]
  const zone = (sum: [number, number, number], c: number): [number, number, number] =>
    c > 0 ? [sum[0] / c, sum[1] / c, sum[2] / c] : [0, 0, 0]
  const meanR = sumR / fc, meanG = sumG / fc, meanB = sumB / fc

  return {
    lumaMean: sumY / fc,
    lumaBlack: pct(ys, 0.02),
    lumaWhite: pct(ys, 0.98),
    clipLow: clipLow / fc,
    clipHigh: clipHigh / fc,
    lumaHistogram: Array.from(hist, (v) => v / fc),
    meanRGB: [meanR, meanG, meanB],
    blackRGB: [pct(rs, 0.02), pct(gs, 0.02), pct(bs, 0.02)],
    whiteRGB: [pct(rs, 0.98), pct(gs, 0.98), pct(bs, 0.98)],
    shadowRGB: zone([shadowR, shadowG, shadowB], nShadow),
    midRGB: zone([midR, midG, midB], nMid),
    highRGB: zone([highR, highG, highB], nHigh),
    saturationMean: sumSat / fc,
    warmCoolBias: meanR - meanB,
    greenMagentaBias: meanG - (meanR + meanB) / 2,
    hueHistogram: Array.from(hueHist, (v) => (hueWeight > 0 ? v / hueWeight : 0)),
    colorfulPct: nColorful / fc
  }
}

// ---------------------------------------------------------------------------
// readouts
// ---------------------------------------------------------------------------

const r3 = (v: number): number => Math.round(v * 1000) / 1000
const rgb3 = (v: [number, number, number]): number[] => [r3(v[0]), r3(v[1]), r3(v[2])]

function readout(s: Scopes): Record<string, unknown> {
  return {
    luma: {
      black: r3(s.lumaBlack),
      white: r3(s.lumaWhite),
      mean: r3(s.lumaMean),
      clipLowPct: r3(s.clipLow * 100),
      clipHighPct: r3(s.clipHigh * 100),
      histogram16: s.lumaHistogram.map(r3)
    },
    meanRGB: rgb3(s.meanRGB),
    blackRGB: rgb3(s.blackRGB),
    whiteRGB: rgb3(s.whiteRGB),
    zones: { shadows: rgb3(s.shadowRGB), mids: rgb3(s.midRGB), highs: rgb3(s.highRGB) },
    saturation: r3(s.saturationMean),
    balance: { warmCool: r3(s.warmCoolBias), greenMagenta: r3(s.greenMagentaBias) },
    hueHistogram12: s.hueHistogram.map(r3),
    colorfulPct: r3(s.colorfulPct * 100)
  }
}

/** current − reference for the key metrics, plus knob-mapped hints. */
function gap(c: Scopes, r: Scopes): Record<string, unknown> {
  const hints: string[] = []
  const db = c.lumaBlack - r.lumaBlack
  if (Math.abs(db) > 0.03) hints.push(db > 0 ? "blacks higher than ref → lower 'blacks' / deepen shadows" : "blacks lower than ref → raise 'blacks'")
  const dw = c.warmCoolBias - r.warmCoolBias
  if (Math.abs(dw) > 0.03) hints.push(dw > 0 ? "warmer than ref → cooler 'temperature'" : "cooler than ref → warmer 'temperature'")
  const dg = c.greenMagentaBias - r.greenMagentaBias
  if (Math.abs(dg) > 0.02) hints.push(dg > 0 ? "greener than ref → 'tint' toward magenta" : "more magenta than ref → 'tint' toward green")
  const dsat = c.saturationMean - r.saturationMean
  if (Math.abs(dsat) > 0.03) hints.push(dsat > 0 ? "more saturated than ref → lower 'saturation'" : "less saturated than ref → raise 'saturation'")
  return {
    lumaBlack: r3(db),
    lumaWhite: r3(c.lumaWhite - r.lumaWhite),
    lumaMean: r3(c.lumaMean - r.lumaMean),
    warmCool: r3(dw),
    greenMagenta: r3(dg),
    saturation: r3(dsat),
    shadowsRGB: rgb3([c.shadowRGB[0] - r.shadowRGB[0], c.shadowRGB[1] - r.shadowRGB[1], c.shadowRGB[2] - r.shadowRGB[2]]),
    midsRGB: rgb3([c.midRGB[0] - r.midRGB[0], c.midRGB[1] - r.midRGB[1], c.midRGB[2] - r.midRGB[2]]),
    highsRGB: rgb3([c.highRGB[0] - r.highRGB[0], c.highRGB[1] - r.highRGB[1], c.highRGB[2] - r.highRGB[2]]),
    hints
  }
}
