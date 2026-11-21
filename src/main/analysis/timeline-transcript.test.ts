/**
 * Source-words → timeline mapping tests — trim/speed spans, visibility
 * filtering, grouping, segment runs and both payload builders
 * (`get_transcript` responsePayload + `inspect_media` transcriptionMeta).
 */
import { describe, expect, it } from 'vitest'
import { makeClip, Clip } from '@shared/model'
import type { FileTranscript, SourceWord } from './transcript'
import {
  groupSourceSegments, groupsOf, responsePayload, segmentRows, sourceSpanFor, spanFrames,
  timelineRows, transcriptionMeta, TimelineWord, INSPECT_MAX_SEGMENTS, TRANSCRIPT_WORD_LIMIT
} from './timeline-transcript'

const clip = (partial: Partial<Clip> = {}): Clip =>
  makeClip({ id: 'c1', mediaRef: 'm1', startFrame: 100, durationFrames: 60, ...partial })

const word = (
  index: number, clipId: string, trackIndex: number,
  text: string, startFrame: number, endFrame: number,
  clipStartFrame = 100, clipEndFrame = 160
): TimelineWord => ({ index, clipId, trackIndex, clipStartFrame, clipEndFrame, text, startFrame, endFrame })

describe('sourceSpanFor / spanFrames', () => {
  it('derives the visible source span from trim and speed', () => {
    expect(sourceSpanFor(clip({ trimStartFrame: 30 }))).toEqual({ start: 30, end: 90 })
    expect(sourceSpanFor(clip({ trimStartFrame: 30, speed: 2 }))).toEqual({ start: 30, end: 150 })
  })

  it('maps source seconds through trim at speed 1', () => {
    // visible source = [30, 90); 1–2 s = frames 30..60 → timeline 100..130
    expect(spanFrames(1, 2, clip({ trimStartFrame: 30 }), 30)).toEqual({ start: 100, end: 130 })
  })

  it('compresses the timeline span at speed 2', () => {
    // visible source = [30, 150); 1–2 s = frames 30..60 → 100 + (60-30)/2 = 115
    expect(spanFrames(1, 2, clip({ trimStartFrame: 30, speed: 2 }), 30)).toEqual({ start: 100, end: 115 })
  })

  it('drops words fully outside or empty after clamping', () => {
    expect(spanFrames(10, 11, clip({ trimStartFrame: 30 }), 30)).toBeNull()
    expect(spanFrames(0, 1, clip({ trimStartFrame: 30 }), 30)).toBeNull() // ends exactly at visStart
  })

  it('clamps a word that straddles the visible end', () => {
    expect(spanFrames(2.5, 3.5, clip({ trimStartFrame: 30 }), 30)).toEqual({ start: 145, end: 160 })
  })
})

describe('timelineRows', () => {
  const transcript: FileTranscript = {
    text: '',
    language: 'en',
    words: [
      { text: 'x', start: 1.0, end: 1.1 }, // out of input order on purpose
      { text: 'a', start: 0.5, end: 0.7 },
      { text: 'far', start: 5.0, end: 5.2 }, // midpoint past the visible end
      { text: 'back', start: 0.1, end: 0.05 } // end < start → span dies
    ]
  }

  it('keeps mid-visible words, maps and sorts by frame', () => {
    const c = clip({ startFrame: 0, trimStartFrame: 0, durationFrames: 100 }) // visible 0..100 frames
    const rows = timelineRows(transcript, c, 30)
    expect(rows.map((r) => r.text)).toEqual(['a', 'x'])
    expect(rows[0]).toEqual({ start: 15, end: 21, text: 'a' })
    expect(rows[1]).toEqual({ start: 30, end: 33, text: 'x' })
  })
})

describe('groupsOf', () => {
  const words = [
    word(0, 'a', 0, 'one', 100, 110),
    word(1, 'a', 0, 'two', 120, 130),
    word(2, 'b', 1, 'three', 200, 210, 200, 300)
  ]

  it('emits contiguous per-clip runs with clip geometry', () => {
    const groups = groupsOf(words)
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({
      clipId: 'a', trackIndex: 0, clipStartFrame: 100, clipEndFrame: 160
    })
    expect(groups[0].words.map((w) => w.index)).toEqual([0, 1])
    expect(groups[1].clipId).toBe('b')
  })

  it('filters by clipId', () => {
    expect(groupsOf(words, 'b')).toHaveLength(1)
    expect(groupsOf(words, 'zz')).toHaveLength(0)
  })
})

describe('segmentRows', () => {
  it('flushes on sentence punctuation and large pauses', () => {
    const words = [
      word(0, 'a', 0, 'Hello,', 0, 10, 0, 1000),
      word(1, 'a', 0, 'world.', 10, 20, 0, 1000),
      word(2, 'a', 0, 'Next', 100, 110, 0, 1000) // gap 80 > fps 30 → separate
    ]
    expect(segmentRows(words, 30)).toEqual([
      [0, 'Hello, world.', 0, 20],
      [2, 'Next', 100, 110]
    ])
  })

  it('flushes every 48 words even without punctuation', () => {
    const words = Array.from({ length: 50 }, (_, i) =>
      word(i, 'a', 0, `w${i}`, i * 10, i * 10 + 5, 0, 10000)
    )
    const rows = segmentRows(words, 30)
    expect(rows).toHaveLength(2)
    expect((rows[0][1] as string).split(' ')).toHaveLength(48)
    expect((rows[1][1] as string).split(' ')).toHaveLength(2)
    expect(rows[0][0]).toBe(0)
    expect(rows[1][0]).toBe(48)
  })
})

describe('groupSourceSegments', () => {
  it('groups word chunks by pause and sentence', () => {
    const words: SourceWord[] = [
      { text: 'Hi', start: 0, end: 0.2 },
      { text: 'there.', start: 0.2, end: 0.5 },
      { text: 'Later', start: 3.0, end: 3.2 } // 2.5 s pause
    ]
    expect(groupSourceSegments(words)).toEqual([
      { text: 'Hi there.', start: 0, end: 0.5 },
      { text: 'Later', start: 3.0, end: 3.2 }
    ])
  })
})

describe('responsePayload', () => {
  const words = [
    word(0, 'a', 0, 'one', 100, 110),
    word(1, 'a', 0, 'two', 120, 130),
    word(2, 'a', 0, 'three', 140, 150),
    word(3, 'b', 1, 'four', 200, 210, 200, 300)
  ]
  const base = {
    fps: 30,
    maxWords: 100,
    segments: false,
    skipped: [],
    transcriptionSource: 'local',
    model: 'Xenova/whisper-tiny.en'
  }

  it('returns flat word rows grouped per clip with format + model keys', () => {
    const out = responsePayload(words, base) as Record<string, unknown>
    expect(out.fps).toBe(30)
    expect(out.timing).toBe('projectFrames')
    expect(out.transcriptionSource).toBe('local')
    expect(out.model).toBe('Xenova/whisper-tiny.en')
    expect(out.wordFormat).toEqual(['index', 'text', 'start'])
    expect(out.segmentFormat).toBeUndefined()
    expect(out.totalWords).toBeUndefined() // under the cap
    const clips = out.clips as Array<Record<string, unknown>>
    expect(clips).toHaveLength(2)
    expect(clips[0]).toEqual({
      clipId: 'a', trackIndex: 0, startFrame: 100, endFrame: 160,
      words: [[0, 'one', 100], [1, 'two', 120], [2, 'three', 140]]
    })
  })

  it('filters by the project-frame window without losing total counts', () => {
    const out = responsePayload(words, { ...base, window: { start: 115, end: 145 } }) as Record<string, unknown>
    const clips = out.clips as Array<Record<string, unknown>>
    // 'one' ends at 110 ≤ 115 → out; 'four' starts 200 ≥ 145 → out
    expect((clips[0].words as unknown[]).length).toBe(2)
    expect(clips).toHaveLength(1)
  })

  it('caps words at maxWords with paging metadata', () => {
    const out = responsePayload(words, { ...base, maxWords: 2 }) as Record<string, unknown>
    expect(out.totalWords).toBe(4)
    expect(out.nextStartFrame).toBe(130) // last included word's end
    expect(out.wordsNote).toBe('First 2 of 4 words. Continue with startFrame = nextStartFrame.')
    const clips = out.clips as Array<Record<string, unknown>>
    expect((clips[0].words as unknown[]).length).toBe(2)
    expect(clips).toHaveLength(1) // words 2-3 fell outside the cap
  })

  it('drops groups outside the clipId filter and surfaces skipped files', () => {
    const out = responsePayload(words, {
      ...base, clipId: 'b', skipped: [{ file: 'x.wav', reason: 'audio decode failed' }]
    }) as Record<string, unknown>
    const clips = out.clips as Array<Record<string, unknown>>
    expect(clips).toHaveLength(1)
    expect(clips[0].clipId).toBe('b')
    expect(out.skipped).toEqual([{ file: 'x.wav', reason: 'audio decode failed' }])
  })

  it('emits segment rows and segmentFormat in segments mode', () => {
    const out = responsePayload(words, { ...base, segments: true }) as Record<string, unknown>
    expect(out.segmentFormat).toEqual(['firstWordIndex', 'text', 'start', 'end'])
    expect(out.wordFormat).toBeUndefined()
    const clips = out.clips as Array<Record<string, unknown>>
    expect(clips[0].segments).toEqual([
      [0, 'one two three', 100, 150]
    ])
  })
})

describe('transcriptionMeta', () => {
  const transcript: FileTranscript = {
    text: '',
    language: 'en',
    words: [
      { text: 'One.', start: 0.1, end: 0.4 },
      { text: 'Two', start: 2.0, end: 2.3 }, // > 1 s pause → new segment
      { text: 'words', start: 2.3, end: 2.6 }
    ]
  }

  it('returns source-second segments with round-2 bounds', () => {
    const out = transcriptionMeta(transcript, {}) as Record<string, unknown>
    expect(out.timing).toBe('sourceSeconds')
    expect(out.language).toBe('en')
    expect(out.segments).toEqual([
      ['One.', 0.1, 0.4],
      ['Two words', 2, 2.6]
    ])
    expect(out.words).toBeUndefined()
  })

  it('adds word tuples when requested', () => {
    const out = transcriptionMeta(transcript, { includeWords: true }) as Record<string, unknown>
    expect(out.words).toEqual([
      ['One.', 0.1, 0.4],
      ['Two', 2, 2.3],
      ['words', 2.3, 2.6]
    ])
  })

  it('honours the source-second window', () => {
    const out = transcriptionMeta(transcript, { includeWords: true, window: { start: 1, end: 5 } }) as Record<string, unknown>
    expect(out.segments).toEqual([['Two words', 2, 2.6]])
    expect((out.words as unknown[]).length).toBe(2)
  })

  it('maps rows to project frames through a clip and drops out-of-range words', () => {
    const c = clip({ id: 'c1', startFrame: 0, trimStartFrame: 0, durationFrames: 40 }) // visible 0..40 frames = 0..1.33 s
    const out = transcriptionMeta(transcript, { mapping: { clip: c, fps: 30 }, includeWords: true }) as Record<string, unknown>
    expect(out.timing).toBe('projectFrames')
    // 'One.' fully visible; the 2 s words fall past frame 40 → dropped
    expect(out.segments).toEqual([['One.', 3, 12]])
    expect(out.words).toEqual([['One.', 3, 12]])
  })

  it('pages segments over the inspect cap', () => {
    // 401 single-word segments: each separated by a > 1 s pause
    const words: SourceWord[] = Array.from({ length: INSPECT_MAX_SEGMENTS + 1 }, (_, i) => ({
      text: `w${i}`, start: i * 2, end: i * 2 + 0.1
    }))
    const out = transcriptionMeta({ text: '', language: 'en', words }, {}) as Record<string, unknown>
    expect((out.segments as unknown[]).length).toBe(INSPECT_MAX_SEGMENTS)
    expect(out.totalSegments).toBe(INSPECT_MAX_SEGMENTS + 1)
    expect(out.nextStartSeconds).toBe(798.1) // end of the 400th shown segment (i = 399)
    expect(out.segmentsNote).toBe(`First 400 of 401 segments. Continue with startSeconds = nextStartSeconds.`)
  })

  it('caps word tuples at the transcript word limit', () => {
    const words: SourceWord[] = Array.from({ length: TRANSCRIPT_WORD_LIMIT + 1 }, (_, i) => ({
      text: `w${i}`, start: i * 0.01, end: i * 0.01 + 0.005
    }))
    const out = transcriptionMeta({ text: '', language: 'en', words }, { includeWords: true }) as Record<string, unknown>
    expect((out.words as unknown[]).length).toBe(TRANSCRIPT_WORD_LIMIT)
    expect(out.totalWords).toBe(TRANSCRIPT_WORD_LIMIT + 1)
    expect(out.wordsNote).toBe('First 10000 of 10001 words. Narrow with startSeconds/endSeconds.')
  })
})
