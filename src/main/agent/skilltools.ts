/**
 * In-app agent skill tools — the port of `ToolExecutor+Skills.swift` and the two
 * in-app-only entries in `ToolDefinitions.swift`.
 *
 * `read_skill` / `manage_skills` exist ONLY in the in-app agent's tool list,
 * exactly like the original's `AgentTool.inAppAgent = all + [readSkill,
 * manageSkills]`: the MCP server keeps its 50-tool surface unchanged. Validation,
 * error strings, and the JSON receipts mirror the Swift implementation.
 */
import { ok, err, type ToolOutput } from '../mcp/helpers'
import type { ToolDef } from '../mcp/tools'
import {
  SkillFrontmatter, suggestedSkillID, SKILL_LIMITS, skillStore,
  type Skill, type SkillStore
} from '../skills'

export const SKILL_TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: 'read_skill',
    description:
      "Load the full instructions for one of the skills listed under # Skills in your system prompt. Call this before starting a task that matches a skill's description, then follow the returned procedure. Pass the id exactly as listed.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The skill id, exactly as listed under # Skills.' }
      },
      required: ['id']
    }
  },
  {
    name: 'manage_skills',
    description:
      "Create, update, or permanently remove reusable skills for the in-app assistant. Set `action` to: `create` with name, description, and complete Markdown instructions; `update` with an exact skill id and at least one field to replace; or `remove` with an exact skill id. Updates are partial patches, but `instructions`, when present, replaces the complete Markdown body, so call read_skill first when preserving existing instructions. Use remove only when the user explicitly asks to delete that skill. The app generates and returns a stable id for created skills.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'remove'], description: 'Skill operation.' },
        id: { type: 'string', description: 'Update/remove only. Exact skill id listed under # Skills.' },
        name: {
          type: 'string',
          maxLength: SKILL_LIMITS.maximumNameLength,
          description: 'Create/update. Concise skill display name on one line.'
        },
        description: {
          type: 'string',
          maxLength: SKILL_LIMITS.maximumDescriptionLength,
          description: 'Create/update. One-line trigger description explaining when the assistant should use the skill.'
        },
        instructions: {
          type: 'string',
          maxLength: SKILL_LIMITS.maximumInstructionsLength,
          description: 'Create/update. Complete replacement Markdown instructions without YAML frontmatter.'
        }
      },
      required: ['action']
    }
  }
]

export function isSkillTool(name: string): boolean {
  return name === 'read_skill' || name === 'manage_skills'
}

// ---------------------------------------------------------------------------
// ToolExecutor+Skills.swift
// ---------------------------------------------------------------------------

type Args = Record<string, unknown>

/** `validateUnknownKeys` — same message shape as the Swift helper. */
function validateUnknownKeys(entry: Args, allowed: string[], path: string): ToolOutput | null {
  const unknown = Object.keys(entry).filter((k) => !allowed.includes(k))
  if (!unknown.length) return null
  const allowedFields = allowed.length ? [...allowed].sort().join(', ') : 'none'
  return err(`${path}: unknown field(s) '${[...unknown].sort().join("', '")}'. Allowed: ${allowedFields}.`)
}

/** `optionalSkillText` / `requiredSkillText`. */
function skillText(
  args: Args,
  key: string,
  path: string,
  maximumLength: number,
  singleLine: boolean
): { value?: string; error?: ToolOutput } {
  if (!(key in args)) return {}
  const raw = args[key]
  if (typeof raw !== 'string') return { error: err(`${path}.${key}: expected string`) }
  const value = raw.trim()
  if (!value) return { error: err(`${path}.${key}: expected non-empty string`) }
  if (value.length > maximumLength) {
    return { error: err(`${path}.${key}: maximum length is ${maximumLength} characters`) }
  }
  if (singleLine && /[\r\n]/.test(value)) return { error: err(`${path}.${key}: expected one line`) }
  return { value }
}

function skillReceipt(status: string, skill: Skill, changed?: string[]): ToolOutput {
  const payload: Record<string, unknown> = {
    status,
    skill: { id: skill.id, name: skill.name, description: skill.description }
  }
  if (changed) payload['changed'] = changed
  return ok(payload)
}

function readSkill(args: Args, store: SkillStore): ToolOutput {
  const id = args['id']
  if (typeof id !== 'string' || !id) return err("read_skill requires an 'id'.")
  const body = store.body(id)
  if (body === undefined) return err(`Unknown skill: ${id}`)
  // The original returns the raw Markdown body as the tool result text.
  return { text: body }
}

function manageSkills(args: Args, store: SkillStore): ToolOutput {
  const action = args['action']
  if (typeof action !== 'string' || !action) {
    return err('manage_skills.action: expected one of: create, update, remove')
  }
  switch (action) {
    case 'create':
      return createSkill(args, store)
    case 'update':
      return updateSkillAction(args, store)
    case 'remove':
      return removeSkillAction(args, store)
    default:
      return err(`Unknown skill action '${action}'. Expected one of: create, update, remove.`)
  }
}

function createSkill(args: Args, store: SkillStore): ToolOutput {
  const unknown = validateUnknownKeys(args, ['action', 'name', 'description', 'instructions'], 'manage_skills')
  if (unknown) return unknown
  const name = skillText(args, 'name', 'manage_skills', SKILL_LIMITS.maximumNameLength, true)
  if (name.error) return name.error
  const description = skillText(args, 'description', 'manage_skills', SKILL_LIMITS.maximumDescriptionLength, true)
  if (description.error) return description.error
  const instructions = skillText(args, 'instructions', 'manage_skills', SKILL_LIMITS.maximumInstructionsLength, false)
  if (instructions.error) return instructions.error
  if (!name.value) return err('manage_skills.name: expected non-empty string')
  if (!description.value) return err('manage_skills.description: expected non-empty string')
  if (!instructions.value) return err('manage_skills.instructions: expected non-empty string')

  const id = suggestedSkillID(name.value)
  const existing = store.byId(id)
  if (existing) {
    const identical =
      existing.name === name.value &&
      existing.description === description.value &&
      store.body(id) === instructions.value
    if (!identical) {
      return err(`A skill with id '${id}' already exists. Use manage_skills with action='update'.`)
    }
    return skillReceipt('unchanged', existing)
  }

  const raw = SkillFrontmatter.contents(name.value, description.value, instructions.value)
  let createdID: string | null
  try {
    createdID = store.createSkill(raw, id)
  } catch {
    createdID = null
  }
  const created = createdID ? store.byId(createdID) : undefined
  if (!createdID || !created) return err(`Could not create skill '${name.value}'.`)
  return skillReceipt('created', created)
}

function updateSkillAction(args: Args, store: SkillStore): ToolOutput {
  const unknown = validateUnknownKeys(args, ['action', 'id', 'name', 'description', 'instructions'], 'manage_skills')
  if (unknown) return unknown
  const id = args['id']
  if (typeof id !== 'string' || !id) return err('manage_skills.id: expected non-empty string for update')
  const name = skillText(args, 'name', 'manage_skills', SKILL_LIMITS.maximumNameLength, true)
  if (name.error) return name.error
  const description = skillText(args, 'description', 'manage_skills', SKILL_LIMITS.maximumDescriptionLength, true)
  if (description.error) return description.error
  const instructions = skillText(args, 'instructions', 'manage_skills', SKILL_LIMITS.maximumInstructionsLength, false)
  if (instructions.error) return instructions.error
  if (name.value === undefined && description.value === undefined && instructions.value === undefined) {
    return err('manage_skills update requires at least one of: name, description, instructions.')
  }
  const skill = store.byId(id)
  if (!skill) return err(`Unknown skill: ${id}`)

  const changed: string[] = []
  if (name.value !== undefined && name.value !== skill.name) changed.push('name')
  if (description.value !== undefined && description.value !== skill.description) changed.push('description')
  if (instructions.value !== undefined && instructions.value !== store.body(id)) changed.push('instructions')
  if (!changed.length) return skillReceipt('unchanged', skill)

  const result = store.update(skill, {
    name: name.value,
    description: description.value,
    instructions: instructions.value
  })
  if (result === 'failed') return err(`Could not update skill '${id}'.`)
  const saved = store.byId(id)
  if (!saved) return err(`Could not update skill '${id}'.`)
  return result === 'updated' ? skillReceipt('updated', saved, changed) : skillReceipt('unchanged', saved)
}

function removeSkillAction(args: Args, store: SkillStore): ToolOutput {
  const unknown = validateUnknownKeys(args, ['action', 'id'], 'manage_skills')
  if (unknown) return unknown
  const id = args['id']
  if (typeof id !== 'string' || !id) return err('manage_skills.id: expected non-empty string for remove')
  const skill = store.byId(id)
  if (!skill) return err(`Unknown skill: ${id}`)
  if (!store.delete(skill)) return err(`Could not remove skill '${id}'.`)
  return ok({ status: 'removed', id: skill.id, name: skill.name })
}

/** The agent-loop entry point (MCP never routes here — these tools are in-app only). */
export function executeSkillTool(name: string, args: Args, store: SkillStore = skillStore): ToolOutput {
  if (name === 'read_skill') return readSkill(args, store)
  if (name === 'manage_skills') return manageSkills(args, store)
  return err(`Unknown skill tool: ${name}`)
}
