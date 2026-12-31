/**
 * `@aether/agent/blender` — Blender on this computer, through the local Aether
 * server (`/api/local/blender/*`): the wire contract, a client, the agent's
 * Blender tools and the runner that executes them. A separate entry so hosts
 * load it only when Blender is ready (it never reaches a first page load).
 *
 * Every action is planned first (nothing runs); a plan that runs Python
 * carries its exact code, which the host shows in a confirmation dialog. Only
 * the host's `confirm` callback can make a run carry `confirm: true`: the
 * model's tool inputs are strict and have no such field.
 */
import type { z } from 'zod';
import {
  BLENDER_MAX_GLB_BYTES,
  BLENDER_PLAN_ID_RE,
  BlenderInputs,
  BlenderPlanSchema,
  BlenderRunResultSchema,
  BlenderStatusSchema,
  type BlenderAction,
  type BlenderPlan,
  type BlenderPlanRequest,
  type BlenderRunResult,
  type BlenderStatus,
} from './bridge/blender-protocol';
import type { HostToolRunner, ToolDef } from './types';

export * from './bridge/blender-protocol';

/** Base path of the Blender routes on the local server. */
export const BLENDER_BASE = '/api/local/blender';
const OFFLINE = 'Blender is not available (the Aether server is not running on this computer)';

/**
 * A failed Blender request. `code` is the server's error code (`confirmation_required`, `blender_unavailable`, …),
 * `offline`, `aborted`, `timeout` or `invalid_response`. Self-contained (no bridge client), so this entry stays one
 * small chunk of its own.
 */
export class BlenderApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
  ) {
    super(message);
    this.name = 'BlenderApiError';
  }
}

function parse<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const r = schema.safeParse(body);
  if (!r.success) throw new BlenderApiError('invalid_response', `malformed ${what}`);
  return r.data;
}

async function errorOf(res: Response): Promise<BlenderApiError> {
  const body = (await res.json().catch(() => null)) as { error?: { code?: unknown; message?: unknown } } | null;
  const code = typeof body?.error?.code === 'string' ? body.error.code.slice(0, 40) : 'server';
  const message = typeof body?.error?.message === 'string' ? body.error.message.slice(0, 500) : `Blender request failed (${res.status})`;
  return new BlenderApiError(code, message, res.status);
}

/** Client of `/api/local/blender/*`. */
export interface BlenderApi {
  status(signal?: AbortSignal): Promise<BlenderStatus>;
  setEnabled(enabled: boolean): Promise<BlenderStatus>;
  /** Plan an action (nothing runs). */
  plan(request: BlenderPlanRequest, signal?: AbortSignal): Promise<BlenderPlan>;
  /** Run a plan; `confirm` only from the user's confirmation. */
  run(planId: string, confirm: boolean, signal?: AbortSignal): Promise<BlenderRunResult>;
  /** Run an export_glb plan: the GLB bytes. */
  runExport(planId: string, confirm: boolean, signal?: AbortSignal): Promise<Uint8Array>;
}

/** Create the Blender client (same origin by default). */
export function createBlenderApi(opts: { base?: string; fetch?: typeof fetch } = {}): BlenderApi {
  const base = (opts.base ?? BLENDER_BASE).replace(/\/+$/, '');
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const send = async (method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number, signal: AbortSignal | undefined, accept = 'application/json'): Promise<Response> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, { method, headers: { accept, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, signal: sig, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    } catch {
      if (signal?.aborted) throw new BlenderApiError('aborted', 'request aborted');
      if (timeout.aborted) throw new BlenderApiError('timeout', `Blender did not answer within ${Math.round(timeoutMs / 1000)} s`);
      throw new BlenderApiError('offline', OFFLINE);
    }
    if (!res.ok) throw await errorOf(res);
    return res;
  };
  const json = async (method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 15_000, signal?: AbortSignal): Promise<unknown> => (await send(method, path, body, timeoutMs, signal)).json().catch(() => undefined);
  const runBody = (planId: string, confirm: boolean): { planId: string; confirm?: true } => {
    if (!BLENDER_PLAN_ID_RE.test(planId)) throw new BlenderApiError('invalid_request', 'invalid plan id');
    return { planId, ...(confirm ? { confirm: true as const } : {}) };
  };
  return {
    async status(signal) {
      return parse(BlenderStatusSchema, await json('GET', '/status', undefined, 20_000, signal), 'Blender status');
    },
    async setEnabled(enabled) {
      return parse(BlenderStatusSchema, await json('POST', '/settings', { enabled }, 30_000), 'Blender status');
    },
    async plan(request, signal) {
      return parse(BlenderPlanSchema, await json('POST', '/plan', request, 15_000, signal), 'Blender plan');
    },
    async run(planId, confirm, signal) {
      return parse(BlenderRunResultSchema, await json('POST', '/run', runBody(planId, confirm), 15 * 60_000, signal), 'Blender result');
    },
    async runExport(planId, confirm, signal) {
      const res = await send('POST', '/run', runBody(planId, confirm), 15 * 60_000, signal, 'model/gltf-binary');
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > BLENDER_MAX_GLB_BYTES) throw new BlenderApiError('invalid_response', 'the exported model is empty or too large');
      return bytes;
    },
  };
}

/** What the host does around a Blender action. */
export interface BlenderHostDeps {
  api: BlenderApi;
  /**
   * Ask the user to allow a Python action, showing `code` exactly. Resolves true to run it. This is the only source of
   * the run's `confirm` flag.
   */
  confirm(request: { action: BlenderAction; code: string }): Promise<boolean>;
  /** Store exported GLB bytes as a user asset (the dropped-.glb path). */
  importGlb(bytes: Uint8Array, name: string): Promise<{ ok: true; id: string; summary: string } | { ok: false; error: string }>;
}

/** Outcome of one Blender action. */
export type BlenderActionOutcome =
  | { ok: true; text: string; image?: string; asset?: { id: string; summary: string } }
  | { ok: false; declined?: true; text: string };

/** Plan, confirm (Python actions), run. Never throws for expected failures. */
export async function runBlenderAction(deps: BlenderHostDeps, request: BlenderPlanRequest, signal?: AbortSignal): Promise<BlenderActionOutcome> {
  try {
    const plan = await deps.api.plan(request, signal);
    let confirmed = false;
    if (plan.python) {
      if (plan.code === undefined) return { ok: false, text: 'The server sent a Python plan without its code; nothing ran.' };
      confirmed = await deps.confirm({ action: plan.action, code: plan.code });
      if (!confirmed) return { ok: false, declined: true, text: 'The user did not allow this to run in Blender. Do not retry it unless they ask.' };
    }
    if (plan.action === 'export_glb') {
      const bytes = await deps.api.runExport(plan.planId, confirmed, signal);
      const name = request.action === 'export_glb' ? (request.input.name ?? 'Blender export') : 'Blender export';
      const r = await deps.importGlb(bytes, name);
      if (!r.ok) return { ok: false, text: `The exported model was refused: ${r.error}` };
      return { ok: true, text: `Imported from Blender as user asset "${r.id}" (${r.summary}). Place it with apply_patches: an entity with shape {"kind":"asset","id":"${r.id}"}.`, asset: { id: r.id, summary: r.summary } };
    }
    const out = await deps.api.run(plan.planId, confirmed, signal);
    if (out.glb) {
      // A built character or building: into the project as a user asset, like an export.
      const bytes = Uint8Array.from(atob(out.glb.slice(out.glb.indexOf(',') + 1)), (ch) => ch.charCodeAt(0));
      const name =
        request.action === 'character_create' || request.action === 'building_create'
          ? request.input.brief.name
          : request.action === 'character_revise' || request.action === 'building_revise'
            ? request.input.id
            : 'Blender build';
      const r = await deps.importGlb(bytes, name);
      if (!r.ok) return { ok: false, text: `${out.text}\nThe built model was refused: ${r.error}` };
      return { ok: true, text: `${out.text}\nImported as user asset "${r.id}" (${r.summary}). Place it with apply_patches: an entity with shape {"kind":"asset","id":"${r.id}"}.`, ...(out.image ? { image: out.image } : {}), asset: { id: r.id, summary: r.summary } };
    }
    return { ok: true, text: out.text, ...(out.image ? { image: out.image } : {}) };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { ok: false, text: e instanceof Error ? e.message.slice(0, 500) : 'Blender failed' };
  }
}

const objectList = { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 16 } as const;

/** The agent's Blender tools (name → action). */
export const BLENDER_TOOL_ACTIONS: Readonly<Record<string, BlenderAction>> = {
  blender_scene_info: 'get_scene_info',
  blender_look: 'look',
  blender_python: 'execute_blender_code',
  blender_export_asset: 'export_glb',
  blender_render: 'render',
  blender_bake: 'bake',
  character_create: 'character_create',
  character_revise: 'character_revise',
  character_review: 'character_review',
  building_create: 'building_create',
  building_revise: 'building_revise',
  building_review: 'building_review',
  photoreal_create: 'photoreal_create',
  photoreal_refine: 'photoreal_refine',
  photoreal_review: 'photoreal_review',
  photoreal_open: 'photoreal_open',
};

const briefSchema = {
  type: 'object',
  required: ['id', 'name', 'style'],
  properties: {
    id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$', description: 'Slug, e.g. "harbour-fisherman"' },
    name: { type: 'string', maxLength: 60 },
    style: { type: 'string', enum: ['anime', 'realistic'] },
    age: { type: 'number', minimum: 4, maximum: 100 },
    height_m: { type: 'number', minimum: 0.8, maximum: 2.3 },
    build: { type: 'string', enum: ['slim', 'average', 'sturdy'] },
    head_ratio: { type: 'number', minimum: 3, maximum: 9, description: 'Heads tall (anime teen about 6.5, adult 7-7.5)' },
    gender: { type: 'string', enum: ['female', 'male', 'neutral'] },
    skin: { type: 'string', maxLength: 40, description: 'A colour (#rrggbb) or words' },
    eyes: { type: 'string', maxLength: 80 },
    hair: { type: 'object', description: '{ style: bob | long | ponytail | short | ..., colour, length, parting, accessories: [...] }' },
    outfit: { type: 'array', maxItems: 24, items: { type: 'object' }, description: 'Kit items with colours, e.g. { item: "pleated-skirt", colour: "#2a3358", pleats: 12, length: "knee" }' },
    notes: { type: 'string', maxLength: 2000 },
  },
} as const;

/** The character pipeline's tools (filled below). */
export const BLENDER_CHARACTER_TOOLS: ToolDef[] = [];

/** Tool definitions offered while Blender is ready. */
export const BLENDER_TOOLS: readonly ToolDef[] = [
  {
    name: 'blender_scene_info',
    description: "Facts about the scene open in the user's Blender (this computer): objects, positions, sizes. Text only.",
    inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', maxLength: 80, description: 'Name filter' }, root: { type: 'string', maxLength: 120, description: 'List this object’s hierarchy' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
  },
  {
    name: 'blender_look',
    description: "A picture of the user's Blender scene (viewport, camera, or the target from several angles).",
    inputSchema: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string', enum: ['viewport', 'camera', 'angles'] }, target: objectList, shading: { type: 'string', enum: ['solid', 'material', 'rendered', 'wireframe', 'xray'] }, max_size: { type: 'integer', minimum: 128, maximum: 1024 } } },
  },
  {
    name: 'blender_python',
    description: "Run Python (bpy) in the user's Blender to model or edit there. The user sees the code and must allow it; print what you need to know. Small steps.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['code'], properties: { code: { type: 'string', maxLength: 20000 } } },
  },
  {
    name: 'blender_export_asset',
    description: 'Export the Blender scene (or the selection) as a GLB and import it into this project as a user asset; the result gives the asset id to place with apply_patches. The user must allow it.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', maxLength: 64 }, selection_only: { type: 'boolean' } } },
  },
  {
    name: 'blender_render',
    description: "Render the Blender scene's camera with Cycles and see the picture. The user must allow it.",
    inputSchema: { type: 'object', additionalProperties: false, properties: { width: { type: 'integer', minimum: 64, maximum: 2048 }, height: { type: 'integer', minimum: 64, maximum: 2048 }, samples: { type: 'integer', minimum: 1, maximum: 1024 } } },
  },
  {
    name: 'blender_bake',
    description: 'Bake lighting or a pass of one mesh object in Blender with Cycles into a texture (UVs are made if missing) and see it. The user must allow it.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['object'], properties: { object: { type: 'string', maxLength: 120 }, type: { type: 'string', enum: ['COMBINED', 'DIFFUSE', 'AO', 'SHADOW', 'EMIT', 'ROUGHNESS', 'NORMAL', 'GLOSSY'] }, size: { type: 'integer', minimum: 64, maximum: 4096 }, samples: { type: 'integer', minimum: 1, maximum: 1024 } } },
  },
];

/** The character pipeline's tools (a headless Blender run each; see docs/BLENDER-HARNESS.md). */
BLENDER_CHARACTER_TOOLS.push(
  {
    name: 'character_create',
    description: 'Build a rigged, animated character (anime cel or realistic) from a brief with the Blender character pipeline on this computer: base body, face, hair, outfit, rig on the shared human skeleton (the standard clips play), shading, LODs, and a QA loop (turnaround vs the concept sheet, proportions, palette, clothes interpenetration, budget). A concept sheet is generated when none is given. Imports the result as a user asset and returns the QA report and a turnaround picture. The user must allow it; it takes minutes.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['brief'], properties: { brief: briefSchema, sheet: { type: 'string', description: 'Optional concept sheet (front and side), a PNG, JPEG or WebP data URL' } } },
  },
  {
    name: 'character_revise',
    description: 'Rebuild a character made with character_create, applying notes (what to change, e.g. "the bangs stick out in profile; make the skirt knee-length") and brief changes; QA runs again. Imports the new model. The user must allow it.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'notes'], properties: { id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$' }, notes: { type: 'string', maxLength: 2000 }, brief: { type: 'object' } } },
  },
  {
    name: 'character_review',
    description: 'Re-run the QA of a character made with character_create (turnaround, silhouette against its sheet, proportions, palette, interpenetration through the clips, budget, weights) and see the report and turnaround. Use it to judge a character before placing it.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$' } } },
  },
);

const buildingBriefSchema = {
  type: 'object',
  required: ['id', 'name', 'style'],
  properties: {
    id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$', description: 'Slug, e.g. "harbour-shop"' },
    name: { type: 'string', maxLength: 60 },
    style: { type: 'string', enum: ['anime', 'realistic'], description: 'anime: painted toon (Cloudwatch); realistic: PBR' },
    kind: { type: 'string', enum: ['simple', 'L', 'stepped', 'flat', 'narrow', 'shop'] },
    footprint: { type: 'object', properties: { w: { type: 'number', minimum: 3.5, maximum: 24 }, d: { type: 'number', minimum: 3.5, maximum: 24 } }, description: 'Metres' },
    storeys: { type: 'integer', minimum: 1, maximum: 4 },
    roof: { type: 'object', description: '{ type: gable | hip | irimoya | shed | flat, pitch_deg, eaves_m, verge_m, axis: x | y }' },
    palette: { description: 'A preset name (harbour-cream, harbour-teal, harbour-brick, concrete, realistic-plaster) or { wall, wall2, trim, roof, accent } as #rrggbb' },
    wear: { type: 'number', minimum: 0, maximum: 1, description: '0 new, 1 old: grime at the wall foot and eaves, streaks under sills, moss on the roof' },
    seed: { type: 'integer', minimum: 0 },
    detail: { type: 'string', enum: ['hero', 'mid', 'far'], description: 'How much is modelled (and the triangle budget: 16k / 7k / 3.5k)' },
    features: { type: 'object', description: '{ balconies, stair: "e"|"w", shop_front, ac_wall, ac_ground, meters, plants_door, plants_balcony, signage: "TEXT", window_style: plain|shutter|grille|hood|blind|mixed, lit, two_tone, pent_roofs }' },
    notes: { type: 'string', maxLength: 2000 },
  },
} as const;

/** The building pipeline's tools (a headless Blender run each; see docs/BLENDER-HARNESS.md, "Buildings"). */
export const BLENDER_BUILDING_TOOLS: ToolDef[] = [
  {
    name: 'building_create',
    description:
      'Build a house or shop (anime toon or realistic PBR) from a brief with the Blender building kit on this computer: massing and roof (real tile courses, ridge caps, gutters, downpipes), walls with real openings (recessed windows with sashes, sills, shutters or grilles; sliding entrance doors; shop shutters), balconies with railings, external stairs, outdoor units with pipes, meters, plants, signs, procedural wear; a QA loop (fittings touch what carries them, nothing sinks over 3 cm, the triangle budget) and LODs. Imports the result as a user asset and returns the QA report and stills (front, three-quarter, street). The user must allow it; it takes a minute or two.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['brief'], properties: { brief: buildingBriefSchema } },
  },
  {
    name: 'building_revise',
    description: 'Rebuild a building made with building_create, applying notes (e.g. "more wear, steeper roof, more plants, shutters") and brief changes; QA runs again. Imports the new model. The user must allow it.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'notes'], properties: { id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$' }, notes: { type: 'string', maxLength: 2000 }, brief: { type: 'object' } } },
  },
  {
    name: 'building_review',
    description: 'Render the stills of a building made with building_create again and see its QA report (contact, interpenetration, budget). Use it to judge a building before placing it.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$' } } },
  },
];

const placeId = { type: 'string', pattern: '^[a-z][a-z0-9-]{1,39}$' } as const;

/** Photoreal places (the Setwright workflow on this computer; see docs/BLENDER-HARNESS.md, "Photoreal places"). */
export const BLENDER_PHOTOREAL_TOOLS: readonly ToolDef[] = [
  {
    name: 'photoreal_create',
    description:
      "Make a photoreal, walkable place in Blender, indoors (room, shop, hall) or outdoors (street, courtyard, garden, about 25 m across at most), from a description or the user's picture: an agent plans it, models every object from pictures (drawn by Codex, or the user's photo), reviewers send it back until it looks real, and Cycles bakes its light by day and by night. Only when the user asks for a photoreal or Blender place; ordinary ones are built with the other tools. It runs for HOURS in the background: start it, say so, and stop; do not wait or poll. An interrupted one goes on when created again with the same id. The user must allow it.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'description'], properties: { id: { ...placeId, description: 'New slug for each place, e.g. "tea-room"' }, description: { type: 'string', maxLength: 2000, description: "The place in the user's words: kind, style, light, main things, what lies beyond" }, photo: { type: 'string', description: "Optional: the user's picture of the place, a PNG, JPEG or WebP data URL" } } },
  },
  {
    name: 'photoreal_refine',
    description: "More rounds of review and repair on a finished photoreal_create place, starting with what the user wants better in their words, then a new light bake. Hours, in the background. The user must allow it.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'notes'], properties: { id: placeId, notes: { type: 'string', maxLength: 2000 } } },
  },
  {
    name: 'photoreal_review',
    description: 'How far a photoreal_create place is: its state, the end of its log, what the last review found, and its newest picture. Without id: the one worked on last.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: placeId } },
  },
  {
    name: 'photoreal_open',
    description: "Add a finished photoreal place to the Rooms gallery of the user's own Aether, to walk in it. Nothing is published. The user must allow it.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: placeId } },
  },
];

/** The agent's Blender tools over a host (see `AgentOptions.blender`). */
export function createBlenderToolRunner(deps: BlenderHostDeps): HostToolRunner {
  return {
    tools: [...BLENDER_TOOLS, ...BLENDER_CHARACTER_TOOLS, ...BLENDER_BUILDING_TOOLS, ...BLENDER_PHOTOREAL_TOOLS],
    async run(name, input, signal) {
      const action = BLENDER_TOOL_ACTIONS[name];
      if (!action) return { text: `Unknown Blender tool "${name.slice(0, 40)}".`, isError: true };
      const parsed = BlenderInputs[action].safeParse(input ?? {});
      if (!parsed.success) return { text: `Invalid ${name} input: ${parsed.error.issues.slice(0, 4).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`, isError: true };
      const out = await runBlenderAction(deps, { action, input: parsed.data } as BlenderPlanRequest, signal);
      return out.ok ? { text: out.text, ...(out.image ? { image: out.image } : {}) } : { text: out.text, isError: true };
    },
  };
}
