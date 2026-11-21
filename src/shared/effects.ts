/**
 * Effect registry — port of `Sources/PalmierPro/Compositing/EffectRegistry.swift`.
 * Ranges and defaults are authoritative: values are clamped on resolve.
 */

export interface EffectParamSpec {
  min: number
  max: number
  def: number
  label: string
  unit?: string
}

export interface EffectDescriptor {
  id: string
  display: string
  category: 'Color' | 'Detail' | 'Key' | 'Blur & Sharpen' | 'Stylize' | 'Audio'
  params: Record<string, EffectParamSpec>
  /** only `color.exposure` linearizes around the operation */
  linearizes?: boolean
}

const P = (min: number, max: number, def: number, label: string, unit?: string): EffectParamSpec =>
  ({ min, max, def, label, unit })

export const EFFECT_DESCRIPTORS: EffectDescriptor[] = [
  { id: 'color.exposure', display: 'Exposure', category: 'Color', linearizes: true,
    params: { ev: P(-3, 3, 0, 'Exposure', 'EV') } },
  { id: 'color.contrast', display: 'Contrast', category: 'Color',
    params: { amount: P(0.5, 1.5, 1, 'Contrast') } },
  { id: 'color.highlightsShadows', display: 'Highlights & Shadows', category: 'Color',
    params: { highlights: P(-1, 1, 0, 'Highlights'), shadows: P(-1, 1, 0, 'Shadows') } },
  { id: 'color.blacksWhites', display: 'Levels', category: 'Color',
    params: { blacks: P(-1, 1, 0, 'Blacks'), whites: P(-1, 1, 0, 'Whites') } },
  { id: 'color.temperature', display: 'Temperature & Tint', category: 'Color',
    params: { temperature: P(2000, 11000, 6500, 'Temperature', 'K'), tint: P(-100, 100, 0, 'Tint') } },
  { id: 'color.vibrance', display: 'Vibrance', category: 'Color',
    params: { amount: P(-1, 1, 0, 'Vibrance') } },
  { id: 'color.saturation', display: 'Saturation', category: 'Color',
    params: { amount: P(0, 2, 1, 'Saturation') } },
  { id: 'color.wheels', display: 'Color Wheels', category: 'Color',
    params: {
      lift_x: P(-1, 1, 0, 'Lift X'), lift_y: P(-1, 1, 0, 'Lift Y'), lift_m: P(-0.5, 0.5, 0, 'Lift Master'),
      gamma_x: P(-1, 1, 0, 'Gamma X'), gamma_y: P(-1, 1, 0, 'Gamma Y'), gamma_m: P(0.5, 2, 1, 'Gamma Master'),
      gain_x: P(-1, 1, 0, 'Gain X'), gain_y: P(-1, 1, 0, 'Gain Y'), gain_m: P(0.5, 1.5, 1, 'Gain Master')
    } },
  { id: 'color.curves', display: 'Curves', category: 'Color', params: {} },
  { id: 'color.hueCurves', display: 'Hue Curves', category: 'Color', params: {} },
  { id: 'color.lut', display: 'LUT', category: 'Color',
    params: { intensity: P(0, 1, 1, 'Intensity') } },
  { id: 'detail.clarity', display: 'Clarity & Haze', category: 'Detail',
    params: { clarity: P(-1, 1, 0, 'Clarity'), dehaze: P(-1, 1, 0, 'Dehaze') } },
  { id: 'key.chroma', display: 'Chroma Key', category: 'Key',
    params: { keyHue: P(0, 1, 0.333, 'Key Hue'), tolerance: P(0, 1, 0, 'Tolerance'),
              softness: P(0, 1, 0.1, 'Softness'), spill: P(0, 1, 0.5, 'Spill') } },
  { id: 'blur.gaussian', display: 'Gaussian Blur', category: 'Blur & Sharpen',
    params: { radius: P(0, 100, 8, 'Radius', 'px') } },
  { id: 'blur.sharpen', display: 'Sharpen', category: 'Blur & Sharpen',
    params: { amount: P(0, 2, 0.4, 'Amount') } },
  { id: 'blur.noiseReduction', display: 'Noise Reduction', category: 'Blur & Sharpen',
    params: { amount: P(0, 1, 0, 'Amount') } },
  { id: 'blur.motion', display: 'Motion Blur', category: 'Blur & Sharpen',
    params: { radius: P(0, 100, 0, 'Radius', 'px'), angle: P(-180, 180, 0, 'Angle', '°') } },
  { id: 'stylize.invert', display: 'Invert', category: 'Stylize', params: {} },
  { id: 'stylize.grain', display: 'Film Grain', category: 'Stylize',
    params: { amount: P(0, 1, 0, 'Amount'), size: P(0.5, 4, 1.5, 'Size') } },
  { id: 'stylize.vignette', display: 'Vignette', category: 'Stylize',
    params: { amount: P(-1, 1, 0, 'Amount'), midpoint: P(0, 1, 0.5, 'Midpoint'),
              roundness: P(-1, 1, 0, 'Roundness'), feather: P(0, 1, 0.5, 'Feather') } },
  { id: 'stylize.glow', display: 'Glow', category: 'Stylize',
    params: { intensity: P(0, 1, 0, 'Intensity'), radius: P(0, 100, 20, 'Radius', 'px'),
              threshold: P(0, 1, 0.6, 'Threshold'), warmth: P(0, 1, 0, 'Warmth') } },
  { id: 'audio.denoise', display: 'Voice Denoise', category: 'Audio',
    params: { amount: P(0, 1, 0.6, 'Strength') } }
]

export const EFFECT_BY_ID: Record<string, EffectDescriptor> = Object.fromEntries(
  EFFECT_DESCRIPTORS.map((d) => [d.id, d])
)

export const EFFECT_CANONICAL_ORDER = EFFECT_DESCRIPTORS.map((d) => d.id)

export const COLOR_EFFECT_IDS = EFFECT_DESCRIPTORS.filter((d) => d.id.startsWith('color.')).map((d) => d.id)

export function clampParam(type: string, key: string, value: number): number {
  const spec = EFFECT_BY_ID[type]?.params[key]
  if (!spec) return value
  if (!Number.isFinite(value)) return spec.def
  return Math.min(spec.max, Math.max(spec.min, value))
}

/** Resolve a param's live value: keyframe track wins, else explicit value, else default. */
export function resolveParamValue(
  params: Record<string, { value?: number; track?: { keyframes: { frame: number; value: number; interpolationOut: string }[] } }> | undefined,
  key: string,
  type: string,
  clipRelativeFrame: number
): number {
  const spec = EFFECT_BY_ID[type]?.params[key]
  const def = spec ? spec.def : 0
  const p = params?.[key]
  if (!p) return def
  if (p.track && p.track.keyframes.length) {
    const v = sampleTrack(p.track, clipRelativeFrame)
    if (v !== undefined) return clampParam(type, key, v)
  }
  if (typeof p.value === 'number') return clampParam(type, key, p.value)
  return def
}

export function sampleTrack(
  track: { keyframes: { frame: number; value: number; interpolationOut: string }[] },
  frame: number
): number | undefined {
  const kfs = track.keyframes
  if (!kfs.length) return undefined
  if (kfs.length === 1) return kfs[0].value
  if (frame <= kfs[0].frame) return kfs[0].value
  const last = kfs[kfs.length - 1]
  if (frame >= last.frame) return last.value
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i], b = kfs[i + 1]
    if (frame >= a.frame && frame <= b.frame) {
      if (a.interpolationOut === 'hold') return a.value
      const span = b.frame - a.frame
      const t = span <= 0 ? 0 : (frame - a.frame) / span
      const eased = a.interpolationOut === 'smooth' ? t * t * (3 - 2 * t) : t
      return a.value + (b.value - a.value) * eased
    }
  }
  return last.value
}
