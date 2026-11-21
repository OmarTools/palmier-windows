/**
 * Builds the Arabic caption SRT for the explainer.
 *
 * Input: words.json — word-level timestamps from whisper-small.
 * The transcription is good but not publishable as-is, so each cue below is a
 * hand-corrected line. Cues reference word INDEX RANGES, which keeps every cue
 * locked to the real speech timing while the wording is cleaned up.
 *
 *   node scripts/make-srt.js
 */
const fs = require('fs')

const words = JSON.parse(fs.readFileSync('C:/Users/aottw/AppData/Local/Temp/opencode/words.json', 'utf8')).words
const OUT = 'C:/Users/aottw/Documents/Default Project/palmier-windows/generated/captions-ar.srt'

// [firstWordIdx, lastWordIdx, corrected text]
const LINES = [
  [0, 6, 'من مميزات الذكاء الاصطناعي إنه كسر حاجز المسافة'],
  [7, 13, 'وهذه من أهم الأشياء اللي لازم تركز فيها'],
  [14, 18, 'بمعنى إنك أنت تحتاج'],
  [19, 23, 'تكون عارف لغة عشان تفهم'],
  [24, 30, 'مثل مدرسة، أو دورة، أو كورس، أو مقالة'],
  [31, 38, 'وصرت تقدر تترجم بلغات، يعني مثل الإنجليزية'],
  [39, 45, 'عندك أوراق بلغة معينة تقدر تترجمها'],
  [46, 49, 'وتسويها أي شيء، وبكلام صحيح'],
  [50, 54, 'على عكس مثل ترجمة جوجل'],
  [55, 61, 'وأنت تقدر بعد حتى تترجم بلغات البرمجة'],
  [62, 66, 'مثل عندك كود أو مشروع'],
  [67, 70, 'على GitHub، مثلاً بلغة بايثون'],
  [71, 75, 'تقدر تقول للمشروع هذا بفلتر'],
  [76, 81, 'وصار الأمر هذا جداً في التعليم'],
  [82, 86, 'مثال، تبي تتعلم شيء'],
  [87, 90, 'ما تحتاج إنك مثلاً تروح'],
  [91, 96, 'تنتظر في الكتاب أو تدور'],
  [97, 99, 'على المعلومة في الإنترنت، لا'],
  [100, 106, 'مباشرة تلاقي المعلومة، يدور لك في كل المواقع'],
  [107, 111, 'يدور لك عن أي شيء تبيه'],
  [112, 117, 'وبدال ما تجل تشاهد فيديو لساعة'],
  [118, 121, 'يقدر يلخصه لك في ثواني'],
  [122, 127, 'وظهرت أشياء جديدة مثل'],
  [128, 132, 'الموشن جرافيك والتصاميم بالذكاء الاصطناعي'],
  [133, 137, 'يعني فيديوهات كاملة، شغل أعمال'],
  [138, 141, 'شغل، وفرق كاملة'],
  [142, 145, 'في الموشن جرافيك، التصميم، الماركتنج'],
  [146, 150, 'حتى صار في الأوتوميشن'],
  [151, 157, 'تقدر تربطه بحساباتك الخاصة، في الهاتف والميديا'],
  [158, 164, 'ويرسل مباشرة وينشر بدالك'],
  [165, 171, 'حتى الدرجة أن ناس ينسخون أصواتهم وأشكالهم'],
  [172, 175, 'لتصميم فيديوهات بالذكاء الاصطناعي'],
  [176, 180, 'وصار حتى في الشؤون المالية'],
  [181, 186, 'وفي الشؤون العسكرية، موجود بالذكاء الاصطناعي'],
  [187, 190, 'وحتى في حياتك اليومية'],
  [191, 198, 'مثل كاسبر أو غيره، هذه كلها بالذكاء الاصطناعي'],
]

const VIDEO_END = 142.97
const HOLD = 0.18            // small tail so the last word is readable

const cues = LINES.map(([a, b, text], i) => {
  const start = words[a].start
  const end = Math.min(words[b].end + HOLD, i + 1 < LINES.length ? words[LINES[i + 1][0]].start + 0.12 : VIDEO_END)
  return { start, end: Math.max(end, start + 0.6), text, words: b - a + 1 }
})

// never overlap the next cue
for (let i = 0; i < cues.length - 1; i++) {
  if (cues[i].end > cues[i + 1].start) cues[i].end = Math.max(cues[i].start + 0.5, cues[i + 1].start - 0.02)
}
cues[cues.length - 1].end = VIDEO_END

const ts = (s) => {
  const ms = Math.round(s * 1000)
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0')
  const m = String(Math.floor(ms / 60000) % 60).padStart(2, '0')
  const sec = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  return `${h}:${m}:${sec},${String(ms % 1000).padStart(3, '0')}`
}

const srt = cues.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join('\n')
fs.writeFileSync(OUT, srt, 'utf8')

const avg = (cues.reduce((s, c) => s + c.words, 0) / cues.length).toFixed(1)
console.log(`wrote ${cues.length} cues -> ${OUT}`)
console.log(`avg ${avg} words/cue, span ${cues[0].start.toFixed(2)}s .. ${cues[cues.length - 1].end.toFixed(2)}s`)
console.log('max chars in a cue:', Math.max(...cues.map(c => c.text.length)))
