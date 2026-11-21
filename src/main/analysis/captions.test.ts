/**
 * Caption generation tests — hand-computed ports of CaptionBuilder's
 * chunking/timing, CaptionTranscriptMapper's visibility filtering,
 * CaptionSpecBuilder's trim/speed mapping + gap timing, and the
 * dominant-speech-track / profanity helpers.
 */
import { describe, expect, it } from 'vitest'
import { Clip, defaultTextStyle, makeClip } from '@shared/model'
import {
  CaptionGapSettings, Phrase, adjustedCaptionTiming, censorProfanityText, censorTranscript,
  captionLineFits, captionPhrases, captionTransformFor, dominantSpeechTrack, maximumGapFrames,
  phrasesForSegment, phrasesFromTimedWords, spokenWordCount, specsForPhrases
} from './captions'
import type { FileTranscript, SourceWord } from './transcript'

const W = (text: string, start: number, end: number): SourceWord => ({ text, start, end })
const clip = (partial: Partial<Clip> & Pick<Clip, 'id' | 'mediaRef' | 'startFrame' | 'durationFrames'>): Clip =>
  makeClip(partial)
const transcript = (words: SourceWord[], text = ''): FileTranscript => ({ text, words, language: 'en' })
const always = () => true
const never = () => false
const style = defaultTextStyle()

// ---------------------------------------------------------------------------
// CaptionBuilder chunking
// ---------------------------------------------------------------------------

describe('phrasesForSegment', () => {
  const segment = { text: 'Hello there. How are you?', start: 0, end: 4 }

  it('keeps the segment whole when every limit accepts it', () => {
    // No word timings → the whole segment is distributed as one piece.
    expect(phrasesForSegment(segment, [], always)).toEqual([
      { text: 'Hello there. How are you?', start: 0, end: 4, words: [] }
    ])
  })

  it('splits at sentence punctuation when the phrase does not fit', () => {
    const pieces = phrasesForSegment(segment, [], (t) => t.length <= 12)
    expect(pieces.map((p) => p.text)).toEqual(['Hello there.', 'How are you?'])
  })

  it('falls back to a midpoint word break for clause-less text', () => {
    const pieces = phrasesForSegment({ text: 'aa bb cc dd', start: 0, end: 4 }, [], never)
    expect(pieces.map((p) => p.text)).toEqual(['aa', 'bb', 'cc', 'dd'])
  })

  it('keeps a single over-long word intact', () => {
    const pieces = phrasesForSegment({ text: 'Supercalifragilistic', start: 0, end: 1 }, [], never)
    expect(pieces.map((p) => p.text)).toEqual(['Supercalifragilistic'])
  })

  it('honours maxWords by breaking at the midpoint', () => {
    const words = [W('one', 0, 1), W('two', 1, 2), W('three', 2, 3), W('four', 3, 4)]
    const pieces = phrasesForSegment({ text: 'one two three four', start: 0, end: 4 }, words, always, 2)
    expect(pieces.map((p) => p.text)).toEqual(['one two', 'three four'])
    // Timing comes from shared alphanumeric counts.
    expect(pieces[0]).toMatchObject({ start: 0, end: 2 })
    expect(pieces[1]).toMatchObject({ start: 2, end: 4 })
    expect(pieces[0].words.map((w) => w.text)).toEqual(['one', 'two'])
  })

  it('honours maxCharacters', () => {
    const pieces = phrasesForSegment({ text: 'hello worldly', start: 0, end: 2 }, [], always, undefined, 5)
    expect(pieces.map((p) => p.text)).toEqual(['hello', 'worldly'])
  })

  it('distributes the segment evenly when words carry no timing info', () => {
    const pieces = phrasesForSegment(
      { text: 'aa bb', start: 10, end: 14 },
      [W('%%', 10, 11)], // zero alphanumeric count → no timed runs
      never
    )
    expect(pieces).toEqual([
      { text: 'aa', start: 10, end: 12, words: [] },
      { text: 'bb', start: 12, end: 14, words: [] }
    ])
  })

  it('distributes when word runs run out before the pieces do', () => {
    const pieces = phrasesForSegment(
      { text: 'aa bb', start: 10, end: 14 },
      [W('aa', 10, 11)],
      never
    )
    expect(pieces).toEqual([
      { text: 'aa', start: 10, end: 12, words: [] },
      { text: 'bb', start: 12, end: 14, words: [] }
    ])
  })
})

describe('phrasesFromTimedWords', () => {
  it('joins the run and spans first start to last end', () => {
    const phrases = phrasesFromTimedWords(
      [W('well,', 1, 1.4), W('exactly', 1.4, 1.9)],
      always
    )
    expect(phrases).toHaveLength(1)
    expect(phrases[0]).toMatchObject({ text: 'well, exactly', start: 1, end: 1.9 })
    expect(phrases[0].words).toHaveLength(2)
  })

  it('returns nothing for an inverted or empty run', () => {
    expect(phrasesFromTimedWords([], always)).toEqual([])
    expect(phrasesFromTimedWords([W('a', 2, 1)], always)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// mapper — visibility filtering
// ---------------------------------------------------------------------------

describe('captionPhrases', () => {
  // visible source span = [30, 90) frames = [1.0, 3.0) seconds
  const c = clip({ id: 'c1', mediaRef: 'm1', startFrame: 0, durationFrames: 60, trimStartFrame: 30 })
  const t = transcript([
    W('before', 0.5, 0.7),
    W('in', 1.5, 1.7),
    W('range', 2.5, 2.7),
    W('after', 3.5, 3.7)
  ])

  it('keeps only words whose midpoint sits inside the visible span', () => {
    const phrases = captionPhrases(c, t, 30, undefined, undefined, always)
    expect(phrases).toHaveLength(1)
    expect(phrases[0]).toMatchObject({ text: 'in range', start: 1.5, end: 2.7 })
  })

  it('returns nothing for degenerate fps or an empty transcript', () => {
    expect(captionPhrases(c, t, 0, undefined, undefined, always)).toEqual([])
    expect(captionPhrases(c, transcript([]), 30, undefined, undefined, always)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// specs — trim/speed mapping
// ---------------------------------------------------------------------------

describe('specsForPhrases', () => {
  const phrase: Phrase = { text: 'hi', start: 1.0, end: 2.0, words: [{ text: 'hi', start: 1.2, end: 1.5 }] }

  it('maps source seconds through trim at speed 1 with clip-relative words', () => {
    const c = clip({ id: 'c1', mediaRef: 'm1', startFrame: 100, durationFrames: 60, trimStartFrame: 30 })
    const specs = specsForPhrases([phrase], c, 0, 30, style, 'g1', undefined, () => undefined)
    expect(specs).toHaveLength(1)
    expect(specs[0]).toMatchObject({
      trackIndex: 0, startFrame: 100, durationFrames: 30, content: 'hi',
      captionGroupId: 'g1'
    })
    expect(specs[0].words).toEqual([{ text: 'hi', startFrame: 6, endFrame: 15 }])
  })

  it('compresses timeline duration at speed 2', () => {
    const c = clip({ id: 'c1', mediaRef: 'm1', startFrame: 100, durationFrames: 60, trimStartFrame: 30, speed: 2 })
    const specs = specsForPhrases([phrase], c, 0, 30, style, undefined, undefined, () => undefined)
    expect(specs[0]).toMatchObject({ startFrame: 100, durationFrames: 15 })
  })

  it('drops phrases entirely outside the clip span', () => {
    const c = clip({ id: 'c1', mediaRef: 'm1', startFrame: 100, durationFrames: 60, trimStartFrame: 30 })
    const far: Phrase = { text: 'later', start: 5.0, end: 5.5, words: [] }
    expect(specsForPhrases([far], c, 0, 30, style, undefined, undefined, () => undefined)).toEqual([])
  })

  it('attaches the transform supplied per phrase', () => {
    const c = clip({ id: 'c1', mediaRef: 'm1', startFrame: 0, durationFrames: 60 })
    const transform = captionTransformFor('hi', style, { x: 0.5, y: 0.9 }, 1920, 1080)
    const specs = specsForPhrases([phrase], c, 0, 30, style, undefined, undefined, () => transform)
    expect(specs[0].transform).toBe(transform)
  })
})

// ---------------------------------------------------------------------------
// adjustedCaptionTiming
// ---------------------------------------------------------------------------

describe('adjustedCaptionTiming', () => {
  const fps = 30
  const halfSecond: CaptionGapSettings = { maximumGapSeconds: 0.5 } // 15 frames
  const noGap: CaptionGapSettings = { maximumGapSeconds: 0 }

  it('shortens a previous caption that shares its start with the next', () => {
    const out = adjustedCaptionTiming(
      [{ startFrame: 100, durationFrames: 10 }, { startFrame: 100, durationFrames: 20, words: [
        { text: 'a', startFrame: 0, endFrame: 10 }, { text: 'b', startFrame: 10, endFrame: 20 }
      ] }],
      noGap, fps, 1000
    )
    expect(out[0]).toMatchObject({ startFrame: 100, durationFrames: 1 })
    expect(out[1]).toMatchObject({ startFrame: 101, durationFrames: 19 })
    // word timings shift with the moved start and clamp inside the new duration
    expect(out[1].words).toEqual([
      { text: 'a', startFrame: 0, endFrame: 9 },
      { text: 'b', startFrame: 9, endFrame: 19 }
    ])
  })

  it('lets the shorter caption own a one-frame rounding collision', () => {
    const out = adjustedCaptionTiming(
      [{ startFrame: 100, durationFrames: 10 }, { startFrame: 109, durationFrames: 20 }],
      noGap, fps, 1000
    )
    expect(out[0]).toMatchObject({ startFrame: 100, durationFrames: 10 }) // untouched
    expect(out[1]).toMatchObject({ startFrame: 110, durationFrames: 19 })
  })

  it('trims the previous caption at a wider overlap', () => {
    const out = adjustedCaptionTiming(
      [{ startFrame: 100, durationFrames: 20 }, { startFrame: 110, durationFrames: 10 }],
      noGap, fps, 1000
    )
    expect(out[0]).toMatchObject({ startFrame: 100, durationFrames: 10 })
    expect(out[1]).toMatchObject({ startFrame: 110, durationFrames: 10 })
  })

  it('extends the previous caption across an eligible gap', () => {
    // timelineEndFrame 125 = exactly the trailing caption's own end → no hold,
    // so only the gap extension shows.
    const out = adjustedCaptionTiming(
      [{ startFrame: 100, durationFrames: 10 }, { startFrame: 115, durationFrames: 10 }],
      halfSecond, fps, 125
    )
    expect(out[0]).toMatchObject({ startFrame: 100, durationFrames: 15 }) // now touches 115
    expect(out[1]).toMatchObject({ startFrame: 115, durationFrames: 10 })
  })

  it('leaves gaps wider than the maximum alone', () => {
    const out = adjustedCaptionTiming(
      [{ startFrame: 100, durationFrames: 10 }, { startFrame: 130, durationFrames: 10 }],
      halfSecond, fps, 1000
    )
    expect(out[0]).toMatchObject({ startFrame: 100, durationFrames: 10 })
  })

  it('holds the trailing caption to the timeline end, capped by the gap setting', () => {
    const specs = [{ startFrame: 100, durationFrames: 10 }, { startFrame: 115, durationFrames: 10 }]
    const short = adjustedCaptionTiming(specs, halfSecond, fps, 130)
    expect(short[1]).toMatchObject({ startFrame: 115, durationFrames: 15 }) // to frame 130

    const long = adjustedCaptionTiming(specs, halfSecond, fps, 1000)
    expect(long[1]).toMatchObject({ startFrame: 115, durationFrames: 25 }) // +15 hold

    const off = adjustedCaptionTiming(specs, noGap, fps, 1000)
    expect(off[1]).toMatchObject({ startFrame: 115, durationFrames: 10 })
  })

  it('orders output by start frame and passes empty input through', () => {
    const out = adjustedCaptionTiming(
      [{ startFrame: 115, durationFrames: 10 }, { startFrame: 100, durationFrames: 10 }],
      noGap, fps, 1000
    )
    expect(out.map((s) => s.startFrame)).toEqual([100, 115])
    expect(adjustedCaptionTiming([], noGap, fps, 1000)).toEqual([])
  })
})

describe('maximumGapFrames', () => {
  it('floors seconds to frames and guards degenerate input', () => {
    expect(maximumGapFrames({ maximumGapSeconds: 0.5 }, 30)).toBe(15)
    expect(maximumGapFrames({ maximumGapSeconds: 0.5 }, 60)).toBe(30)
    expect(maximumGapFrames({ maximumGapSeconds: 0.01 }, 30)).toBe(0) // 0.3 → floor 0
    expect(maximumGapFrames({ maximumGapSeconds: 0 }, 30)).toBe(0)
    expect(maximumGapFrames({ maximumGapSeconds: 0.5 }, 0)).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// dominant speech track
// ---------------------------------------------------------------------------

describe('spokenWordCount / dominantSpeechTrack', () => {
  const c = clip({ id: 'c1', mediaRef: 'm1', startFrame: 0, durationFrames: 30 }) // visible [0, 60) frames
  it('counts words whose midpoint lands inside the clip', () => {
    const t = transcript([W('a', 0.1, 0.2), W('b', 3.0, 3.1)]) // 4.5f in, 91.5f out
    expect(spokenWordCount(c, t, 30)).toBe(1)
  })

  it('picks the track with the most spoken words and rejects all-quiet sets', () => {
    const quiet = transcript([])
    const busy = transcript([W('a', 0.1, 0.2), W('b', 0.3, 0.4), W('c', 0.5, 0.6)])
    const a = clip({ id: 'ca', mediaRef: 'mA', startFrame: 0, durationFrames: 30 })
    const b = clip({ id: 'cb', mediaRef: 'mB', startFrame: 0, durationFrames: 30 })
    const targets = [
      { trackIndex: 0, clip: a },
      { trackIndex: 1, clip: b }
    ]
    const byRef = (ref: string) => (ref === 'mA' ? quiet : busy)
    expect(dominantSpeechTrack(targets, byRef, 30)).toBe(1)
    expect(dominantSpeechTrack(targets, () => quiet, 30)).toBeNull()
    expect(dominantSpeechTrack(targets, () => undefined, 30)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// layout helpers
// ---------------------------------------------------------------------------

describe('captionLineFits / captionTransformFor', () => {
  it('measures against 90% of the canvas width', () => {
    expect(captionLineFits('ok', style, 1920, 1080)).toBe(true)
    expect(captionLineFits('a very long caption line that will not fit', style, 20, 1080)).toBe(false)
  })

  it('normalizes the natural box against the canvas and keeps the center', () => {
    const t = captionTransformFor('hello', style, { x: 0.4, y: 0.8 }, 1920, 1080)
    expect(t.centerX).toBe(0.4)
    expect(t.centerY).toBe(0.8)
    expect(t.width).toBeGreaterThan(0)
    expect(t.width).toBeLessThanOrEqual(1)
    expect(t.height).toBeGreaterThan(0)
    expect(t.height).toBeLessThanOrEqual(1)
    expect(t.rotation).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// censorProfanity
// ---------------------------------------------------------------------------

describe('censorProfanity', () => {
  it('masks listed words as asterisks and keeps punctuation', () => {
    expect(censorProfanityText('What the fucking hell!')).toBe('What the ******* ****!')
    expect(censorProfanityText('SHIT')).toBe('****')
    expect(censorProfanityText('damn.')).toBe('****.')
  })

  it('leaves innocent tokens alone', () => {
    expect(censorProfanityText('hello classic shuttle')).toBe('hello classic shuttle')
  })

  it('masks every word of a transcript', () => {
    const t = censorTranscript(transcript([W('shit', 0, 0.5), W('day', 0.5, 0.9)], 'shit day'))
    expect(t.text).toBe('**** day')
    expect(t.words.map((w) => w.text)).toEqual(['****', 'day'])
  })
})
