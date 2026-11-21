/**
 * Unit tests for the in-app agent skill tools (`read_skill` / `manage_skills`)
 * — receipts, validation strings, and the store round-trip.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { SkillStore } from '../skills'
import { executeSkillTool, isSkillTool, SKILL_TOOL_DEFINITIONS } from './skilltools'

let tmpDir: string
let store: SkillStore

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palmier-skilltools-test-'))
  store = new SkillStore(tmpDir)
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

const parse = (out: { text: string }): Record<string, any> => JSON.parse(out.text)

describe('tool definitions', () => {
  it('are the two in-app-only tools with exact names and required action', () => {
    expect(SKILL_TOOL_DEFINITIONS.map((t) => t.name)).toEqual(['read_skill', 'manage_skills'])
    expect(isSkillTool('read_skill')).toBe(true)
    expect(isSkillTool('manage_skills')).toBe(true)
    expect(isSkillTool('get_timeline')).toBe(false)
    const manage = SKILL_TOOL_DEFINITIONS[1]
    expect(manage.inputSchema.required).toEqual(['action'])
    expect((manage.inputSchema.properties as any).action.enum).toEqual(['create', 'update', 'remove'])
  })
})

describe('read_skill', () => {
  it('returns the raw body and errors on missing/unknown ids', () => {
    store.createSkill('---\nname: A\ndescription: B\n---\n\nThe body.', 'a')
    expect(executeSkillTool('read_skill', { id: 'a' }, store).text).toBe('The body.')
    expect(executeSkillTool('read_skill', {}, store)).toEqual({ text: "read_skill requires an 'id'.", isError: true })
    expect(executeSkillTool('read_skill', { id: 'nope' }, store)).toEqual({ text: 'Unknown skill: nope', isError: true })
  })
})

describe('manage_skills create', () => {
  it('creates and returns a receipt with the generated id', () => {
    const out = executeSkillTool(
      'manage_skills',
      { action: 'create', name: 'My Skill', description: 'When to use', instructions: 'Steps.' },
      store
    )
    const receipt = parse(out)
    expect(receipt.status).toBe('created')
    expect(receipt.skill.id).toBe('my-skill')
    expect(receipt.skill.name).toBe('My Skill')
    expect(store.body('my-skill')).toBe('Steps.')
  })

  it('is idempotent for identical content and rejects a collision', () => {
    const args = { action: 'create', name: 'Exact', description: 'D', instructions: 'I' }
    expect(parse(executeSkillTool('manage_skills', args, store)).status).toBe('created')
    expect(parse(executeSkillTool('manage_skills', args, store)).status).toBe('unchanged')
    const collide = executeSkillTool(
      'manage_skills',
      { action: 'create', name: 'Exact', description: 'Different', instructions: 'I' },
      store
    )
    expect(collide.isError).toBe(true)
    expect(collide.text).toContain("already exists")
  })

  it('validates unknown keys, lengths, and single-line fields', () => {
    const unknown = executeSkillTool('manage_skills', { action: 'create', name: 'A', description: 'B', instructions: 'C', bogus: 1 }, store)
    expect(unknown.text).toContain("unknown field(s) 'bogus'")
    const newline = executeSkillTool('manage_skills', { action: 'create', name: 'A\nB', description: 'D', instructions: 'I' }, store)
    expect(newline.text).toBe('manage_skills.name: expected one line')
    const long = executeSkillTool(
      'manage_skills',
      { action: 'create', name: 'A', description: 'x'.repeat(501), instructions: 'I' },
      store
    )
    expect(long.text).toContain('maximum length is 500 characters')
    const missing = executeSkillTool('manage_skills', { action: 'create', name: 'A', description: 'B' }, store)
    expect(missing.text).toBe('manage_skills.instructions: expected non-empty string')
    const badAction = executeSkillTool('manage_skills', { action: 'frobnicate' }, store)
    expect(badAction.text).toBe("Unknown skill action 'frobnicate'. Expected one of: create, update, remove.")
  })
})

describe('manage_skills update / remove', () => {
  beforeEach(() => {
    store.createSkill('---\nname: Alpha\ndescription: First\n---\n\nOriginal body.', 'alpha')
  })

  it('patches only the provided fields and reports what changed', () => {
    const out = executeSkillTool('manage_skills', { action: 'update', id: 'alpha', name: 'Beta' }, store)
    expect(parse(out)).toEqual({
      status: 'updated',
      skill: { id: 'alpha', name: 'Beta', description: 'First' },
      changed: ['name']
    })
    expect(store.body('alpha')).toBe('Original body.')
  })

  it('reports unchanged for no-op and unknown ids', () => {
    expect(parse(executeSkillTool('manage_skills', { action: 'update', id: 'alpha', name: 'Alpha' }, store)).status).toBe('unchanged')
    const noFields = executeSkillTool('manage_skills', { action: 'update', id: 'alpha' }, store)
    expect(noFields.text).toBe('manage_skills update requires at least one of: name, description, instructions.')
    const unknown = executeSkillTool('manage_skills', { action: 'update', id: 'ghost', name: 'X' }, store)
    expect(unknown.text).toBe('Unknown skill: ghost')
  })

  it('replaces the complete body when instructions is present', () => {
    executeSkillTool('manage_skills', { action: 'update', id: 'alpha', instructions: 'New body.' }, store)
    expect(store.body('alpha')).toBe('New body.')
  })

  it('remove deletes the skill and returns the removed receipt', () => {
    const out = executeSkillTool('manage_skills', { action: 'remove', id: 'alpha' }, store)
    expect(parse(out)).toEqual({ status: 'removed', id: 'alpha', name: 'Alpha' })
    expect(store.byId('alpha')).toBeUndefined()
    expect(executeSkillTool('manage_skills', { action: 'remove', id: 'alpha' }, store).text).toBe('Unknown skill: alpha')
  })

  it('rejects unknown keys and missing ids per action', () => {
    expect(executeSkillTool('manage_skills', { action: 'remove', id: 'alpha', extra: true }, store).text).toContain("unknown field(s) 'extra'")
    expect(executeSkillTool('manage_skills', { action: 'remove' }, store).text).toBe('manage_skills.id: expected non-empty string for remove')
    expect(executeSkillTool('manage_skills', { action: 'update' }, store).text).toBe('manage_skills.id: expected non-empty string for update')
  })
})
