/**
 * Regression tests for the pure timeline operations.
 *
 * `clearRegion` is the overwrite primitive behind `add_clips`, `apply_layout` and
 * `text` placement — an agent's "put this clip at frame 60" must shorten whatever is
 * already there, never lengthen it, and `autoTrackLabel` must not hand two tracks the
 * same display name.
 */
import { describe, expect, it } from 'vitest'
import { clipEnd, makeClip, makeTimeline, makeTrack, Clip, Timeline, Track } from '@shared/model'
import { autoTrackLabel, clearRegion, createTrackAt, timelineEnd } from './ops'

const clip = (id: string, startFrame: number, durationFrames: number, patch: Partial<Clip> = {}): Clip =>
  makeClip({ id, mediaRef: 'm1', startFrame, durationFrames, ...patch })

const track = (id: string, clips: Clip[] = [], name?: string): Track =>
  makeTrack({ id, type: 'video', clips, name })

describe('clearRegion (overwrite)', () => {
  it('removes a clip that sits entirely inside the region', () => {
    const t = track('t1', [clip('a', 10, 20)]) // 10..30
    clearRegion(t, 0, 100)
    expect(t.clips).toHaveLength(0)
  })

  it('leaves clips that do not touch the region untouched', () => {
    const t = track('t1', [clip('a', 0, 10), clip('b', 100, 10)])
    clearRegion(t, 40, 60)
    expect(t.clips.map((c) => c.id)).toEqual(['a', 'b'])
    expect(clipEnd(t.clips[1])).toBe(110)
  })

  it('splits a clip that spans the whole region', () => {
    const t = track('t1', [clip('a', 0, 100, { trimStartFrame: 40 })]) // 0..100, source offset 40
    clearRegion(t, 30, 60)
    expect(t.clips.map((c) => [c.startFrame, clipEnd(c)])).toEqual([
      [0, 30],
      [60, 100]
    ])
    // left half keeps the original in-point, right half starts 30 source frames later
    expect(t.clips[0].trimStartFrame).toBe(40)
    expect(t.clips[1].trimStartFrame).toBe(70)
  })

  it('trims the tail when the clip finishes inside the region', () => {
    // Regression: the cut used the region *end*, which lies past the clip, so the
    // subtraction went negative and the clip grew from 90 to 120 frames.
    const t = track('t1', [clip('a', 0, 90, { trimEndFrame: 90 })]) // 0..90
    clearRegion(t, 60, 120)
    expect(t.clips).toHaveLength(1)
    const [only] = t.clips
    expect(only.startFrame).toBe(0)
    expect(clipEnd(only)).toBe(60)
    expect(only.durationFrames).toBe(60)
    expect(only.trimEndFrame).toBe(120) // 30 more source frames trimmed off the tail
  })

  it('trims the head when the clip starts inside the region', () => {
    const t = track('t1', [clip('a', 50, 100)]) // 50..150
    clearRegion(t, 0, 80)
    expect(t.clips).toHaveLength(1)
    const [only] = t.clips
    expect(only.startFrame).toBe(80)
    expect(clipEnd(only)).toBe(150)
    expect(only.durationFrames).toBe(70)
    expect(only.trimStartFrame).toBe(30)
  })
})

describe('track naming', () => {
  it('numbers a new track after the ones that already exist', () => {
    const tl = makeTimeline({ id: 'tl1', tracks: [track('t1', [], 'V1')] })
    expect(autoTrackLabel(tl, 'video')).toBe('V2')
    expect(autoTrackLabel(tl, 'audio')).toBe('A1')
  })

  it('skips a label that is already taken', () => {
    const tl = makeTimeline({
      id: 'tl1',
      tracks: [track('t1', [], 'V1'), track('t2', [], 'V3')] // V2 was pruned earlier
    })
    expect(autoTrackLabel(tl, 'video')).toBe('V4')
  })

  it('names every created track, so the position-based fallback cannot collide', () => {
    const tl = makeTimeline({ id: 'tl1', tracks: [track('t1', [])] }) // unnamed → shows as V1
    expect(createTrackAt(tl, 0, 'video').name).toBe('V2')
    expect(createTrackAt(tl, 0, 'video').name).toBe('V3')
    const names = tl.tracks.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('appends new audio tracks below the existing ones', () => {
    const tl = makeTimeline({
      id: 'tl1',
      tracks: [track('t1', [], 'V1'), makeTrack({ id: 'a1', type: 'audio', name: 'A1' })]
    })
    const index = tl.tracks.reduce((m, t, i) => (t.type === 'audio' ? i : m), -1) + 1
    const created = createTrackAt(tl, index, 'audio')
    expect(created.name).toBe('A2')
    expect(tl.tracks.indexOf(created)).toBe(2)
  })
})

describe('timelineEnd', () => {
  it('is the last clip across every track', () => {
    const tl: Timeline = makeTimeline({
      id: 'tl1',
      tracks: [
        track('t1', [clip('a', 0, 60)]),
        makeTrack({ id: 'a1', type: 'audio', clips: [clip('b', 45, 90)] })
      ]
    })
    expect(timelineEnd(tl)).toBe(135)
  })
})
