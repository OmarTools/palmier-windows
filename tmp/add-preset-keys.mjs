// One-shot: add the six new per-word animation preset labels to every catalog,
// keeping each file's existing formatting (compact single-line vs pretty).
// 'Fade In'/'Zoom In' already exist as generic keys (line ~374/~1112) — not touched.
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = path.resolve(here, '..', 'src', 'renderer', 'i18n', 'catalogs')

const KEYS = ['Word Fade', 'Word Pop', 'Word Rise', 'Word Bounce', 'Word Wave', 'Word Spin']

const ADD = {
  ar: ['تلاشي الكلمات', 'تنبض الكلمات', 'صعود الكلمات', 'ارتداد الكلمات', 'تموج الكلمات', 'دوران الكلمات'],
  bn: ['শব্দ ফেড', 'শব্দ পপ', 'শব্দ ওঠা', 'শব্দ বাউন্স', 'শব্দ ওয়েভ', 'শব্দ স্পিন'],
  cs: ['Slábnutí slov', 'Skok slova', 'Slovo stoupá', 'Slovo poskočí', 'Vlnění slov', 'Otočka slova'],
  da: ['Ordudtoning', 'Ord-pop', 'Ord stiger', 'Ord hopper', 'Ord bølger', 'Ord roterer'],
  de: ['Wortweises Erscheinen', 'Wort-Pop', 'Wortweise aufsteigen', 'Wortweise springen', 'Wortwelle', 'Wortweise drehen'],
  es: ['Palabras con fundido', 'Palabra emergente', 'Palabra ascendente', 'Palabra rebotando', 'Palabras en onda', 'Palabra girando'],
  fi: ['Sanojen häivytys', 'Sana ponnahtaa', 'Sana nousee', 'Sana pomppaa', 'Sana-aalto', 'Sana pyörii'],
  fr: ['Fondu des mots', 'Pop du mot', 'Mot qui monte', 'Mot rebondissant', 'Mot en vague', 'Mot en rotation'],
  he: ['מילים מופיעות בהדרגה', 'הופעת מילה', 'עלית מילה', 'קפיצת מילה', 'גל מילים', 'סיבוב מילה'],
  hi: ['शब्द फेड', 'शब्द पप', 'शब्द उठना', 'शब्द बाउंस', 'शब्द लहर', 'शब्द स्पिन'],
  id: ['Kata memudar', 'Kata muncul', 'Kata naik', 'Kata memantul', 'Gelombang kata', 'Kata berputar'],
  it: ['Parole in dissolvenza', 'Parola comparsa', 'Parola in salita', 'Parola rimbalzante', 'Parola a onda', 'Parola rotante'],
  ja: ['単語フェード', '単語ポップ', '単語ライズ', '単語バウンス', '単語ウェーブ', '単語スピン'],
  ko: ['단어 페이드', '단어 팝', '단어 상승', '단어 바운스', '단어 웨이브', '단어 스핀'],
  nb: ['Ordtoning', 'Ord-pop', 'Ord stiger', 'Ord spretter', 'Ord-bølge', 'Ord roterer'],
  nl: ['Woorden met fondu', 'Woord pop', 'Woord omhoog', 'Woord stuitert', 'Woordgolf', 'Woord draait'],
  pl: ['Płynne słowa', 'Wyskok słowa', 'Słowo w górę', 'Słowo podskakuje', 'Fala słów', 'Słowo się obraca'],
  'pt-BR': ['Palavras em fundido', 'Palavra surgindo', 'Palavra subindo', 'Palavra quicando', 'Palavra em onda', 'Palavra girando'],
  'pt-PT': ['Palavras em fundido', 'Palavra surgindo', 'Palavra subindo', 'Palavra a quicar', 'Palavra em onda', 'Palavra a girar'],
  ru: ['Фейд слов', 'Появление слова', 'Слова поднимаются', 'Слово отскакивает', 'Волна слов', 'Слово вращается'],
  sv: ['Ordtoning', 'Ord-popp', 'Ord stiger', 'Ord studsar', 'Ordvåg', 'Ord roterar'],
  th: ['เฟดคำ', 'คำโผล่', 'คำลอยขึ้น', 'คำเด้ง', 'คลื่นคำ', 'คำหมุน'],
  tr: ['Kelime solması', 'Kelime belirmesi', 'Kelime yükselişi', 'Kelime zıplaması', 'Kelime dalgası', 'Kelime dönüşü'],
  uk: ['Фейд слів', 'Стрибок слова', 'Слова підіймаються', 'Слово відскакує', 'Хвиля слів', 'Слово обертається'],
  vi: ['Từ hiện dần', 'Từ bật ra', 'Từ trồi lên', 'Từ nảy', 'Từ gợn sóng', 'Từ xoay'],
  'zh-Hans': ['字词淡入', '字词弹出', '字词上升', '字词弹跳', '字词波浪', '字词旋转'],
  'zh-Hant': ['字詞淡入', '字詞彈出', '字詞上升', '字詞彈跳', '字詞波浪', '字詞旋轉']
}

let added = 0
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const locale = file.replace(/\.json$/, '')
  const raw = fs.readFileSync(path.join(dir, file), 'utf8')
  const obj = JSON.parse(raw)
  const missing = KEYS.filter((k) => !(k in obj))
  if (!missing.length) continue
  const t = ADD[locale]
  if (!t) {
    console.error(`NO TRANSLATION for ${locale}`)
    process.exit(1)
  }
  KEYS.forEach((k, i) => {
    if (!(k in obj)) obj[k] = t[i]
  })
  const pretty = raw.includes('\n')
  fs.writeFileSync(path.join(dir, file), pretty ? JSON.stringify(obj, null, 2) + '\n' : JSON.stringify(obj))
  added++
  console.log(`${locale}: +${missing.length}`)
}
console.log(`done — ${added} file(s) touched`)
