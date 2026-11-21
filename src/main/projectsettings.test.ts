/**
 * `checkProjectSettings` (EditorViewModel+ProjectSettings.swift) — the gate every user
 * placement walks: first clip ever silently adopts the source settings, a later video on
 * an empty configured timeline comes back as a mismatch, and everything else proceeds.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { placementCheck } from './projectsettings'
import { store } from './store'
import { makeClip, makeTimeline, makeTrack, type MediaManifestEntry } from '@shared/model'

/** A video manifest entry with the probe's source settings. */
function video(id: string, fps: number, width: number, height: number): MediaManifestEntry {
  return { id, name: id, type: 'video', source: { external: { absolutePath: `C:/media/${id}.mp4` } }, duration: 6, sourceFPS: fps, sourceWidth: width, sourceHeight: height } as MediaManifestEntry
}

function setTimelines(...timelines: ReturnType<typeof makeTimeline>[]): void {
  store.doc = { ...store.doc, timelines, activeTimelineId: timelines[0]?.id }
}

function entry(id: string): MediaManifestEntry | undefined {
  return store.manifest.entries.find((e) => e.id === id)
}

beforeEach(() => {
  // Drain first — `undo()` restores a snapshot doc *and* manifest, so the fixtures have
  // to be laid down after it, never before.
  while (store.canUndo) store.undo()
  store.manifest.entries = [video('v24', 24, 3840, 2160), video('v30', 30, 1920, 1080)]
})

describe('placementCheck — proceed paths', () => {
  it('proceeds when the batch holds no video (audio-only placement)', () => {
    setTimelines(makeTimeline({ id: 'tl1', settingsConfigured: true }))
    store.manifest.entries = [{ ...video('a1', 24, 3840, 2160), type: 'audio', name: 'a1' } as MediaManifestEntry]
    expect(placementCheck(['a1'])).toEqual({ action: 'proceed' })
  })

  it('proceeds when a ref is not in the manifest at all', () => {
    setTimelines(makeTimeline({ id: 'tl1', settingsConfigured: true }))
    expect(placementCheck(['ghost'])).toEqual({ action: 'proceed' })
  })

  it('proceeds when the configured timeline already holds clips, whatever the source says', () => {
    setTimelines(
      makeTimeline({
        id: 'tl1',
        settingsConfigured: true,
        tracks: [makeTrack({ id: 't1', type: 'video', clips: [makeClip({ id: 'c1', mediaRef: 'old', startFrame: 0, durationFrames: 30 })] })]
      })
    )
    expect(placementCheck(['v24'])).toEqual({ action: 'proceed' })
    // …and the settings stayed put.
    expect(store.doc.timelines[0].fps).toBe(30)
    expect(store.doc.timelines[0].width).toBe(1920)
  })

  it('proceeds when the empty timeline matches the clip on every setting', () => {
    setTimelines(makeTimeline({ id: 'tl1', settingsConfigured: true }))
    expect(placementCheck(['v30'])).toEqual({ action: 'proceed' })
  })
})

describe('placementCheck — first clip ever adopts silently', () => {
  it('adopts fps + resolution from the source and flips settingsConfigured', () => {
    setTimelines(makeTimeline({ id: 'tl1' })) // settingsConfigured: false
    expect(store.doc.timelines[0].settingsConfigured).toBe(false)

    expect(placementCheck(['v24'])).toEqual({ action: 'proceed' })

    const t = store.doc.timelines[0]
    expect(t.fps).toBe(24)
    expect(t.width).toBe(3840)
    expect(t.height).toBe(2160)
    expect(t.settingsConfigured).toBe(true)
    // The change is undoable under the original's label.
    expect(store.undoActionName).toBe('Change Project Settings')
  })

  it('leaves fps alone when a sibling timeline already has clips (canAdoptFPS is false)', () => {
    setTimelines(
      makeTimeline({ id: 'tl1' }),
      makeTimeline({
        id: 'tl2',
        tracks: [makeTrack({ id: 't2', type: 'video', clips: [makeClip({ id: 'c2', mediaRef: 'old', startFrame: 0, durationFrames: 30 })] })]
      })
    )
    store.doc.activeTimelineId = 'tl1'

    expect(placementCheck(['v24'])).toEqual({ action: 'proceed' })

    const t = store.doc.timelines[0]
    expect(t.fps).toBe(30) // not adopted — something would have to rescale onto it
    expect(t.width).toBe(3840) // resolution still adopts
    expect(t.height).toBe(2160)
    expect(t.settingsConfigured).toBe(true)
  })

  it('only flips the flag when the source already matches — no undo entry, nothing to undo', () => {
    setTimelines(makeTimeline({ id: 'tl1', fps: 24, width: 3840, height: 2160 }))

    expect(placementCheck(['v24'])).toEqual({ action: 'proceed' })

    expect(store.doc.timelines[0].settingsConfigured).toBe(true)
    expect(store.canUndo).toBe(false)
  })
})

describe('placementCheck — mismatch on an empty configured timeline', () => {
  it('reports an fps mismatch with the clip fps (all timelines empty)', () => {
    setTimelines(makeTimeline({ id: 'tl1', settingsConfigured: true }))
    expect(placementCheck(['v24'])).toEqual({
      action: 'mismatch',
      clipFPS: 24,
      clipWidth: 3840,
      clipHeight: 2160
    })
    // The check itself never mutates — the sheet's button does.
    expect(store.doc.timelines[0].fps).toBe(30)
  })

  it('reports a resolution-only mismatch with the timeline fps (source fps unknown)', () => {
    setTimelines(makeTimeline({ id: 'tl1', settingsConfigured: true }))
    store.manifest.entries = [video('vres', 0, 3840, 2160)]
    expect(placementCheck(['vres'])).toEqual({
      action: 'mismatch',
      clipFPS: 30,
      clipWidth: 3840,
      clipHeight: 2160
    })
  })

  it('keeps the timeline fps in the mismatch when a sibling timeline blocks fps adoption', () => {
    setTimelines(
      makeTimeline({ id: 'tl1', settingsConfigured: true }),
      makeTimeline({
        id: 'tl2',
        tracks: [makeTrack({ id: 't2', type: 'video', clips: [makeClip({ id: 'c2', mediaRef: 'old', startFrame: 0, durationFrames: 30 })] })]
      })
    )
    store.doc.activeTimelineId = 'tl1'
    expect(placementCheck(['v24'])).toEqual({
      action: 'mismatch',
      clipFPS: 30,
      clipWidth: 3840,
      clipHeight: 2160
    })
  })

  it('falls back per-dimension: a missing source width reads the project width', () => {
    setTimelines(makeTimeline({ id: 'tl1', settingsConfigured: true }))
    store.manifest.entries = [{ ...video('vh', 0, 0, 2160), sourceWidth: undefined } as MediaManifestEntry]
    expect(placementCheck(['vh'])).toEqual({
      action: 'mismatch',
      clipFPS: 30,
      clipWidth: 1920,
      clipHeight: 2160
    })
  })

  it('takes the first video in placement order (assets.first(where: .video))', () => {
    setTimelines(makeTimeline({ id: 'tl1', settingsConfigured: true }))
    expect(entry('v24')?.type).toBe('video')
    // A matching lead asset settles the batch — a mismatching one behind it never asks.
    expect(placementCheck(['v30', 'v24'])).toEqual({ action: 'proceed' })
    expect(placementCheck(['v24', 'v30'])).toMatchObject({ action: 'mismatch', clipFPS: 24 })
  })
})
