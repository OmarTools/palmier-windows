#!/usr/bin/env node
/**
 * Generate `src/renderer/i18n/catalogs/<id>.json` from the original GPL-3.0
 * Palmier Pro's localization files (`Sources/PalmierPro/Resources/Localization/
 * <id>.lproj/Localizable.strings`).
 *
 * The original's keys ARE the English source strings (genstrings style:
 * `"Language" = "Sprache";`), so each catalog is a flat `key → translation` map
 * and the en catalog is deliberately not emitted — the keys already are English.
 *
 * Usage:
 *   node scripts/build-catalogs.mjs [path-to-Localization]
 *   PALMIER_LOCALIZATION=<path> node scripts/build-catalogs.mjs
 *
 * Output is sorted-key JSON (stable diffs) written into
 * `src/renderer/i18n/catalogs/`, where the renderer lazy-loads exactly one file
 * per window load (`import.meta.glob` in `src/renderer/i18n/index.ts`).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.resolve(HERE, '../src/renderer/i18n/catalogs')
const DEFAULT_SRC =
  'C:/Users/aottw/Downloads/palmier-pro-main/palmier-pro-main/Sources/PalmierPro/Resources/Localization'

const srcDir = path.resolve(process.argv[2] || process.env.PALMIER_LOCALIZATION || DEFAULT_SRC)
if (!fs.existsSync(srcDir)) {
  console.error(`[i18n] localization source not found: ${srcDir}`)
  console.error('[i18n] pass the path as argv[1] or set PALMIER_LOCALIZATION')
  process.exit(1)
}

/** Decode the `.strings` escape forms (`\"`, `\\`, `\n`, `\Uxxxx`) into real text. */
function decode(v) {
  const parts = []
  const re = /\\(U[0-9a-fA-F]{4}|u[0-9a-fA-F]{4}|.)/g
  let m
  let last = 0
  while ((m = re.exec(v))) {
    parts.push(v.slice(last, m.index))
    last = re.lastIndex
    const esc = m[1]
    if (esc[0] === 'U' || esc[0] === 'u') parts.push(parseInt(esc.slice(1), 16))
    else if (esc === 'n') parts.push('\n')
    else if (esc === 't') parts.push('\t')
    else if (esc === 'r') parts.push('\r')
    else parts.push(esc)
  }
  parts.push(v.slice(last))
  // Join code units, pairing a high surrogate with a following low one so astral
  // characters survive as one code point.
  let out = ''
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (typeof p === 'number') {
      const next = parts[i + 1]
      if (p >= 0xd800 && p <= 0xdbff && typeof next === 'number' && next >= 0xdc00 && next <= 0xdfff) {
        out += String.fromCodePoint(0x10000 + ((p - 0xd800) << 10) + (next - 0xdc00))
        i++
        continue
      }
      out += String.fromCodePoint(p)
    } else {
      out += p
    }
  }
  return out
}

/** Parse a `.strings` file: `/* comments *\/` stripped, then `"k" = "v";` pairs. */
function parseStrings(text) {
  const stripped = text.replace(/^﻿/, '').replace(/\/\*[\s\S]*?\*\//g, '')
  const out = {}
  const re = /"((?:\\.|[^"\\])*)"\s*=\s*"((?:\\.|[^"\\])*)"\s*;/g
  let m
  while ((m = re.exec(stripped))) {
    out[decode(m[1])] = decode(m[2])
  }
  return out
}

const lprojs = fs
  .readdirSync(srcDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name.endsWith('.lproj'))
  .map((d) => d.name)
  .sort()

if (lprojs.length === 0) {
  console.error(`[i18n] no .lproj folders under ${srcDir}`)
  process.exit(1)
}

fs.mkdirSync(OUT_DIR, { recursive: true })

const counts = new Map()
for (const lproj of lprojs) {
  const id = lproj.slice(0, -'.lproj'.length)
  const file = path.join(srcDir, lproj, 'Localizable.strings')
  if (!fs.existsSync(file)) {
    console.warn(`[i18n] ${lproj}: no Localizable.strings — skipped`)
    continue
  }
  if (id === 'en') {
    // The keys already are the English text; `t()` falls back to them.
    const en = parseStrings(fs.readFileSync(file, 'utf8'))
    counts.set(id, Object.keys(en).length)
    continue
  }
  const map = parseStrings(fs.readFileSync(file, 'utf8'))
  const sorted = Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  fs.writeFileSync(path.join(OUT_DIR, `${id}.json`), JSON.stringify(sorted) + '\n', 'utf8')
  counts.set(id, Object.keys(map).length)
}

// Every translation should carry the same key set as en; deviance is worth a
// look but never fatal (a short file still translates whatever it does cover).
const enCount = counts.get('en') ?? 0
const outIds = [...counts.keys()].filter((id) => id !== 'en').sort()
console.log(`[i18n] ${outIds.length} catalogs written to ${OUT_DIR}`)
for (const id of outIds) {
  const n = counts.get(id)
  const flag = n === enCount ? '' : `   (${n} of ${enCount} en keys)`
  console.log(`  ${id}: ${n}${flag}`)
}
if (enCount === 0) console.warn('[i18n] en catalog parsed to 0 keys — check the source path')
