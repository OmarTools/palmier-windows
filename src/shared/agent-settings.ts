/** Provider enums shared by the settings store (main) and the settings UI. */
export type AgentProvider = 'anthropic' | 'openai'
export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high'

/**
 * The port's model catalog — the Settings ▸ Agent datalist and the agent panel's
 * in-panel Model picker both offer it. It stands where the original's
 * `AgentModel.allCases` lives (`AgentClientTypes.swift`), but with real API model
 * IDs instead of the original's hosted-only enum values: this build routes every
 * request through the user's own key/base URL, so a listed model must actually
 * resolve against a live API.
 *
 * Keys are per provider — picking a model from the other provider's list implies
 * switching `provider` alongside it, exactly like the original's model → provider
 * mapping in `AgentPanelView.modelPicker`.
 */
export const KNOWN_MODELS: Record<AgentProvider, string[]> = {
  anthropic: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'],
  openai: ['gpt-4o', 'gpt-4o-mini', 'o3', 'o4-mini', 'llama3.1', 'qwen2.5-coder']
}

/**
 * The effort ladder the settings form and the in-panel picker offer. The original's
 * `AgentReasoningEffort` has seven cases gated per provider (`supportedReasoningEfforts`);
 * the port keeps the one ladder the settings pane already ships for both providers,
 * with `"medium"` meaning "not sent" (`agent/client.ts`).
 */
export const EFFORTS: ReasoningEffort[] = ['minimal', 'low', 'medium', 'high']
