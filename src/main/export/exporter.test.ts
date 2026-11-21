/**
 * Regression tests for the export filter graph's transition windows.
 *
 * Two real bugs are pinned here:
 *
 *  - `fade` quantizes `st`/`d` into the layer's timebase (`1/fps` after `fps=30`), so
 *    dipToColor's half-window ramps — 7.5 and 52.5 ticks at 30fps — were rounded to
 *    8 and 53 and drifted a frame away from the preview. Half-frame ramps must walk
 *    `geq`, whose `T` expression is a double; tick-exact ramps keep the fast `fade`.
 *  - an adjacent incoming clip is pulled back by `lead` frames of head handle, which
 *    moves both its timeline position (`setpts`) and its source window (`trim`).
 */
import { describe, expect, it } from 'vitest'
import { Clip, Effect, MediaManifest, Timeline, makeClip, makeTimeline, makeTrack } from '@shared/model'
import { buildFilterGraph } from './exporter'

const MEDIA = 'm1'

/** Outgoing 0..60 then incoming 60..120 with a 90-frame head handle (source 3..5s). */
function pair(
  transition?: Clip['transitionOut'],
  incomingStart = 60,
): { timeline: Timeline; manifest: MediaManifest } {
  const outgoing = makeClip({ id: 'a', mediaRef: MEDIA, startFrame: 0, durationFrames: 60, transitionOut: transition })
  const incoming = makeClip({ id: 'b', mediaRef: MEDIA, startFrame: incomingStart, durationFrames: 60, trimStartFrame: 90 })
  const timeline = makeTimeline({
    id: 'tl',
    tracks: [makeTrack({ id: 't', type: 'video', clips: [outgoing, incoming] })],
  })
  const manifest: MediaManifest = {
    version: 2,
    folders: [],
    entries: [{
      id: MEDIA,
      name: 'v.mp4',
      type: 'video',
      duration: 6,
      hasAudio: true,
      source: { external: { absolutePath: 'C:/media/v.mp4' } },
    }],
  }
  return { timeline, manifest }
}

function graph(
  transition?: Clip['transitionOut'],
  incomingStart?: number,
): { graph: string; warnings: string[] } {
  const { timeline, manifest } = pair(transition, incomingStart)
  const res = buildFilterGraph(timeline, manifest, {})
  return { graph: res.filterGraph, warnings: res.warnings }
}

describe('transition windows in the export graph', () => {
  it('crossDissolve keeps FFmpeg fast fade (st/d land on whole ticks)', () => {
    const { graph: g, warnings } = graph({ type: 'crossDissolve', durationFrames: 15 })
    expect(warnings).toEqual([])
    expect(g).toContain('fade=t=in:st=1.5:d=0.5:alpha=1')
    expect(g).not.toContain('(T-1.5)/0.5')
  })

  it('dipToColor ramps with geq — fade would quantize the half-window', () => {
    const { graph: g, warnings } = graph({
      type: 'dipToColor',
      durationFrames: 15,
      color: { r: 1, g: 136 / 255, b: 0, a: 1 },
    })
    expect(warnings).toEqual([])
    // the colour layer between the two clips, ramping over the window's first half
    expect(g).toContain('color=c=0xff8800')
    expect(g).toContain(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='p(X,Y)*min(max((T-1.5)/0.25,0),1)':enable='lt(t,1.75)'`)
    // the incoming clip fades up over the second half
    expect(g).toContain(`a='p(X,Y)*min(max((T-1.75)/0.25,0),1)'`)
    // regression: neither ramp may be expressed as a quantized `fade`
    expect(g).not.toContain('fade=t=in:st=1.5:d=0.25:alpha=1')
    expect(g).not.toContain('fade=t=in:st=1.75:d=0.25:alpha=1')
  })

  it('pulls the incoming clip back by lead and grows its source window', () => {
    const { graph: g } = graph({ type: 'crossDissolve', durationFrames: 15 })
    // lead = min(15, durA 60, durB 60, headHandle 90) = 15 → layer at frame 45 = 1.5s
    expect(g).toContain('setpts=PTS-STARTPTS+1.5/TB')
    // source window starts 15 frames earlier: (90-15)/30 = 2.5s, length (60+15)/30 = 2.5s
    expect(g).toContain('trim=start=2.5:end=5')
  })

  it('degrades a transition across a gap to a warned hard cut', () => {
    // incoming starts 15 frames after the outgoing clip ends: no overlap and no way to
    // pull the pair together, so the graph must warn rather than invent a window
    const { warnings } = graph({ type: 'crossDissolve', durationFrames: 15 }, 75)
    expect(warnings.some((w) => w.includes('hard cut'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Voice Denoise — audioChain's dry/wet blend (the preview's insertDenoisedTwin)
// ---------------------------------------------------------------------------

/** One audio clip carrying an `audio.denoise` effect at `amount` (undefined = the registry's default). */
function denoiseGraph(amount?: number, startFrame = 30): { graph: string; warnings: string[] } {
  const effect: Effect = {
    id: 'fx-denoise',
    type: 'audio.denoise',
    enabled: true,
    params: amount === undefined ? {} : { amount: { value: amount } }
  }
  const clip = makeClip({
    id: 'a1',
    mediaRef: MEDIA,
    startFrame,
    durationFrames: 60,
    mediaType: 'audio',
    sourceClipType: 'audio',
    effects: [effect]
  })
  const timeline = makeTimeline({
    id: 'tl',
    tracks: [makeTrack({ id: 't', type: 'audio', clips: [clip] })]
  })
  const manifest: MediaManifest = {
    version: 2,
    folders: [],
    entries: [{
      id: MEDIA,
      name: 'a.wav',
      type: 'audio',
      duration: 6,
      hasAudio: true,
      source: { external: { absolutePath: 'C:/media/a.wav' } },
    }],
  }
  const res = buildFilterGraph(timeline, manifest, {})
  return { graph: res.filterGraph, warnings: res.warnings }
}

describe('Voice Denoise in the export graph (insertDenoisedTwin\'s blend)', () => {
  it('splits the raw signal, gates only the wet branch and mixes by amount', () => {
    const { graph: g, warnings } = denoiseGraph(0.6)
    expect(warnings.some((w) => w.includes('dry/wet'))).toBe(true)
    expect(g).toContain('asplit=2[dn0a0][dn1a0]')
    // wet: the gate sees the RAW signal first (what the renderer's bake runs on),
    // then the clip's trims/tempo/volume/fades — the same chain the dry branch takes.
    expect(g).toContain('[dn1a0]afftdn=nr=12,atrim=')
    expect(g).toContain('[dn0a0]atrim=')
    // mix gains: dry at 1 − 0.6, wet consumed at full scale through its own chain
    expect(g).toContain('volume=0.4[drya0]')
    expect(g).toContain('[drya0][weta0]amix=inputs=2:normalize=0')
    // the blend precedes the placement delay (one adelay on the mixed result)
    const mix = g.indexOf('amix=inputs=2')
    const delay = g.indexOf('adelay=1000:all=1')
    expect(mix).toBeGreaterThanOrEqual(0)
    expect(delay).toBeGreaterThan(mix)
  })

  it('defaults the mix to 0.6 (Clip.defaultDenoiseAmount / the registry default)', () => {
    const { graph: g } = denoiseGraph(undefined)
    expect(g).toContain('volume=0.4[drya0]')
  })

  it('amount 1 silences the dry branch (fully wet output)', () => {
    const { graph: g } = denoiseGraph(1)
    expect(g).toContain('volume=0[drya0]')
  })

  it('keeps the blend labels unique across two denoised clips', () => {
    const effect: Effect = { id: 'fx', type: 'audio.denoise', enabled: true, params: { amount: { value: 0.5 } } }
    const clips = ['a1', 'a2'].map((id, i) =>
      makeClip({
        id,
        mediaRef: MEDIA,
        startFrame: i * 60,
        durationFrames: 60,
        mediaType: 'audio',
        sourceClipType: 'audio',
        effects: [effect]
      })
    )
    const timeline = makeTimeline({ id: 'tl', tracks: [makeTrack({ id: 't', type: 'audio', clips })] })
    const manifest: MediaManifest = {
      version: 2,
      folders: [],
      entries: [{
        id: MEDIA,
        name: 'a.wav',
        type: 'audio',
        duration: 6,
        hasAudio: true,
        source: { external: { absolutePath: 'C:/media/a.wav' } },
      }],
    }
    const res = buildFilterGraph(timeline, manifest, {})
    const g = res.filterGraph
    expect(g).toContain('[dn0a0]')
    expect(g).toContain('[dn0a1]')
    expect(g).toContain('[weta0]')
    expect(g).toContain('[weta1]')
  })
})
