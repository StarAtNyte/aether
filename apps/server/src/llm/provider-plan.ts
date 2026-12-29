/**
 * Decide which upstream LLM provider (if any) the server uses.
 *
 * Pure function of the config so it is unit-testable without touching the
 * network or importing provider implementations.
 *
 * Cost policy: the server never spends owner-paid API keys unless
 * `AETHER_PROVIDER` explicitly names that provider. Without it the server is
 * in mock mode and visitors use the offline planner, their own local bridge
 * (Codex / Claude Code subscription) or their own key (called straight from the browser).
 */
import type { RoleModels, ServerConfig } from '../config';

/** Names of live API providers (paid keys). */
export type LiveProviderName = 'anthropic' | 'openai';
/** Names of headless CLI providers (the local machine's subscription login). */
export type HeadlessProviderName = 'codex' | 'claude-code';

/** Everything needed to construct the active provider. */
export type ActiveProviderPlan =
  | { kind: 'api'; name: LiveProviderName; apiKey: string; models: RoleModels; baseUrl?: string }
  | { kind: 'headless'; name: HeadlessProviderName; model?: string; effort: 'low' | 'medium' | 'high'; models: RoleModels };

/** Outcome of provider selection. */
export interface ProviderPlan {
  mode: 'live' | 'mock';
  active: ActiveProviderPlan | null;
  /** Live providers usable right now (in preference order). */
  available: string[];
}

/**
 * Select the provider per `AETHER_PROVIDER`:
 * - unset / `mock` → mock mode, even when keys are present;
 * - `codex` / `claude-code` → the headless CLI on this machine;
 * - `anthropic` / `openai` → that key if set, else the other key; no key → mock.
 */
export function planProviders(config: ServerConfig): ProviderPlan {
  if (config.provider === 'mock') return { mode: 'mock', active: null, available: [] };
  if (config.provider === 'codex' || config.provider === 'claude-code') {
    const label = config.headless.model ?? 'default';
    return {
      mode: 'live',
      active: { kind: 'headless', name: config.provider, ...(config.headless.model ? { model: config.headless.model } : {}), effort: config.headless.effort, models: { planner: label, coder: label, critic: label } },
      available: [config.provider],
    };
  }
  const order: LiveProviderName[] = config.provider === 'openai' ? ['openai', 'anthropic'] : ['anthropic', 'openai'];
  const available: LiveProviderName[] = [];
  for (const name of order) if (config.keys[name]) available.push(name);
  if (available.length === 0) return { mode: 'mock', active: null, available };
  const name = available[0] as LiveProviderName;
  const active: ActiveProviderPlan = { kind: 'api', name, apiKey: config.keys[name] as string, models: { ...config.models[name] } };
  const baseUrl = config.baseUrls[name];
  if (baseUrl !== undefined) active.baseUrl = baseUrl;
  return { mode: 'live', active, available };
}

/** A model clients may pick. */
export interface ModelChoice {
  id: string;
  label: string;
}

const CLAUDE_API_CHOICES: readonly ModelChoice[] = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
];
const CLAUDE_CLI_CHOICES: readonly ModelChoice[] = [
  { id: 'haiku', label: 'Haiku (fastest)' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'opus', label: 'Opus' },
  { id: 'fable', label: 'Fable (most capable)' },
];
const GPT_CHOICES: readonly ModelChoice[] = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
];

/**
 * Models clients may pick for `plan`: the configured ones, then the provider's shortlist.
 * A custom base URL may serve other models, so only the configured ones are offered there.
 */
export function modelChoices(plan: ActiveProviderPlan): ModelChoice[] {
  const custom = plan.kind === 'api' && plan.baseUrl !== undefined;
  const known = plan.name === 'anthropic' ? CLAUDE_API_CHOICES : plan.name === 'claude-code' ? CLAUDE_CLI_CHOICES : GPT_CHOICES;
  // A headless plan without a model carries the placeholder 'default'.
  const configured = plan.kind === 'headless' ? (plan.model ? [plan.model] : []) : Object.values(plan.models);
  const out = new Map<string, ModelChoice>();
  for (const id of configured) out.set(id, known.find((m) => m.id === id) ?? { id, label: id });
  if (!custom) for (const m of known) if (!out.has(m.id)) out.set(m.id, m);
  return [...out.values()];
}
