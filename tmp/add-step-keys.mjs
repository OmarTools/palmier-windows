// One-shot: add the stepper aria-label keys to every catalog, keeping each file's
// existing formatting (compact single-line vs pretty).
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = path.resolve(here, '..', 'src', 'renderer', 'i18n', 'catalogs')

const ADD = {
  ar: ['زيادة', 'إنقاص'],
  bn: ['বাড়ান', 'কমান'],
  cs: ['Zvýšit', 'Snížit'],
  da: ['Forøg', 'Formindsk'],
  de: ['Erhöhen', 'Verringern'],
  es: ['Aumentar', 'Disminuir'],
  fi: ['Kasvata', 'Pienennä'],
  fr: ['Augmenter', 'Diminuer'],
  he: ['הגדיל', 'הקטן'],
  hi: ['बढ़ाएँ', 'घटाएँ'],
  id: ['Tingkatkan', 'Kurangi'],
  it: ['Aumenta', 'Diminuisci'],
  ja: ['増やす', '減らす'],
  ko: ['늘리기', '줄이기'],
  nb: ['Øk', 'Reduser'],
  nl: ['Verhogen', 'Verlagen'],
  pl: ['Zwiększ', 'Zmniejsz'],
  'pt-BR': ['Aumentar', 'Diminuir'],
  'pt-PT': ['Aumentar', 'Diminuir'],
  ru: ['Увеличить', 'Уменьшить'],
  sv: ['Öka', 'Minska'],
  th: ['เพิ่ม', 'ลด'],
  tr: ['Artır', 'Azalt'],
  uk: ['Збільшити', 'Зменшити'],
  vi: ['Tăng', 'Giảm'],
  'zh-Hans': ['增加', '减少'],
  'zh-Hant': ['增加', '減少']
}

let added = 0
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const locale = file.replace(/\.json$/, '')
  const raw = fs.readFileSync(path.join(dir, file), 'utf8')
  const obj = JSON.parse(raw)
  if (!('Increase' in obj) || !('Decrease' in obj)) {
    const t = ADD[locale]
    if (!t) {
      console.error(`NO TRANSLATION for ${locale}`)
      process.exit(1)
    }
    obj['Increase'] = t[0]
    obj['Decrease'] = t[1]
    const pretty = raw.includes('\n')
    fs.writeFileSync(path.join(dir, file), pretty ? JSON.stringify(obj, null, 2) + '\n' : JSON.stringify(obj))
    added++
    console.log(`${locale}: +2`)
  }
}
console.log(`done — ${added} file(s) touched`)
