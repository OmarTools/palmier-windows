/**
 * Silence module tests — energy VAD mask, the exact SilenceRemovalPlanner
 * ports (removable cells, padding, edge expansion) and the source→timeline
 * range mapping.
 */
import { describe, expect, it } from 'vitest'
import {
  CELL_SECONDS, combineMicQuiet, quietMaskFromPcm, removableMask, shiftMaskForMember,
  timelineRange, visibleRemovableRanges
} from './silence'

const RATE = 16000
const CELL = 512 // CELL_SECONDS * RATE

/** `cellCount` reference values for the default settings (0.5 s pause, 0.15 s padding). */
const MIN_CELLS = Math.ceil(0.5 / CELL_SECONDS) // 16
const PAD_CELLS = Math.ceil(0.15 / CELL_SECONDS) // 5

const SETTINGS = { minimumPauseSeconds: 0.5, speechPaddingSeconds: 0.15 }

function pcm(cells: Array<'loud' | 'silent'>): Int16Array {
  const out = new Int16Array(cells.length * CELL)
  cells.forEach((kind, i) => {
    if (kind === 'loud') out.fill(8000, i * CELL, (i + 1) * CELL)
  })
  return out
}

describe('quietMaskFromPcm', () => {
  it('marks low-energy cells quiet relative to the recording speech level', () => {
    const mask = quietMaskFromPcm(pcm(['loud', 'loud', 'loud', 'loud', 'loud', 'loud', 'silent', 'silent', 'silent', 'silent']), RATE)
    expect(mask).toEqual([false, false, false, false, false, false, true, true, true, true])
  })

  it('treats pure silence as all-quiet (no speech at all)', () => {
    const mask = quietMaskFromPcm(new Int16Array(4 * CELL), RATE)
    expect(mask).toEqual([true, true, true, true])
  })

  it('does not flag uniform low-level noise as quiet', () => {
    const samples = new Int16Array(4 * CELL)
    samples.fill(100)
    expect(quietMaskFromPcm(samples, RATE)).toEqual([false, false, false, false])
  })
})

describe('removableMask', () => {
  it('cuts a mid-file quiet run only past the minimum pause, keeping speech padding', () => {
    const quiet = new Array<boolean>(40).fill(false)
    for (let i = 10; i < 26; i++) quiet[i] = true // exactly MIN_CELLS
    const removable = removableMask(quiet, SETTINGS)
    // [10+5, 26-5) → cells 15..20
    expect(removable.map((v, i) => (v ? i : -1)).filter((i) => i >= 0)).toEqual([15, 16, 17, 18, 19, 20])
  })

  it('ignores quiet runs shorter than the minimum pause', () => {
    const quiet = new Array<boolean>(40).fill(false)
    for (let i = 10; i < 10 + MIN_CELLS - 1; i++) quiet[i] = true
    expect(removableMask(quiet, SETTINGS).some(Boolean)).toBe(false)
  })

  it('keeps no padding against the file start', () => {
    const quiet = new Array<boolean>(40).fill(false)
    for (let i = 0; i < 20; i++) quiet[i] = true
    const removable = removableMask(quiet, SETTINGS)
    // start = 0 (no left padding), end = 20-5 → cells 0..14
    expect(removable.filter(Boolean).length).toBe(15)
    expect(removable[0]).toBe(true)
    expect(removable[14]).toBe(true)
    expect(removable[15]).toBe(false)
  })

  it('marks an all-quiet file end-to-end (no padding at the trailing edge)', () => {
    const removable = removableMask(new Array<boolean>(40).fill(true), SETTINGS)
    expect(removable.every(Boolean)).toBe(true)
  })
})

describe('visibleRemovableRanges', () => {
  it('converts removable cells to source frames inside the visible span', () => {
    const removable = new Array<boolean>(100).fill(false)
    for (let i = 10; i < 20; i++) removable[i] = true
    // fps 30 → cellFrames = 0.96; visible 0..96 source frames = cells 0..100
    const ranges = visibleRemovableRanges(removable, 0, 96, 30, SETTINGS)
    expect(ranges).toHaveLength(1)
    expect(ranges[0].start).toBeCloseTo(9.6, 10)
    expect(ranges[0].end).toBeCloseTo(19.2, 10)
  })

  it('expands a run that touches the clip edge out to the edge', () => {
    const removable = new Array<boolean>(100).fill(false)
    for (let i = 2; i < 7; i++) removable[i] = true
    const ranges = visibleRemovableRanges(removable, 0, 96, 30, SETTINGS)
    expect(ranges).toHaveLength(1)
    expect(ranges[0].start).toBe(0) // edge expansion
    expect(ranges[0].end).toBeCloseTo(6.72, 10)
  })

  it('clips runs to the visible source span', () => {
    const removable = new Array<boolean>(100).fill(true)
    // visible source frames 19.2..38.4 = cells 20..40
    const ranges = visibleRemovableRanges(removable, 19.2, 38.4, 30, SETTINGS)
    expect(ranges).toHaveLength(1)
    expect(ranges[0].start).toBeCloseTo(19.2, 10)
    expect(ranges[0].end).toBeCloseTo(38.4, 10)
  })

  it('returns nothing for an empty mask or empty visible span', () => {
    expect(visibleRemovableRanges([], 0, 96, 30, SETTINGS)).toEqual([])
    expect(visibleRemovableRanges(new Array<boolean>(10).fill(true), 0, 0, 30, SETTINGS)).toEqual([])
  })
})

describe('timelineRange', () => {
  const clip = { startFrame: 100, trimStartFrame: 50, durationFrames: 60, speed: 1 }

  it('maps source frames through trim offset at speed 1', () => {
    expect(timelineRange(clip, 60, 70)).toEqual({ start: 110, end: 120 })
  })

  it('compresses source time at speed 2', () => {
    const fast = { ...clip, speed: 2 } // consumed = 120 source frames
    expect(timelineRange(fast, 60, 70)).toEqual({ start: 105, end: 110 })
  })

  it('clamps to the visible source span and drops out-of-range or degenerate ranges', () => {
    expect(timelineRange(clip, 40, 60)).toEqual({ start: 100, end: 110 })
    expect(timelineRange(clip, 0, 10)).toBeNull()
    expect(timelineRange({ ...clip, speed: 0 }, 60, 70)).toBeNull()
  })
})

describe('multicam mic masks', () => {
  it('is quiet only where every in-range mic agrees', () => {
    const a = { values: new Array<boolean>(10).fill(true), offsetCells: 0 }
    const b = { values: [...new Array<boolean>(5).fill(true), false, ...new Array<boolean>(4).fill(true)], offsetCells: 0 }
    const group = combineMicQuiet([a, b])
    expect(group.length).toBe(10)
    expect(group[5]).toBe(false) // mic b hears speech at 5
    expect(group.filter(Boolean).length).toBe(9)
  })

  it('shifts mic masks by their sync offset and ignores out-of-range cells', () => {
    const b = { values: [...new Array<boolean>(5).fill(true), false, ...new Array<boolean>(4).fill(true)], offsetCells: 2 }
    const group = combineMicQuiet([{ values: new Array<boolean>(10).fill(true), offsetCells: 0 }, b])
    expect(group.length).toBe(12)
    expect(group[7]).toBe(false) // speech at 5, shifted by 2
    expect(group[5]).toBe(true)
  })

  it('shifts the combined group into a member frame', () => {
    const group = [true, true, true, true]
    expect(shiftMaskForMember(group, 2)).toEqual([true, true])
    expect(shiftMaskForMember(group, -2)).toEqual([false, false, true, true, true, true])
    expect(shiftMaskForMember(group, 0)).toEqual(group)
  })
})

describe('CELL_SECONDS', () => {
  it('matches VoiceActivity.chunkDuration (512 samples at 16 kHz)', () => {
    expect(CELL_SECONDS).toBeCloseTo(0.032, 10)
  })
})
