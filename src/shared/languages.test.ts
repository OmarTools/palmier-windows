import { describe, expect, it } from 'vitest'
import {
  LANGUAGES,
  SYSTEM_LANGUAGE,
  isLanguageId,
  isLanguageSelection,
  resolveLanguage
} from './languages'

describe('language list', () => {
  it('is the original\'s 28 .lproj identifiers, sorted like the source tree', () => {
    // 27 translations + en — `Resources/Localization/*.lproj`.
    expect(LANGUAGES).toHaveLength(28)
    expect(LANGUAGES).toContain('en')
    expect(LANGUAGES).toContain('zh-Hans')
    expect(LANGUAGES).toContain('pt-BR')
    expect([...LANGUAGES].sort()).toEqual([...LANGUAGES])
  })

  it('validates ids and selections', () => {
    expect(isLanguageId('de')).toBe(true)
    expect(isLanguageId('DE')).toBe(false)
    expect(isLanguageId(SYSTEM_LANGUAGE)).toBe(false)
    expect(isLanguageId(42)).toBe(false)
    expect(isLanguageSelection('system')).toBe(true)
    expect(isLanguageSelection('xx')).toBe(false)
  })
})

describe('resolveLanguage', () => {
  it('uses an explicit valid selection regardless of the system locale', () => {
    expect(resolveLanguage('ja', 'de-DE')).toBe('ja')
    expect(resolveLanguage('en', 'zh-TW')).toBe('en')
    expect(resolveLanguage(SYSTEM_LANGUAGE, 'de-DE')).toBe('de')
  })

  it('falls back to the system locale for an unknown selection', () => {
    expect(resolveLanguage('klingon', 'de-AT')).toBe('de')
    expect(resolveLanguage(null, 'fr-CA')).toBe('fr')
    expect(resolveLanguage('', undefined)).toBe('en')
  })

  it('matches exact tags, then strips region subtags', () => {
    expect(resolveLanguage('system', 'de')).toBe('de')
    expect(resolveLanguage('system', 'pt-PT')).toBe('pt-PT')
    expect(resolveLanguage('system', 'pt-BR')).toBe('pt-BR')
    expect(resolveLanguage('system', 'de-AT')).toBe('de')
    expect(resolveLanguage('system', 'nb-NO')).toBe('nb')
    expect(resolveLanguage('system', 'he-IL')).toBe('he')
    expect(resolveLanguage('system', 'en_US')).toBe('en')
  })

  it('splits Chinese by written script', () => {
    expect(resolveLanguage('system', 'zh-CN')).toBe('zh-Hans')
    expect(resolveLanguage('system', 'zh')).toBe('zh-Hans')
    expect(resolveLanguage('system', 'zh-TW')).toBe('zh-Hant')
    expect(resolveLanguage('system', 'zh-HK')).toBe('zh-Hant')
    expect(resolveLanguage('system', 'zh-Hant-TW')).toBe('zh-Hant')
    expect(resolveLanguage('system', 'zh-Hans-SG')).toBe('zh-Hans')
  })

  it('handles bare tags whose shipped ids differ, and legacy spellings', () => {
    expect(resolveLanguage('system', 'pt')).toBe('pt-BR')
    expect(resolveLanguage('system', 'no')).toBe('nb')
    expect(resolveLanguage('system', 'no-NO')).toBe('nb')
    expect(resolveLanguage('system', 'iw')).toBe('he')
    expect(resolveLanguage('system', 'in')).toBe('id')
  })

  it('falls back to English for locales with no shipped localization', () => {
    expect(resolveLanguage('system', 'sw-KE')).toBe('en')
    expect(resolveLanguage('system', '')).toBe('en')
    expect(resolveLanguage('system', null)).toBe('en')
  })
})
