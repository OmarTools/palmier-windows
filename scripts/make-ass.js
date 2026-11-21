/**
 * Generates an ASS subtitle file with true word-by-word karaoke highlighting
 * for the Arabic captions.
 *
 * Why ASS and not Palmier's own captions: the FFmpeg exporter skips text
 * animation entirely, so the word-reveal karaoke can only be produced here.
 * libass (with harfbuzz + fribidi) also shapes and right-to-left lays out the
 * Arabic correctly.
 *
 *   node scripts/make-ass.js
 */
const fs = require('fs')

const wordsJson = JSON.parse(fs.readFileSync('C:/Users/aottw/AppData/Local/Temp/opencode/words.json', 'utf8')).words
const SRT = fs.readFileSync('C:/Users/aottw/Documents/Default Project/palmier-windows/generated/captions-ar.srt', 'utf8')
const OUT = 'C:/Users/aottw/Documents/Default Project/palmier-windows/generated/captions-ar.ass'

// ---- parse the SRT back into timed cues ----
const cues = []
for (const block of SRT.split(/\r?\n\r?\n/)) {
  const lines = block.split(/\r?\n/).filter(l => l.trim())
  if (lines.length < 3) continue
  const m = lines[1].match(/(\d+):(\d+):(\d+),(\d+)\s*-->\s*(\d+):(\d+):(\d+),(\d+)/)
  if (!m) continue
  const t = (h, mi, s, ms) => Number(h) * 3600 + Number(mi) * 60 + Number(s) + Number(ms) / 1000
  cues.push({ start: t(m[1], m[2], m[3], m[4]), end: t(m[5], m[6], m[7], m[8]), text: lines.slice(2).join(' ').trim() })
}
if (!cues.length) throw new Error('no cues parsed from the SRT')

// ---- ASS colour helper: #RRGGBB -> &HAABBGGRR ----
const colour = (hex, alpha = '00') => {
  const r = hex.slice(1, 3), g = hex.slice(3, 5), b = hex.slice(5, 7)
  return `&H${alpha}${b.toUpperCase()}${g.toUpperCase()}${r.toUpperCase()}`
}
const assTime = (s) => {
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = Math.floor(s % 60)
  const cs = Math.round((s - Math.floor(s)) * 100)
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

// ---- styles ----
// PlayRes matches the 1080x1920 canvas so sizes are in canvas pixels.
const FONT = 'Arial'
const SIZE = 62
const MARGIN_V = 140          // from the bottom edge — clears the video card above

const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709
RenderScript: Unicode

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${FONT},${SIZE},${colour('#FFFFFF')},${colour('#7DD3FC')},${colour('#120628')},${colour('#0B0620', '59')},-1,0,0,0,100,100,0,0,3,18,0,2,70,70,${MARGIN_V},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`

// ---- karaoke events ----
// Each cue's words are timed across the cue span, weighted by word length, so
// the highlight sweeps in step with the speech rhythm.
const events = cues.map((cue) => {
  const toks = cue.text.split(/\s+/).filter(Boolean)
  const weights = toks.map(t => t.replace(/[^\p{L}\p{N}]/gu, '').length + 1.2)
  const total = weights.reduce((a, b) => a + b, 0)
  const spanCs = Math.max(20, Math.round((cue.end - cue.start) * 100))
  let used = 0
  const parts = toks.map((t, i) => {
    const isLast = i === toks.length - 1
    const dur = isLast ? spanCs - used : Math.max(4, Math.round(spanCs * weights[i] / total))
    used += dur
    return `{\\k${Math.max(3, dur)}}${t}${isLast ? '' : ' '}`
  })
  return `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Cap,,0,0,0,,${parts.join('')}`
})

fs.writeFileSync(OUT, header + events.join('\n') + '\n', 'utf8')
console.log(`wrote ${cues.length} karaoke events -> ${OUT}`)
console.log('first event:', events[0])
console.log('last event :', events[events.length - 1])
