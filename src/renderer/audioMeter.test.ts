import { describe, expect, it } from 'vitest'
import {
  CEILING_DB,
  FLOOR_DB,
  activeSegmentCount,
  bandFor,
  decibels,
  decibelsAt,
  display,
  envelopeAmp,
  ingest,
  lineY,
  meterLayout,
  newChannel,
  resetClipping,
  segmentY
} from './audioMeter'

describe('AudioMeterChannelState (AudioMeter.swift)', () => {
  it('reads amplitude in dB over the −60…0 window', () => {
    expect(decibels(0)).toBe(FLOOR_DB)
    expect(decibels(1)).toBe(0)
    expect(decibels(0.5)).toBeCloseTo(-6.0206, 3)
    expect(decibels(0.001)).toBe(-60) // below the floor
    expect(FLOOR_DB).toBe(-60)
    expect(CEILING_DB).toBe(0)
  })

  it('attacks instantly and decays the level at 24 dB/s', () => {
    const ch = newChannel()
    ingest(ch, 1, 0)
    expect(display(ch, 0).levelDb).toBeCloseTo(0, 5)
    expect(display(ch, 0.5).levelDb).toBeCloseTo(-12, 5)
    expect(display(ch, 2.5).levelDb).toBe(FLOOR_DB)
    expect(display(ch, 10).levelDb).toBe(FLOOR_DB)
  })

  it('holds the peak for 1.5 s, then decays it at 18 dB/s', () => {
    const ch = newChannel()
    ingest(ch, 0.5, 0) // −6.02 dB
    expect(display(ch, 1.4).peakDb).toBeCloseTo(-6.0206, 3)
    expect(display(ch, 1.5).peakDb).toBeCloseTo(-6.0206, 3) // hold ends at 1.5 s
    expect(display(ch, 2.5).peakDb).toBeCloseTo(-6.0206 - 18, 3)
    expect(display(ch, 3.5).peakDb).toBeCloseTo(-6.0206 - 36, 3)
    expect(display(ch, 10).peakDb).toBe(FLOOR_DB)
  })

  it('latches clipping at full scale and only the tap clears it', () => {
    const ch = newChannel()
    ingest(ch, 1, 0)
    expect(display(ch, 5).clipped).toBe(true)
    ingest(ch, 0.1, 6)
    expect(display(ch, 6).clipped).toBe(true)
    const right = newChannel()
    const channels = { left: ch, right }
    resetClipping(channels)
    expect(ch.clipped).toBe(false)
    expect(right.clipped).toBe(false)
  })

  it('never lets a non-clipping ingest drop the current level', () => {
    const ch = newChannel()
    ingest(ch, 0.5, 0) // −6.02 dB
    ingest(ch, 0.05, 0.1) // −26 dB — below the level decayed to (−6.02 − 2.4)
    expect(display(ch, 0.1).levelDb).toBeCloseTo(-8.4206, 3)
  })
})

describe('envelopeAmp (waveform envelope → meter amplitude)', () => {
  it('inverts the −50 dB normalized envelope', () => {
    expect(envelopeAmp(0)).toBe(1) // 0 = loud = full scale
    expect(envelopeAmp(1)).toBe(0) // 1 = the silence clamp → true silence
    expect(envelopeAmp(0.12)).toBeCloseTo(Math.pow(10, -6 / 20), 6) // −6 dB
    expect(envelopeAmp(0.999)).toBeCloseTo(Math.pow(10, -49.95 / 20), 6)
    expect(envelopeAmp(1.5)).toBe(0)
    expect(envelopeAmp(Number.NaN)).toBe(0)
  })
})

describe('AudioMeterSegmentLayout (AudioMeterView.swift)', () => {
  it('lays whole tiles with 1 px gaps down the height', () => {
    const l = meterLayout(100)
    expect(l.count).toBe(50) // (100 + 1) / 2 floored
    expect(l.segmentHeight).toBeCloseTo(1.02, 5)
    expect(segmentY(l, 0)).toBeCloseTo(98.98, 5) // index 0 sits at the bottom
    expect(segmentY(l, 49)).toBeCloseTo(0, 5) // last tile tops out at 0
    expect(meterLayout(0).count).toBe(0)
    expect(meterLayout(Number.NaN).count).toBe(0)
  })

  it('maps levels to lit tiles, clamping an over-ceiling mix at the top', () => {
    const l = meterLayout(100)
    expect(activeSegmentCount(l, FLOOR_DB)).toBe(0)
    expect(activeSegmentCount(l, -30)).toBe(25)
    expect(activeSegmentCount(l, 0)).toBe(50)
    expect(activeSegmentCount(l, 6)).toBe(50)
    expect(activeSegmentCount(meterLayout(0), 0)).toBe(0)
  })

  it('assigns tile bands and the peak line the original way', () => {
    const l = meterLayout(100)
    expect(decibelsAt(l, 0)).toBeCloseTo(-59.4, 5) // bottom tile → green
    expect(decibelsAt(l, 49)).toBeCloseTo(-0.6, 5) // top tile → red
    expect(bandFor(-6)).toBe('red')
    expect(bandFor(-6.1)).toBe('yellow')
    expect(bandFor(-20)).toBe('yellow')
    expect(bandFor(-20.1)).toBe('green')
    expect(lineY(l, FLOOR_DB)).toBe(99)
    expect(lineY(l, 0)).toBe(0)
    expect(lineY(l, -30)).toBeCloseTo(49.5, 5)
  })
})
