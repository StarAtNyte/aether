/**
 * The models a visitor may pick on the deployment's own key: `GET /api/health` lists them and `POST /api/llm` accepts
 * no other. Free of imports, so the health probe stays a cheap cold start.
 */
export interface HostedModel {
  id: string;
  label: string;
}

/** Used when the request names no model, or one that is not offered. */
export const HOSTED_DEFAULT_MODEL = 'claude-sonnet-5-5';

export const HOSTED_MODELS: readonly HostedModel[] = Object.freeze([
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
]);

/** The offered model `id` names, else the default. */
export function hostedModel(id: string | undefined): string {
  return HOSTED_MODELS.some((m) => m.id === id) ? (id as string) : HOSTED_DEFAULT_MODEL;
}
