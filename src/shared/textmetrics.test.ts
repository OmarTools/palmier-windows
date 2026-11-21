import { describe, expect, it } from 'vitest'
import { defaultTextStyle, type TextStyle } from './model'
import { FONT_WIDTHS } from './fontwidths'
import { measureText, naturalTextSize, type MeasureLineFactory } from './textmetrics'

/**
 * Off-table line measurer: every character costs exactly 100px, whatever the font
 * says — deterministic widths that prove the wrap follows the factory, not the AFM
 * table. (`rasterizeText` passes the real canvas font the same way.)
 */
const rigid = (): MeasureLineFactory => ({ kern }) => {
  expect(kern).toBe(0) // default tracking is 0, so the factory sees the resolved kern
  return (s) => s.length * 100
}

function style(): TextStyle {
  return defaultTextStyle() // decorations off, fontScale 1 — measurement only
}

describe('measureText real-metric factory', () => {
  it('wraps with the injected line measurer when given one', () => {
    // AFM: Helvetica advances total 8072 units × 96/1000 = 775px — fits in 900, one line.
    const afm = measureText('one two three four', style(), 900, 1080)
    expect(afm.lines.map((l) => l.text)).toEqual(['one two three four'])

    // Rigid: 'one two three' would be 1200px — the factory wraps where it says.
    const real = measureText('one two three four', style(), 900, 1080, rigid())
    expect(real.lines.map((l) => l.text)).toEqual(['one two', 'three', 'four'])
    expect(real.textWidth).toBe(700) // widest rigid line: 'one two'
    expect(real.lines[0].words).toEqual([
      { text: 'one', x: 0, width: 300 },
      { text: 'two', x: 400, width: 300 }
    ])
    expect(real.lines[1].words).toEqual([{ text: 'three', x: 0, width: 500 }])
    expect(real.lines[2].words).toEqual([{ text: 'four', x: 0, width: 400 }])
  })

  it('falls back to the AFM table when the factory returns null', () => {
    const afm = measureText('one two three four', style(), 900, 1080)
    const viaNull = measureText('one two three four', style(), 900, 1080, () => null)
    expect(viaNull.lines).toEqual(afm.lines)
    expect(viaNull.textWidth).toBe(afm.textWidth)
    expect(viaNull.lines[0].words).toEqual(afm.lines[0].words)
  })

  it('keeps the AFM estimate when no factory is passed (main-process callers)', () => {
    const m = measureText('one two three four', style(), 900, 1080)
    expect(m.renderSize).toBe(96) // 96pt at a 1080-tall reference canvas
    expect(m.textWidth).toBeGreaterThan(700)
    expect(m.textWidth).toBeLessThan(900)
  })

  it('naturalTextSize forwards the factory into its measurement', () => {
    const nat = naturalTextSize('one two three four', style(), 900, 1080, rigid())
    // textWidth 700 + the flat 4px slack; no shadow/border/background to pad.
    expect(nat.width).toBe(704)
    expect(nat.height).toBeGreaterThan(0)

    const afmNat = naturalTextSize('one two three four', style(), 900, 1080)
    expect(afmNat.width).toBe(778) // AFM keeps it one line: 774.x px + slack
    expect(afmNat.width).not.toBe(nat.width)
  })
})

/**
 * The generated `fontwidths` tables — what makes the main-process callers (the
 * exporter's drawtext wrap, MCP text placement) break lines at the same words as the
 * preview for non-Helvetica faces. Values are committed, so these assert against the
 * table itself rather than machine-local font metrics.
 */
describe('generated family width tables', () => {
  const idx = (ch: string): number => ch.charCodeAt(0) - 32 // ASCII 32…126 only

  it('covers the font-menu families with 191 slots, regular and bold', () => {
    const names = Object.keys(FONT_WIDTHS)
    expect(names.length).toBeGreaterThanOrEqual(40)
    expect(names).toContain('Arial Black')
    expect(names).toContain('Segoe UI')
    for (const f of names) {
      expect(FONT_WIDTHS[f].r).toHaveLength(191)
      expect(FONT_WIDTHS[f].b).toHaveLength(191)
    }
  })

  it('measures a wide face wide — the export no longer reads Arial Black as Helvetica', () => {
    const helv = measureText('Captions will look like this', style(), 4000, 1080)
    const black = measureText('Captions will look like this', { ...style(), fontName: 'Arial Black' }, 4000, 1080)
    // AFM put this caption at 967px while the ink runs 1235px (~27% under): the
    // table must land the estimate next to the real width instead. At the field
    // repro's portrait canvas (1080x1920 -> renderSize 48 * 1.778 = 85.3):
    expect(black.textWidth).toBeGreaterThan(helv.textWidth * 1.15)
    const caption = measureText('Captions will look like this', { ...style(), fontName: 'Arial Black', fontSize: 48 }, 4000, 1920)
    expect(caption.textWidth).toBeGreaterThan(1150)
    expect(caption.textWidth).toBeLessThan(1350)
  })

  it('bold in a table face uses the table column, not the flat 5% factor', () => {
    const tableBold = FONT_WIDTHS['Arial'].b[idx('M')]
    const m = measureText('M', { ...style(), fontName: 'Arial', isBold: true }, 4000, 1080)
    expect(m.textWidth).toBeCloseTo((tableBold / 1000) * 96, 1)
  })

  it('Helvetica (no table) keeps the AFM estimate exactly', () => {
    const m = measureText('M', style(), 4000, 1080)
    expect(m.textWidth).toBeCloseTo(0.833 * 96, 2) // Helvetica 'M' = 833 units
    const b = measureText('M', { ...style(), isBold: true }, 4000, 1080)
    expect(b.textWidth).toBeCloseTo(0.833 * 1.05 * 96, 2) // bold = AFM × BOLD_FACTOR
  })
})
