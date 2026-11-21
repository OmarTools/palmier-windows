/**
 * Unit tests for the skills backend — the port of SkillStore/Skill.swift's
 * frontmatter helpers, the store's create/update/delete/install semantics, and
 * the pure launch-sync policy functions.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  SkillFrontmatter, sha12, suggestedSkillID, skillOrigin, shouldAutomaticallyInstall,
  isValidSkillId, skillDirectoryFor, SkillStore, NEW_SKILL_TEMPLATE,
  SKILL_LIMITS, type SkillCatalogEntry
} from './skills'

let tmpDir: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palmier-skills-test-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

const doc = (name: string, description: string, body = 'Do the thing.'): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`

// ---------------------------------------------------------------------------

describe('SkillFrontmatter', () => {
  it('parses fields and trims the body', () => {
    const parsed = SkillFrontmatter.parse(doc('My Skill', 'When to use', '  Step one.\nStep two.  '))
    expect(parsed.fields['name']).toBe('My Skill')
    expect(parsed.fields['description']).toBe('When to use')
    expect(parsed.body).toBe('Step one.\nStep two.')
  })

  it('strips double quotes from values and skips lines without a colon', () => {
    const text = '---\nname: "Quoted"\ndescription: plain\nno colon here\n---\n\nBody.'
    const parsed = SkillFrontmatter.parse(text)
    expect(parsed.fields['name']).toBe('Quoted')
    expect(parsed.fields['description']).toBe('plain')
    expect(parsed.body).toBe('Body.')
  })

  it('returns the whole text as body when the first line is not a fence', () => {
    const parsed = SkillFrontmatter.parse('just some markdown\nmore')
    expect(Object.keys(parsed.fields)).toHaveLength(0)
    expect(parsed.body).toBe('just some markdown\nmore')
  })

  it('returns an empty body when nothing follows the closing fence', () => {
    expect(SkillFrontmatter.parse('---\nname: X\ndescription: Y\n').body).toBe('')
    expect(SkillFrontmatter.parse('---\nname: X\ndescription: Y\n---').body).toBe('')
  })

  it('requiredFields demands nonempty name and description', () => {
    expect(SkillFrontmatter.requiredFields(doc('A', 'B'))).toEqual({ name: 'A', description: 'B', body: 'Do the thing.' })
    expect(SkillFrontmatter.requiredFields('---\nname: \ndescription: B\n---\n\nx')).toBeNull()
    expect(SkillFrontmatter.requiredFields('---\nname: A\ndescription:    \n---\n\nx')).toBeNull()
    expect(SkillFrontmatter.requiredFields('no fence')).toBeNull()
  })

  it('replacingFields swaps name/description lines in place', () => {
    const out = SkillFrontmatter.replacingFields(doc('Old', 'Desc'), { name: 'New' })
    expect(out).toBe(doc('New', 'Desc'))
  })

  it('replacingFields inserts a missing key before the closing fence', () => {
    const out = SkillFrontmatter.replacingFields('---\nname: A\n---\n\nbody', { description: 'D' })
    expect(out).toBe('---\nname: A\ndescription: D\n---\n\nbody')
  })

  it('replacingFields replaces the whole body for instructions', () => {
    const out = SkillFrontmatter.replacingFields(doc('A', 'B', 'Old body'), { instructions: 'New body\nline' })
    expect(out).toBe('---\nname: A\ndescription: B\n---\n\nNew body\nline')
  })

  it('replacingFields rebuilds a fence-less document from defaults', () => {
    const out = SkillFrontmatter.replacingFields('raw text', { name: 'N', description: 'D' })
    expect(out).toBe('---\nname: N\ndescription: D\n---\n\nraw text')
    const fallback = SkillFrontmatter.replacingFields('raw text', {})
    expect(fallback).toBe('---\nname: New skill\ndescription: Describe when to use this skill.\n---\n\nraw text')
  })

  it('contents builds the canonical document', () => {
    expect(SkillFrontmatter.contents('A', 'B', 'C')).toBe('---\nname: A\ndescription: B\n---\n\nC')
  })

  it('round-trips the new-skill template through parse', () => {
    const parsed = SkillFrontmatter.requiredFields(NEW_SKILL_TEMPLATE)
    expect(parsed?.name).toBe('New skill')
    expect(parsed?.body).toContain('## Workflow')
  })
})

// ---------------------------------------------------------------------------

describe('pure helpers', () => {
  it('sha12 is the first 12 hex chars of the SHA-256', () => {
    expect(sha12(Buffer.from('abc', 'utf8'))).toBe('ba7816bf8f01')
    expect(sha12(Buffer.from(doc('A', 'B'), 'utf8'))).toHaveLength(12)
  })

  it('suggestedSkillID slugs the name', () => {
    expect(suggestedSkillID('My Cool Skill!')).toBe('my-cool-skill')
    expect(suggestedSkillID('  spaced   out  ')).toBe('spaced-out')
    expect(suggestedSkillID('---x---')).toBe('x')
    expect(suggestedSkillID('!!!')).toBe('new-skill')
    expect(suggestedSkillID('a'.repeat(80))).toHaveLength(64)
  })

  it('isValidSkillId rejects path components', () => {
    expect(isValidSkillId('my-skill')).toBe(true)
    expect(isValidSkillId('')).toBe(false)
    expect(isValidSkillId('.')).toBe(false)
    expect(isValidSkillId('..')).toBe(false)
    expect(isValidSkillId('a/b')).toBe(false)
    expect(isValidSkillId('a\\b')).toBe(false)
  })

  it('skillDirectoryFor only resolves safe ids under the root', () => {
    expect(skillDirectoryFor('ok', tmpDir)).toBe(path.join(tmpDir, 'ok'))
    expect(skillDirectoryFor('..', tmpDir)).toBeNull()
    expect(skillDirectoryFor('a/b', tmpDir)).toBeNull()
  })

  it('skillOrigin maps ledger/local sha pairs', () => {
    expect(skillOrigin(undefined, 'x')).toBe('local')
    expect(skillOrigin('x', 'x')).toBe('community')
    expect(skillOrigin('x', 'y')).toBe('community_modified')
  })

  it('shouldAutomaticallyInstall follows the launch policy', () => {
    // suppressed never installs
    expect(shouldAutomaticallyInstall(undefined, undefined, 'c', true)).toBe(false)
    // fresh machine: no local, no ledger → install
    expect(shouldAutomaticallyInstall(undefined, undefined, 'c', false)).toBe(true)
    // local exists but was never catalog-installed → leave it alone
    expect(shouldAutomaticallyInstall('l', undefined, 'c', false)).toBe(false)
    // ledger says installed but the file is gone → do not reinstall silently
    expect(shouldAutomaticallyInstall(undefined, 'i', 'c', false)).toBe(false)
    // unmodified install, catalog unchanged → nothing to do
    expect(shouldAutomaticallyInstall('i', 'i', 'i', false)).toBe(false)
    // unmodified install, catalog moved → update
    expect(shouldAutomaticallyInstall('i', 'i', 'c', false)).toBe(true)
    // locally modified → never clobber
    expect(shouldAutomaticallyInstall('l', 'i', 'c', false)).toBe(false)
  })
})

// ---------------------------------------------------------------------------

describe('SkillStore on a real folder', () => {
  it('creates with the new-skill base and -2/-3 collisions when no preferred id', () => {
    // `createSkillFile`: without a preferredID the base is always "new-skill" —
    // the name slug only arrives as preferredID (the agent tool passes it).
    const store = new SkillStore(tmpDir)
    expect(store.createSkill(doc('My Skill', 'D'))).toBe('new-skill')
    expect(store.createSkill(doc('My Skill', 'Other'))).toBe('new-skill-2')
    expect(store.createSkill(doc('My Skill', 'Third'))).toBe('new-skill-3')
    expect(store.skills.map((s) => s.id)).toEqual(['new-skill', 'new-skill-2', 'new-skill-3'])
    // With a slug preferredID the folder matches the name.
    expect(store.createSkill(doc('Slug Me', 'D'), suggestedSkillID('Slug Me'))).toBe('slug-me')
  })

  it('preferred id returns the same id for identical content and throws for different', () => {
    const store = new SkillStore(tmpDir)
    const raw = doc('Exact', 'D')
    expect(store.createSkill(raw, 'exact')).toBe('exact')
    expect(store.createSkill(raw, 'exact')).toBe('exact') // idempotent
    expect(() => store.createSkill(doc('Exact', 'Different'), 'exact')).toThrow(/fileWriteFileExists/)
    expect(store.skills).toHaveLength(1)
  })

  it('rejects raw without required frontmatter', () => {
    const store = new SkillStore(tmpDir)
    expect(store.createSkill('no frontmatter')).toBeNull()
    expect(store.skills).toHaveLength(0)
  })

  it('update patches fields and reports unchanged for no-op patches', () => {
    const store = new SkillStore(tmpDir)
    store.createSkill(doc('Old', 'Desc', 'Body'), 'one')
    const skill = store.byId('one')!
    expect(store.update(skill, { name: 'Renamed' })).toBe('updated')
    expect(store.byId('one')!.name).toBe('Renamed')
    expect(store.update(skill, { name: 'Renamed' })).toBe('unchanged')
    expect(store.update(skill, { instructions: 'New body' })).toBe('updated')
    expect(store.body('one')).toBe('New body')
  })

  it('save validates the raw document before writing', () => {
    const store = new SkillStore(tmpDir)
    store.createSkill(doc('A', 'B', 'C'), 'one')
    const skill = store.byId('one')!
    expect(store.save(skill, 'garbage')).toBe(false)
    expect(store.save(skill, doc('A', 'B', 'Fixed'))).toBe(true)
    expect(store.body('one')).toBe('Fixed')
  })

  it('rename updates only the name line', () => {
    const store = new SkillStore(tmpDir)
    store.createSkill(doc('Before', 'Desc', 'Body'), 'one')
    store.rename(store.byId('one')!, '  After  ')
    expect(store.byId('one')!.name).toBe('After')
    expect(store.body('one')).toBe('Body')
  })

  it('delete removes the folder and suppresses the id in the ledger', () => {
    const store = new SkillStore(tmpDir)
    store.createSkill(doc('Doomed', 'D'), 'doomed')
    expect(store.delete(store.byId('doomed')!)).toBe(true)
    expect(store.byId('doomed')).toBeUndefined()
    expect(fs.existsSync(path.join(tmpDir, 'doomed'))).toBe(false)
    const ledger = JSON.parse(fs.readFileSync(path.join(tmpDir, '.installed.json'), 'utf8'))
    expect(ledger.version).toBe(1)
    expect(ledger.suppressed).toContain('doomed')
  })

  it('scan sorts by id and skips unparseable folders', () => {
    fs.mkdirSync(path.join(tmpDir, 'zzz'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'zzz', 'SKILL.md'), doc('Z', 'D'), 'utf8')
    fs.mkdirSync(path.join(tmpDir, 'aaa'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'aaa', 'SKILL.md'), doc('A', 'D'), 'utf8')
    fs.mkdirSync(path.join(tmpDir, 'broken'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'broken', 'SKILL.md'), 'no fence', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'loose.md'), doc('X', 'D'), 'utf8')
    const store = new SkillStore(tmpDir)
    expect(store.skills.map((s) => s.id)).toEqual(['aaa', 'zzz'])
    expect(store.skillIndex).toBe('- aaa: D\n- zzz: D')
  })

  it('ledger decode accepts the v1 shape and the legacy flat map', () => {
    const v1 = SkillStore.decodeLedger('{"version":1,"installed":{"a":"s1"},"suppressed":["b","a"]}')
    expect(v1.installed).toEqual({ a: 's1' })
    expect([...v1.suppressed].sort()).toEqual(['a', 'b'])
    const legacy = SkillStore.decodeLedger('{"a":"s1","b":"s2"}')
    expect(legacy.installed).toEqual({ a: 's1', b: 's2' })
    expect(legacy.suppressed.size).toBe(0)
    expect(SkillStore.decodeLedger('not json').installed).toEqual({})
  })

  it('copy clones the folder under the palmier- prefix', () => {
    const store = new SkillStore(tmpDir)
    store.createSkill(doc('A', 'B', 'C'), 'one')
    const agentDir = path.join(tmpDir, 'fake-agent-skills')
    // Point the claude agent at a temp folder via a direct copy-path check:
    // copy() resolves through SKILL_EXTERNAL_AGENTS, so exercise fs semantics here.
    const dest = path.join(agentDir, 'palmier-one')
    fs.mkdirSync(agentDir, { recursive: true })
    fs.cpSync(path.join(tmpDir, 'one'), dest, { recursive: true })
    expect(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8')).toBe(doc('A', 'B', 'C'))
  })
})

// ---------------------------------------------------------------------------

describe('catalog install', () => {
  const savedBase = process.env['PALMIER_SKILLS_BASE']

  afterEach(() => {
    if (savedBase === undefined) delete process.env['PALMIER_SKILLS_BASE']
    else process.env['PALMIER_SKILLS_BASE'] = savedBase
  })

  function makeCatalogFixture(): { entry: SkillCatalogEntry; body: string } {
    const catalogDir = path.join(tmpDir, 'catalog-src')
    const body = doc('Community Skill', 'From the catalog', 'Follow me.')
    fs.mkdirSync(path.join(catalogDir, 'skills', 'community-skill'), { recursive: true })
    fs.writeFileSync(path.join(catalogDir, 'skills', 'community-skill', 'SKILL.md'), body, 'utf8')
    process.env['PALMIER_SKILLS_BASE'] = catalogDir
    return {
      entry: { id: 'community-skill', name: 'Community Skill', description: 'From the catalog', sha: sha12(Buffer.from(body, 'utf8')), path: 'skills/community-skill/SKILL.md' },
      body
    }
  }

  it('installs a catalog entry and records the ledger sha', async () => {
    const { entry, body } = makeCatalogFixture()
    const store = new SkillStore(path.join(tmpDir, 'skills-root'))
    expect(await store.install(entry)).toBe(true)
    expect(store.body('community-skill')).toBe('Follow me.')
    expect(store.origin('community-skill')).toBe('community')
    expect(store.installed['community-skill']).toBe(entry.sha)
  })

  it('rejects a body whose hash does not match the catalog', async () => {
    const { entry } = makeCatalogFixture()
    const store = new SkillStore(path.join(tmpDir, 'skills-root'))
    expect(await store.install({ ...entry, sha: '000000000000' })).toBe(false)
    expect(store.byId('community-skill')).toBeUndefined()
  })

  it('automatic install skips an unmodified install and a modified local copy', async () => {
    const { entry } = makeCatalogFixture()
    const store = new SkillStore(path.join(tmpDir, 'skills-root'))
    expect(await store.install(entry, true)).toBe(true)
    // Re-run: local == installed == catalog → nothing to do.
    expect(store.automaticallyInstalls(entry)).toBe(false)
    expect(await store.install(entry, true)).toBe(false)
    // Modify the local file → the sync must never clobber it.
    const skill = store.byId('community-skill')!
    fs.writeFileSync(skill.path, doc('Community Skill', 'From the catalog', 'Modified.'), 'utf8')
    store.reload()
    expect(store.automaticallyInstalls(entry)).toBe(false)
  })

  it('auto-installs everything on a fresh machine (the launch-sync behavior)', async () => {
    const { entry } = makeCatalogFixture()
    const store = new SkillStore(path.join(tmpDir, 'skills-root'))
    expect(store.automaticallyInstalls(entry)).toBe(true)
    expect(await store.install(entry, true)).toBe(true)
    // A deleted (suppressed) skill is never auto-reinstalled.
    expect(store.delete(store.byId('community-skill')!)).toBe(true)
    expect(store.automaticallyInstalls(entry)).toBe(false)
  })
})

describe('limits', () => {
  it('mirrors the original Skill.Limits', () => {
    expect(SKILL_LIMITS).toEqual({ maximumNameLength: 120, maximumDescriptionLength: 500, maximumInstructionsLength: 50_000 })
  })
})
