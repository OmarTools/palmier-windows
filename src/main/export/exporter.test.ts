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
import path from 'node:path'
import { Clip, Effect, MediaManifest, Timeline, defaultTextStyle, makeClip, makeTimeline, makeTrack } from '@shared/model'
import { buildFilterGraph, outputProfile } from './exporter'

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

// ---------------------------------------------------------------------------
// Project-owned media — `source.project.relativePath` is package-relative
// ---------------------------------------------------------------------------

describe('project-owned media paths', () => {
  it('resolves relativePath inside the .palmier package (not its parent)', () => {
    const clip = makeClip({ id: 'p', mediaRef: MEDIA, startFrame: 0, durationFrames: 30 })
    const timeline = makeTimeline({ id: 'tl', tracks: [makeTrack({ id: 't', type: 'video', clips: [clip] })] })
    const manifest: MediaManifest = {
      version: 2,
      folders: [],
      entries: [{
        id: MEDIA,
        name: 'matte.png',
        type: 'image',
        duration: 0,
        source: { project: { relativePath: 'media/matte-1234.png' } },
      }],
    }
    const projectPath = path.join(path.sep, 'projects', 'Scratch.palmier')
    const res = buildFilterGraph(timeline, manifest, { projectPath, includeAudio: false })
    // The old `path.dirname(projectPath)` resolved one level above the package,
    // which is where every matte/bytes/capture export failed to open its input.
    expect(res.args).toContain(path.resolve(projectPath, 'media', 'matte-1234.png'))
    expect(res.warnings.join('\n')).not.toContain('source unavailable')
  })
})

// ---------------------------------------------------------------------------
// Rounded / soft edges — a static mask PNG per geometry, merged before rotation
// ---------------------------------------------------------------------------

function roundedGraph(
  clips: { rounding: number; softness?: number; startFrame?: number; id?: string }[],
): ReturnType<typeof buildFilterGraph> {
  const list = clips.map((c, i) =>
    makeClip({
      id: c.id ?? `r${i}`,
      mediaRef: MEDIA,
      startFrame: c.startFrame ?? i * 60,
      durationFrames: 30,
      edgeRounding: c.rounding,
      edgeSoftness: c.softness ?? 0,
    }),
  )
  const timeline = makeTimeline({ id: 'tl', tracks: [makeTrack({ id: 't', type: 'video', clips: list })] })
  const manifest: MediaManifest = {
    version: 2,
    folders: [],
    entries: [{
      id: MEDIA,
      name: 'v.mp4',
      type: 'video',
      duration: 10,
      hasAudio: false,
      source: { external: { absolutePath: 'C:/media/v.mp4' } },
    }],
  }
  return buildFilterGraph(timeline, manifest, {})
}

describe('rounded / soft clip edges in the export graph', () => {
  it('rasterizes a mask and merges it into the scaled layer before rotation', () => {
    const res = roundedGraph([{ rounding: 0.5, startFrame: 30 }])
    const g = res.filterGraph
    // no more "square corners" approximation warning
    expect(res.warnings.join('\n')).not.toContain('square corners')
    // one static PNG, looped at the project rate and shifted to the layer start
    const masks = res.tempFiles.filter((t) => t.path.endsWith('.png'))
    expect(masks).toHaveLength(1)
    expect(Buffer.isBuffer(masks[0].content)).toBe(true)
    expect(res.args.join(' ')).toContain('-loop 1 -framerate 30 -i')
    expect(g).toContain('format=rgba[ra0]')
    expect(g).toContain('format=gray,setpts=PTS+1/TB[rm0]')
    expect(g).toContain('[ra0][rm0]alphamerge[lay0]')
  })

  it('rotates the rounded layer, not the rounded box', () => {
    const clip = makeClip({
      id: 'rot',
      mediaRef: MEDIA,
      startFrame: 0,
      durationFrames: 30,
      edgeRounding: 0.4,
      transform: { ...defaultTransformForTest(), rotation: 45 },
    })
    const timeline = makeTimeline({ id: 'tl', tracks: [makeTrack({ id: 't', type: 'video', clips: [clip] })] })
    const manifest: MediaManifest = {
      version: 2,
      folders: [],
      entries: [{
        id: MEDIA,
        name: 'v.mp4',
        type: 'video',
        duration: 10,
        hasAudio: false,
        source: { external: { absolutePath: 'C:/media/v.mp4' } },
      }],
    }
    const g = buildFilterGraph(timeline, manifest, {}).filterGraph
    expect(g.indexOf('alphamerge')).toBeLessThan(g.indexOf('rotate='))
  })

  it('shares one mask across clips with the same geometry', () => {
    const res = roundedGraph([
      { rounding: 0.5, id: 'a', startFrame: 0 },
      { rounding: 0.5, id: 'b', startFrame: 60 },
    ])
    expect(res.tempFiles.filter((t) => t.path.endsWith('.png'))).toHaveLength(1)
    // two layers still get their own merge and their own PTS shift
    expect(res.filterGraph).toContain('[ra0][rm0]alphamerge')
    expect(res.filterGraph).toContain('[ra1][rm1]alphamerge')
    expect(res.filterGraph).toContain('setpts=PTS+2/TB[rm1]')
  })

  it('adds no mask input for square clips', () => {
    const res = roundedGraph([{ rounding: 0 }])
    expect(res.tempFiles.filter((t) => t.path.endsWith('.png'))).toHaveLength(0)
    expect(res.filterGraph).not.toContain('alphamerge')
    expect(res.args.join(' ')).not.toContain('edge-mask')
  })
})

/** `makeClip` fills the default transform itself; this just keeps the rotation test short. */
function defaultTransformForTest(): Clip['transform'] {
  return makeClip({ id: 'x', mediaRef: MEDIA, startFrame: 0, durationFrames: 1 }).transform
}

describe('exact text layers', () => {
  function textGraph(
    options: Parameters<typeof buildFilterGraph>[2] = {},
    tilt: { rotationX?: number; rotationY?: number } = {},
  ) {
    const style = {
      ...defaultTextStyle(),
      shadow: { ...defaultTextStyle().shadow, enabled: true, blur: 6 },
      tracking: 2,
      isUnderlined: true,
      background: { ...defaultTextStyle().background, enabled: true, paddingX: 12 },
    }
    const clip = makeClip({
      id: 'txt1',
      mediaRef: 'text',
      startFrame: 30,
      durationFrames: 60,
      mediaType: 'text',
      textContent: 'Hello layer',
      textStyle: style,
      transform: {
        ...defaultTransformForTest(),
        centerX: 0.5,
        centerY: 0.5,
        width: 0.5,
        height: 0.25,
        rotation: 12,
        rotationX: tilt.rotationX ?? 0,
        rotationY: tilt.rotationY ?? 0,
      },
    })
    const timeline = makeTimeline({
      id: 'tl',
      width: 640,
      height: 360,
      tracks: [makeTrack({ id: 'tt', type: 'text', clips: [clip] })],
    })
    return buildFilterGraph(timeline, { version: 2, folders: [], entries: [] }, options)
  }

  it('overlays the renderer raster instead of drawtext, with fades and the clip window', () => {
    const asset = { path: 'C:/tmp/text-layer-abc.png', width: 420, height: 140, buffer: Buffer.from('png') }
    const res = textGraph({ textLayers: new Map([['txt1', asset]]) })
    expect(res.tempFiles).toContainEqual({ path: asset.path, content: asset.buffer })
    expect(res.args.join(' ')).toContain('-loop 1 -framerate 30 -i C:/tmp/text-layer-abc.png')
    expect(res.filterGraph).toContain('trim=duration=2')
    expect(res.filterGraph).toContain('setpts=PTS-STARTPTS+1/TB')
    expect(res.filterGraph).toContain('scale=320:90:flags=bicubic')
    expect(res.filterGraph).toContain('rotate=')
    expect(res.filterGraph).toContain('overlay=x=')
    expect(res.filterGraph).not.toContain('drawtext')
    // The exact path must not carry drawtext's per-feature apology list.
    expect(res.warnings.join('\n')).not.toContain('shadow blur')
    expect(res.warnings.join('\n')).not.toContain('tracking')
    expect(res.warnings.join('\n')).not.toContain('underline')
    expect(res.warnings.join('\n')).not.toContain('background')
  })

  it('falls back to drawtext when no renderer raster was supplied', () => {
    const res = textGraph()
    expect(res.filterGraph).toContain('drawtext')
    expect(res.warnings.join('\n')).toContain('shadow blur')
    expect(res.warnings.join('\n')).toContain('tracking')
    expect(res.warnings.join('\n')).toContain('underline')
  })

  it('seeds prepareTextLayers warnings into the graph', () => {
    const res = textGraph({ textLayerWarnings: ['text clip "txt1": exact raster unavailable'] })
    expect(res.warnings).toContain('text clip "txt1": exact raster unavailable')
  })

  it('folds X/Y tilt into the layer box for a renderer that did not pre-warp', () => {
    const asset = { path: 'C:/tmp/text-layer-tilt.png', width: 420, height: 140, buffer: Buffer.from('png') }
    const res = textGraph({ textLayers: new Map([['txt1', asset]]) }, { rotationX: 60 })
    // height 0.25 * 360 = 90; cos(60°) = 0.5 -> 45. Width keeps cos(0) = 1.
    expect(res.filterGraph).toContain('scale=320:45:flags=bicubic')
    expect(res.warnings.join('\n')).not.toContain('tilt')
  })

  it('overlays a pre-warped tilt raster at its projected bbox, without rotating again', () => {
    const asset = {
      path: 'C:/tmp/text-layer-warped.png',
      width: 500,
      height: 260,
      buffer: Buffer.from('png'),
      warped: { x: 0.1, y: 0.2, w: 0.6, h: 0.5 },
    }
    const res = textGraph({ textLayers: new Map([['txt1', asset]]) }, { rotationX: 60, rotationY: 30 })
    // 640x360 canvas: bbox 384x180 at (64, 72). The PNG already carries rotation 12.
    expect(res.filterGraph).toContain('scale=384:180:flags=bicubic')
    expect(res.filterGraph).toContain('overlay=x=64:y=72:eof_action=pass')
    expect(res.filterGraph).not.toContain('rotate=')
    expect(res.warnings.join('\n')).not.toContain('tilt')
  })

  it('warns that the drawtext fallback cannot tilt', () => {
    const res = textGraph({}, { rotationY: 30 })
    expect(res.filterGraph).toContain('drawtext')
    expect(res.warnings.join('\n')).toContain('X/Y tilt')
  })
})

// ---------------------------------------------------------------------------
// HEVC 10-bit HDR - `HDRVideoExporter`'s SDR BT.709 -> BT.2020 HLG encode
// ---------------------------------------------------------------------------

describe('HEVC 10-bit HDR export', () => {
  it('converts the composited SDR frames to BT.2020 HLG and encodes Main10', () => {
    const { timeline, manifest } = pair()
    const res = buildFilterGraph(timeline, manifest, { codec: 'HEVC 10-bit HDR' })
    // The conversion must run on pixels, not merely tag the stream HDR.
    expect(res.filterGraph).toContain('zscale=matrixin=bt709')
    expect(res.filterGraph).toContain('transfer=arib-std-b67')
    expect(res.filterGraph).toContain('primaries=bt2020')
    expect(res.filterGraph).toContain('matrix=bt2020nc')
    expect(res.filterGraph).toContain('dither=error_diffusion')
    expect(res.filterGraph).toMatch(/format=yuv420p10le\[vout\](;|$)/)

    const profile = outputProfile({ codec: 'HEVC 10-bit HDR' })
    expect(profile.vcodec).toContain('libx265')
    expect(profile.vcodec).toContain('main10')
    expect(profile.vcodec).toContain('yuv420p10le')
    expect(profile.vcodec).toEqual(expect.arrayContaining([
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc'
    ]))
  })

  it('applies the conversion after the export-resolution scale', () => {
    const { timeline, manifest } = pair()
    const res = buildFilterGraph(timeline, manifest, { codec: 'HEVC 10-bit HDR', resolution: '720p' })
    expect(res.filterGraph).toMatch(/\[vpre\]scale=1280:720:flags=lanczos,zscale=/)
    expect(res.filterGraph).toMatch(/format=yuv420p10le\[vout\](;|$)/)
  })

  it('leaves SDR graphs untouched', () => {
    const { timeline, manifest } = pair()
    const res = buildFilterGraph(timeline, manifest, { codec: 'H.265' })
    expect(res.filterGraph).not.toContain('zscale=')
    expect(res.filterGraph).toMatch(/\[vout\](;|$)/)
  })
})
