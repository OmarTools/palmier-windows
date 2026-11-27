/**
 * `prepareTextLayers` — the exporter asks the editor renderer for exact text PNGs.
 *
 * Pinned here:
 *  - no editor window → no rasters and one loud warning (the graph then falls back
 *    to drawtext, which still renders, only approximately);
 *  - static text → one layer keyed by clip id, written under `export-tmp`;
 *  - keyframed text → layer + the frozen-pose warning;
 *  - animated / footage-filled text → no raster request (drawtext path keeps its
 *    existing warnings).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultTextStyle, makeClip, makeTimeline, makeTrack } from '@shared/model'

const hasRenderer = vi.fn(() => true)
const renderTextLayer = vi.fn()

vi.mock('../framebridge', () => ({
  hasRenderer: () => hasRenderer(),
  renderTextLayer: (req: unknown) => renderTextLayer(req),
}))

vi.mock('../store', () => ({
  storageDir: () => 'C:/palmier-test',
}))

import { prepareTextLayers, clearTextLayerCache } from './textLayers'

const PNG = 'data:image/png;base64,iVBORw0KGgo='

function timelineWith(clipPatch: Record<string, unknown>) {
  const clip = makeClip({
    id: 'txt1',
    mediaRef: '',
    startFrame: 15,
    durationFrames: 45,
    mediaType: 'text',
    textContent: 'Hello export',
    textStyle: defaultTextStyle(),
    ...clipPatch,
  })
  return makeTimeline({
    id: 'tl1',
    width: 640,
    height: 360,
    tracks: [makeTrack({ id: 't1', type: 'text', clips: [clip] })],
  })
}

beforeEach(() => {
  clearTextLayerCache()
  hasRenderer.mockReset().mockReturnValue(true)
  renderTextLayer.mockReset().mockResolvedValue({ dataUrl: PNG, width: 240, height: 60 })
})

describe('prepareTextLayers', () => {
  it('warns and returns no layers when no editor window can rasterize', async () => {
    hasRenderer.mockReturnValue(false)
    const prep = await prepareTextLayers(timelineWith({}))
    expect(prep.layers.size).toBe(0)
    expect(prep.warnings).toHaveLength(1)
    expect(prep.warnings[0]).toMatch(/text layers need the editor window/i)
    expect(renderTextLayer).not.toHaveBeenCalled()
  })

  it('requests the clip-start pose and caches one PNG per unique style', async () => {
    const tl = timelineWith({})
    const prep = await prepareTextLayers(tl)
    expect(renderTextLayer).toHaveBeenCalledTimes(1)
    expect(renderTextLayer).toHaveBeenCalledWith({ timelineId: 'tl1', clipId: 'txt1', frame: 15 })
    const asset = prep.layers.get('txt1')
    expect(asset?.width).toBe(240)
    expect(asset?.height).toBe(60)
    expect(asset?.path.replace(/\\/g, '/')).toMatch(/palmier-test\/export-tmp\/text-layer-[0-9a-f]+\.png$/)
    expect(prep.warnings).toEqual([])

    // A second identical clip reuses the raster cache (no second round-trip).
    const again = await prepareTextLayers(tl)
    expect(again.layers.size).toBe(1)
    expect(renderTextLayer).toHaveBeenCalledTimes(1)
  })

  it('warns that keyframed text freezes at its clip-start pose', async () => {
    const prep = await prepareTextLayers(
      timelineWith({
        positionTrack: {
          keyframes: [
            { frame: 0, value: { a: 0.1, b: 0.5 }, interpolationOut: 'linear' },
            { frame: 30, value: { a: 0.9, b: 0.5 }, interpolationOut: 'linear' },
          ],
        },
      }),
    )
    expect(prep.layers.size).toBe(1)
    expect(prep.warnings.join('\n')).toMatch(/keyframed animation; exported at its clip-start pose/i)
  })

  it('leaves animated and footage-filled text to the drawtext fallback', async () => {
    const animated = timelineWith({ textAnimation: { preset: 'popIn', perWordFrames: 6 } })
    const animatedPrep = await prepareTextLayers(animated)
    expect(animatedPrep.layers.size).toBe(0)
    expect(animatedPrep.warnings).toEqual([])

    const footage = timelineWith({ textFillMode: 'footage' })
    const footagePrep = await prepareTextLayers(footage)
    expect(footagePrep.layers.size).toBe(0)
    expect(footagePrep.warnings).toEqual([])
    expect(renderTextLayer).not.toHaveBeenCalled()
  })
})
