/**
 * The Media panel's Captions and Audio tabs.
 *
 * `CaptionsTab` is the port of `CaptionsTab/CaptionTab.swift`'s generate bar plus the cue
 * list it leaves behind: transcription runs through `add_captions`, which is our local
 * Whisper engine, so a caption built here is byte-identical to one an MCP agent builds.
 * It also carries the original's publisher sections — Source (with the Preview switch),
 * Style (`TextStyleControls` with the caption Position row injected after Alignment),
 * and Animation (the preset gallery + highlight color) — feeding
 * `editor.captionPreviewConfiguration` so the preview canvas draws the live sample.
 *
 * `AudioTab` is `AudioPanelTab.swift`. Its Silence section drives `remove_silence`; the
 * Music and Speakers sections of the original need backends this port does not ship
 * (music generation, cloud transcripts for speaker labels), so they say so rather than
 * pretending.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Clip, RGBA, TextAnimationPreset, TextStyle, Timeline } from '@shared/model'
import { defaultTextStyle, defaultTransform, makeClip } from '@shared/model'
import { useStore, useTimeline } from './store'
import { formatTimecode } from './timecode'
import { rasterizeText } from './text'
import { ColorField, DEFAULT_HIGHLIGHT, NumField as StyleNumField, Row, TextStyleControls, perWordPreset, rgbaHex } from './TextStyles'
import { captionLoopFrames, snapCaptionCenter } from './CaptionPreview'
import { t } from './i18n'

function Fold({
  title,
  open,
  onToggle,
  aside,
  children
}: {
  title: string
  open: boolean
  onToggle: () => void
  /** `EditorPanelGroup`'s `headerAccessory` — rides right of the title. */
  aside?: ReactNode
  children: ReactNode
}): JSX.Element {
  return (
    <section className="insp-section">
      <div className="insp-headrow">
        <button className="insp-head" onClick={onToggle}>
          <span className={`chev ${open ? 'open' : ''}`}>▸</span>
          {title}
        </button>
        {aside && (
          <span className="ts-aside" onMouseDown={(e) => e.stopPropagation()}>
            {aside}
          </span>
        )}
      </div>
      {open && <div className="insp-body">{children}</div>}
    </section>
  )
}

/** Number input + label, the same shape the Inspector uses for a committed field. */
function NumField(props: {
  label: string
  value: number
  min: number
  max: number
  step: number
  digits: number
  suffix?: string
  onCommit: (v: number) => void
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? props.value.toFixed(props.digits)
  const commit = (): void => {
    const raw = draft
    setDraft(null)
    if (raw === null) return
    // Strip decoration a paste may carry ("s", units) — keep the number. The suffix
    // never enters the editable value itself: appended there it compounded on every
    // keystroke and `Number()` never parsed a commit.
    const n = Number(raw.replace(/[^0-9eE.+-]/g, ''))
    if (!Number.isFinite(n)) return
    props.onCommit(Math.min(props.max, Math.max(props.min, n)))
  }
  const bump = (dir: 1 | -1): void => {
    setDraft(null)
    const next = Math.min(props.max, Math.max(props.min, Math.round((props.value + dir * props.step) * 1e6) / 1e6))
    if (next !== props.value) props.onCommit(next)
  }
  return (
    <label className="fld">
      <span className="fld-label">{props.label}</span>
      <span className="ts-num">
        <input
          className="fld-num"
          value={shown}
          inputMode="decimal"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            if (e.key === 'Escape') setDraft(null)
          }}
        />
        {props.suffix && <span className="ts-sfx">{props.suffix}</span>}
        <span className="ts-steps">
          <button className="ts-step" type="button" tabIndex={-1} aria-label={t('Increase')} onClick={() => bump(1)}>
            ▲
          </button>
          <button className="ts-step" type="button" tabIndex={-1} aria-label={t('Decrease')} onClick={() => bump(-1)}>
            ▼
          </button>
        </span>
      </span>
    </label>
  )
}

// --------------------------------------------------------------------------
// Captions
// --------------------------------------------------------------------------

interface CaptionCue {
  clipId: string
  text: string
  startFrame: number
}

interface CaptionGroup {
  id: string
  cues: CaptionCue[]
}

/** The caption groups already on the timeline, in timeline order. */
function captionGroups(timeline: Timeline): CaptionGroup[] {
  const groups = new Map<string, CaptionGroup>()
  for (const track of timeline.tracks) {
    for (const clip of track.clips as Clip[]) {
      // Generated captions are `mediaType: 'caption'`; hand-authored text is `'text'`
      // (every other text-aware site in the app tests both, and so must this list).
      if ((clip.mediaType !== 'text' && clip.mediaType !== 'caption') || !clip.captionGroupId) continue
      const g = groups.get(clip.captionGroupId) ?? { id: clip.captionGroupId, cues: [] }
      g.cues.push({
        clipId: clip.id,
        text: clip.textContent ?? '',
        startFrame: clip.startFrame
      })
      groups.set(clip.captionGroupId, g)
    }
  }
  for (const g of groups.values()) g.cues.sort((a, b) => a.startFrame - b.startFrame)
  return [...groups.values()]
}

/** `CaptionTab.previewText` — the sample line the preview canvas draws. */
const PREVIEW_TEXT = 'Captions will look like this'

/** `TextStyle.caption` — `TextStyle(fontSize: AppTheme.Caption.defaultFontSize)` (48). */
const captionStyle = (): TextStyle => ({ ...defaultTextStyle(), fontSize: 48 })

const PRESET_LABELS: Record<TextAnimationPreset, string> = {
  none: 'Off',
  popIn: 'Pop In',
  slideUp: 'Slide Up',
  typewriter: 'Typewriter',
  wordReveal: 'Word Reveal',
  wordSlide: 'Word Slide',
  highlightPop: 'Highlight',
  highlightBlock: 'Highlight Block',
  fadeIn: 'Fade In',
  zoomIn: 'Zoom In',
  wordFade: 'Word Fade',
  wordPop: 'Word Pop',
  wordRise: 'Word Rise',
  wordBounce: 'Word Bounce',
  wordWave: 'Word Wave',
  wordSpin: 'Word Spin'
}

/**
 * `CaptionPresetGallery`'s two labeled grids (`.none` leads the per-line group).
 * The first four per line and first four per word are the original's gallery; the
 * rest is the port's expansion (see `TextAnimationPreset`).
 */
const PRESET_GROUPS: { title: string; presets: TextAnimationPreset[] }[] = [
  { title: 'Per line', presets: ['none', 'popIn', 'slideUp', 'typewriter', 'fadeIn', 'zoomIn'] },
  {
    title: 'Per word',
    presets: [
      'wordReveal', 'wordSlide', 'highlightPop', 'highlightBlock',
      'wordFade', 'wordPop', 'wordRise', 'wordBounce', 'wordWave', 'wordSpin'
    ]
  }
]

/**
 * The `style` object `add_captions` accepts — TextStyle flattened into the tool's patch
 * vocabulary (hex strings carry alpha; `border` becomes `outline`, Shadow's offset pair
 * and Background's padding/center/outline nest), carrying exactly what Swift's
 * `CaptionRequest.style` carried.
 */
function stylePatchArg(s: TextStyle): Record<string, unknown> {
  return {
    fontName: s.fontName,
    fontSize: s.fontSize,
    widthScale: s.widthScale,
    heightScale: s.heightScale,
    bold: s.isBold,
    italic: s.isItalic,
    underline: s.isUnderlined,
    strikethrough: s.isStruckThrough,
    overline: s.isOverlined,
    tracking: s.tracking,
    lineSpacing: s.lineSpacing,
    fontCase: s.fontCase,
    alignment: s.alignment,
    blur: s.blur,
    color: rgbaHex(s.color),
    outline: { enabled: s.border.enabled, color: rgbaHex(s.border.color), width: s.border.width },
    shadow: {
      enabled: s.shadow.enabled,
      color: rgbaHex(s.shadow.color),
      offset: { x: s.shadow.offsetX, y: s.shadow.offsetY },
      blur: s.shadow.blur
    },
    background: {
      enabled: s.background.enabled,
      color: rgbaHex(s.background.color),
      padding: { x: s.background.paddingX, y: s.background.paddingY },
      center: { x: s.background.offsetX, y: s.background.offsetY },
      cornerRadius: s.background.cornerRadius,
      outline: { color: rgbaHex(s.background.outlineColor), width: s.background.outlineWidth }
    }
  }
}

/**
 * `CaptionPresetGallery`'s cell — an 84×48 box rendering "Aa Bb Cc" through the same
 * `rasterizeText` path, stretched into the cell's transform rect (0.92 × 0.55, the
 * gallery's TextStyle(300)). It animates on hover or when selected and rests on the
 * last loop frame otherwise, exactly like Swift's `TimelineView` start/now pair.
 */
function PresetCell(props: {
  preset: TextAnimationPreset
  selected: boolean
  highlight: RGBA
  onSelect: () => void
}): JSX.Element {
  const { preset, selected, highlight, onSelect } = props
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [hover, setHover] = useState(false)
  // One clock per cell so hover flips phase, never restart — Swift's `@State start`.
  const startRef = useRef(0)

  useEffect(() => {
    const c = canvasRef.current
    if (!c) return
    const ctx = c.getContext('2d')
    if (!ctx) return
    const loop = captionLoopFrames(preset)
    const clip = makeClip({
      id: 'caption-preset-cell',
      mediaRef: '',
      startFrame: 0,
      durationFrames: loop,
      mediaType: 'text',
      sourceClipType: 'text',
      textContent: 'Aa Bb Cc',
      textStyle: { ...defaultTextStyle(), fontSize: 300 },
      transform: { ...defaultTransform(), centerX: 0.5, centerY: 0.5, width: 0.92, height: 0.55 },
      textAnimation: { preset, perWordFrames: 6, highlight }
    })
    const bw = 84 * 0.92
    const bh = 48 * 0.55
    const draw = (rel: number): void => {
      const r = rasterizeText(clip, 84, 48, { relFrame: rel })
      ctx.clearRect(0, 0, 84, 48)
      if (r) ctx.drawImage(r.canvas, (84 - bw) / 2, (48 - bh) / 2, bw, bh)
    }
    if (preset === 'none' || !(hover || selected)) {
      draw(loop - 1)
      return
    }
    if (!startRef.current) startRef.current = performance.now()
    let raf = 0
    let last = -1
    const tick = (): void => {
      const f = Math.floor(((performance.now() - startRef.current) / 1000) * 30) % loop
      if (f !== last) {
        last = f
        draw(f)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [preset, highlight, hover, selected])

  return (
    <button
      className={`cap-preset${selected ? ' on' : ''}`}
      onClick={onSelect}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={t(PRESET_LABELS[preset])}
    >
      <span className="cap-preset-box">
        <canvas ref={canvasRef} width={84} height={48} />
      </span>
      <span className="cap-preset-lbl">{t(PRESET_LABELS[preset])}</span>
    </button>
  )
}

/** `CaptionPresetGallery` — two labeled grids of cells. */
function PresetGallery(props: {
  selection: TextAnimationPreset
  highlight: RGBA
  onSelect: (p: TextAnimationPreset) => void
}): JSX.Element {
  return (
    <>
      {PRESET_GROUPS.map((g) => (
        <div className="cap-preset-sec" key={g.title}>
          <span className="cap-preset-head">{t(g.title)}</span>
          <div className="cap-preset-grid">
            {g.presets.map((p) => (
              <PresetCell
                key={p}
                preset={p}
                selected={props.selection === p}
                highlight={props.highlight}
                onSelect={() => props.onSelect(p)}
              />
            ))}
          </div>
        </div>
      ))}
    </>
  )
}

export function CaptionsTab(props: { onGenerated: () => void }): JSX.Element {
  const run = useStore((s) => s.run)
  const timeline = useTimeline()
  const [language, setLanguage] = useState('')
  const [maxWords, setMaxWords] = useState(4)
  const [profanity, setProfanity] = useState(false)
  const [working, setWorking] = useState(false)

  // CaptionTab's `@State` — the style and animation the preview draws and Generate writes.
  const [style, setStyle] = useState<TextStyle>(captionStyle)
  const [preset, setPreset] = useState<TextAnimationPreset>('none')
  const [highlight, setHighlight] = useState<RGBA>(DEFAULT_HIGHLIGHT)
  const [settingsOpen, setSettingsOpen] = useState(true)
  const [styleOpen, setStyleOpen] = useState(false)
  const [animOpen, setAnimOpen] = useState(false)

  // The Preview switch and the shared center live in the store, not here: the switch
  // outlives the tab (generate flips it off), and the center is edited by both the
  // Position row below and the overlay's drag.
  const previewEnabled = useStore((s) => s.captionPreviewEnabled)
  const setPreviewEnabled = useStore((s) => s.setCaptionPreviewEnabled)
  const center = useStore((s) => s.captionPreviewCenter)
  const setCenter = useStore((s) => s.setCaptionPreviewCenter)
  const setCaptionPreview = useStore((s) => s.setCaptionPreview)

  const groups = useMemo(() => (timeline ? captionGroups(timeline) : []), [timeline])
  const fps = timeline?.fps ?? 30

  // Swift's publish pair — `onAppear`/`onChange(of: previewConfiguration)` write the
  // config and `onDisappear` clears it. One effect with these deps is all three: the
  // MediaPanel unmounts whenever the panel hides or another section takes over, and the
  // original's `onChange(of: editor.mediaPanelVisible)` is moot because the tab only
  // exists while the panel is visible. (Store-as-single-source, documented in the README:
  // the original round-trips through local @State + a `centerChange` callback.)
  useEffect(() => {
    setCaptionPreview({ text: t(PREVIEW_TEXT), style, center, preset, highlight })
    return () => setCaptionPreview(null)
  }, [style, center, preset, highlight, setCaptionPreview])

  const generate = async (): Promise<void> => {
    setWorking(true)
    const args: Record<string, unknown> = {
      maxWords,
      censorProfanity: profanity,
      style: stylePatchArg(style),
      transform: { x: center.x, y: center.y }
    }
    const lang = language.trim()
    if (lang) args.language = lang
    if (preset !== 'none') {
      args.animation = preset
      if (perWordPreset(preset)) args.highlightColor = rgbaHex(highlight)
    }
    const res = await run('add_captions', args)
    setWorking(false)
    if (res && !res.isError) {
      // `CaptionTab.generate`: real captions make the sample redundant.
      setPreviewEnabled(false)
      props.onGenerated()
    }
  }

  const selectCue = (cue: CaptionCue): void => {
    const s = useStore.getState()
    s.setMarkerSel([])
    s.select([cue.clipId])
    s.setPlayhead(cue.startFrame)
  }

  const positionRow = (
    <Row
      label={t('Position')}
      help={t("The caption's center on the canvas — drag the sample in the preview, or type these.")}
      onReset={() => setCenter({ x: 0.5, y: 0.9 })}
    >
      <span className="ts-pair">
        <StyleNumField
          value={center.x}
          min={-10}
          max={10}
          digits={0}
          displayMultiplier={Math.max(1, timeline?.width ?? 1280)}
          trailingLabel={t('X')}
          onCommit={(v) => setCenter({ ...center, x: snapCaptionCenter(v) })}
        />
        <StyleNumField
          value={center.y}
          min={-10}
          max={10}
          digits={0}
          displayMultiplier={Math.max(1, timeline?.height ?? 720)}
          trailingLabel={t('Y')}
          onCommit={(v) => setCenter({ ...center, y: snapCaptionCenter(v) })}
        />
      </span>
    </Row>
  )

  return (
    <div className="ib-pane">
      <div className="ib-body">
        <Fold
          title={t('Settings')}
          open={settingsOpen}
          onToggle={() => setSettingsOpen((o) => !o)}
          aside={
            <label className="cap-preview" title={t('Draw this caption sample on the preview canvas')}>
              {t('Preview')}
              <input
                type="checkbox"
                checked={previewEnabled}
                onChange={(e) => setPreviewEnabled(e.target.checked)}
              />
            </label>
          }
        >
          <label className="fld">
            <span className="fld-label">{t('Language')}</span>
            <input
              className="fld-num"
              placeholder={t('auto')}
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
            />
          </label>
          <NumField
            label={t('Max words')}
            value={maxWords}
            min={1}
            max={20}
            step={1}
            digits={0}
            onCommit={(v) => setMaxWords(Math.round(v))}
          />
          <label className="cap-check">
            <input
              type="checkbox"
              checked={profanity}
              onChange={(e) => setProfanity(e.target.checked)}
            />
            {t('Mask profanity')}
          </label>
        </Fold>

        <TextStyleControls
          style={style}
          defaults={captionStyle()}
          onStyle={(mut) => setStyle((s) => mut(s))}
          styleOpen={styleOpen}
          onStyleOpen={() => setStyleOpen((o) => !o)}
          groupsOpenByDefault={false}
          afterAlignment={positionRow}
        />

        <Fold title={t('Animation')} open={animOpen} onToggle={() => setAnimOpen((o) => !o)}>
          <PresetGallery selection={preset} highlight={highlight} onSelect={setPreset} />
          {perWordPreset(preset) && (
            <Row
              label={t('Highlight')}
              help={t('The color the active word pops in with.')}
              onReset={() => setHighlight(DEFAULT_HIGHLIGHT)}
            >
              <ColorField value={highlight} onCommit={setHighlight} />
            </Row>
          )}
        </Fold>

        {groups.length === 0 ? (
          <div className="ib-empty">
            <strong>{t('No captions')}</strong>
            <span>
              {t('Captions are their own track of text clips — generate them here, or ask an MCP agent with add_captions.')}
            </span>
          </div>
        ) : (
          groups.map((g) => (
            <ul className="ib-rows" key={g.id}>
              <li className="ib-grouphead">{g.cues.length} captions</li>
              {g.cues.map((cue) => (
                <li key={cue.clipId} className="ib-row" onClick={() => selectCue(cue)}>
                  <span className="ib-time">{formatTimecode(cue.startFrame, fps)}</span>
                  <span className="ib-dur" />
                  <span className="ib-text">{cue.text}</span>
                </li>
              ))}
            </ul>
          ))
        )}
      </div>

      {/* `EditorActionFooter` — Generate rides the pane's bottom edge. */}
      <div className="cap-footer">
        <button
          className="btn primary"
          disabled={working}
          onClick={() => void generate()}
          title={t("Transcribe the timeline's spoken audio and add captions on word boundaries.")}
        >
          {working ? t('Transcribing…') : t('Generate captions')}
        </button>
      </div>
    </div>
  )
}

// --------------------------------------------------------------------------
// Audio
// --------------------------------------------------------------------------

export function AudioTab(): JSX.Element {
  const run = useStore((s) => s.run)
  const [open, setOpen] = useState({ music: true, silence: true, speaker: false })
  const [minPause, setMinPause] = useState(0.5)
  const [padding, setPadding] = useState(0.1)
  const [working, setWorking] = useState(false)

  const removeSilence = async (): Promise<void> => {
    setWorking(true)
    await run('remove_silence', {
      minimumPauseSeconds: minPause,
      speechPaddingSeconds: padding
    })
    setWorking(false)
  }

  return (
    <div className="ib-pane">
      <div className="ib-scroll">
        <Fold
          title={t('Music')}
          open={open.music}
          onToggle={() => setOpen((o) => ({ ...o, music: !o.music }))}
        >
          <p className="ib-note-block">
            Music generation needs Palmier's generation service, which this Windows build does
            not connect to. Import a track in the Media tab instead — <code>add_clips</code>{' '}
            places it exactly where an agent would.
          </p>
        </Fold>

        <Fold
          title={t('Silence')}
          open={open.silence}
          onToggle={() => setOpen((o) => ({ ...o, silence: !o.silence }))}
        >
          <NumField
            label={t('Minimum pause')}
            value={minPause}
            min={0.25}
            max={3}
            step={0.05}
            digits={2}
            suffix="s"
            onCommit={setMinPause}
          />
          <NumField
            label={t('Speech padding')}
            value={padding}
            min={0}
            max={0.5}
            step={0.05}
            digits={2}
            suffix="s"
            onCommit={setPadding}
          />
          <p className="ib-note-block">
            {t('Removes dead air and ripple-closes the gaps. Music and loud ambience are never cut.')}
          </p>
          <button className="btn primary" disabled={working} onClick={() => void removeSilence()}>
            {working ? t('Detecting speech…') : t('Remove silence')}
          </button>
        </Fold>

        <Fold
          title={t('Speakers')}
          open={open.speaker}
          onToggle={() => setOpen((o) => ({ ...o, speaker: !o.speaker }))}
        >
          <p className="ib-note-block">
            {t('Speaker labels come from cloud transcripts in the original. This build transcribes on-device without diarization, so waveforms are never tinted by speaker.')}
          </p>
        </Fold>
      </div>
    </div>
  )
}
