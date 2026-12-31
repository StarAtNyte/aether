/**
 * Wire contract of Blender on the local Aether server (`/api/local/blender/*`,
 * loopback + session secret only; never on the paired bridge of hosted
 * studios). The server drives the user's own Blender through an MCP server
 * (`mcp-for-blender`) and exposes an allow-list of actions:
 *
 *   GET  /api/local/blender/status    → BlenderStatus
 *   POST /api/local/blender/settings  { enabled } → BlenderStatus
 *   POST /api/local/blender/plan      BlenderPlanRequest → BlenderPlan (nothing runs; Python actions return the exact code)
 *   POST /api/local/blender/run       { planId, confirm? } → BlenderRunResult (export_glb: model/gltf-binary bytes)
 *
 * Actions that run Python in Blender (`execute_blender_code` and the Aether
 * templates export_glb, render, bake) are refused unless the run request
 * carries `confirm: true`, which only the studio's confirmation dialog sets
 * after showing the plan's code. The agent's tool inputs never carry it.
 */
import { z } from 'zod';

/** Blender availability: `not_installed` (no Blender, add-on or uvx), `off` (switch off or Blender not listening), `ready`. */
export const BLENDER_STATES = ['ready', 'off', 'not_installed'] as const;
/** Blender availability. */
export type BlenderState = (typeof BLENDER_STATES)[number];

/** The MCP server's tools the server may call (everything else it offers is dropped). */
export const BLENDER_MCP_TOOLS = ['get_scene_info', 'look', 'execute_blender_code'] as const;
/** Actions of `/api/local/blender/plan`. */
export const BLENDER_ACTIONS = [
  'get_scene_info',
  'look',
  'execute_blender_code',
  'export_glb',
  'render',
  'bake',
  'character_create',
  'character_revise',
  'character_review',
  'building_create',
  'building_revise',
  'building_review',
  'photoreal_create',
  'photoreal_refine',
  'photoreal_review',
  'photoreal_open',
] as const;
/** One Blender action. */
export type BlenderAction = (typeof BLENDER_ACTIONS)[number];
/** Actions that run Python in Blender: confirmation required on every run. */
export const BLENDER_PYTHON_ACTIONS: readonly BlenderAction[] = ['execute_blender_code', 'export_glb', 'render', 'bake', 'character_create', 'character_revise', 'character_review', 'building_create', 'building_revise', 'building_review', 'photoreal_create', 'photoreal_refine', 'photoreal_open'];
/** Actions of the character pipeline (a headless Blender run of `scripts/blender/character/build.py`, no MCP session). */
export const BLENDER_CHARACTER_ACTIONS: readonly BlenderAction[] = ['character_create', 'character_revise', 'character_review'];
/** Actions of the building pipeline (a headless Blender run of `scripts/blender/building/build.py`, no MCP session). */
export const BLENDER_BUILDING_ACTIONS: readonly BlenderAction[] = ['building_create', 'building_revise', 'building_review'];

/** Does `action` run Python in Blender? */
export function blenderActionRunsPython(action: BlenderAction): boolean {
  return BLENDER_PYTHON_ACTIONS.includes(action);
}

/** `GET …/blender/status`. */
export const BlenderStatusSchema = z.object({
  state: z.enum(BLENDER_STATES),
  /** The local settings switch (off by default). */
  enabled: z.boolean(),
  detail: z.string().max(300),
});
/** Blender status. */
export type BlenderStatus = z.infer<typeof BlenderStatusSchema>;

/** `POST …/blender/settings` body. */
export const BlenderSettingsRequestSchema = z.object({ enabled: z.boolean() }).strict();

const objectName = z.string().min(1).max(120);
const characterId = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, 'character ids are lowercase slugs');
/** Largest brief (JSON characters). */
export const CHARACTER_BRIEF_MAX = 16_000;

/**
 * A character brief (the pipeline's input, `docs/BLENDER-HARNESS.md`): who the character is, in plain fields; the
 * pipeline reads the ones it knows (body, face, hair, outfit, palette) and keeps the rest as notes.
 */
export const CharacterBriefSchema = z
  .object({
    id: characterId,
    name: z.string().min(1).max(60),
    style: z.enum(['anime', 'realistic']),
    age: z.number().min(4).max(100).optional(),
    height_m: z.number().min(0.8).max(2.3).optional(),
    build: z.enum(['slim', 'average', 'sturdy']).optional(),
    head_ratio: z.number().min(3).max(9).optional(),
    gender: z.enum(['female', 'male', 'neutral']).optional(),
    skin: z.string().max(40).optional(),
    eyes: z.string().max(80).optional(),
    hair: z.record(z.string(), z.unknown()).optional(),
    outfit: z.array(z.record(z.string(), z.unknown())).max(24).optional(),
    notes: z.string().max(2000).optional(),
  })
  .passthrough()
  .refine((b) => JSON.stringify(b).length <= CHARACTER_BRIEF_MAX, 'the brief is too long');
export type CharacterBrief = z.infer<typeof CharacterBriefSchema>;
const hexColour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'colours are #rrggbb');
/** Largest building brief (JSON characters). */
export const BUILDING_BRIEF_MAX = 8_000;

/**
 * A building brief (the building pipeline's input, `docs/BLENDER-HARNESS.md`, "Buildings"): the massing, the roof, the
 * style and palette, how worn it is and what lives on it; the pipeline reads the fields it knows and keeps the rest.
 */
export const BuildingBriefSchema = z
  .object({
    id: characterId,
    name: z.string().min(1).max(60),
    style: z.enum(['anime', 'realistic']),
    kind: z.enum(['simple', 'L', 'stepped', 'flat', 'narrow', 'shop']).optional(),
    footprint: z.object({ w: z.number().min(3.5).max(24), d: z.number().min(3.5).max(24) }).strict().optional(),
    storeys: z.number().int().min(1).max(4).optional(),
    roof: z
      .object({
        type: z.enum(['gable', 'hip', 'irimoya', 'shed', 'flat']),
        pitch_deg: z.number().min(8).max(45).optional(),
        eaves_m: z.number().min(0.15).max(1.2).optional(),
        verge_m: z.number().min(0.1).max(1).optional(),
        axis: z.enum(['x', 'y']).optional(),
      })
      .strict()
      .optional(),
    palette: z.union([z.string().max(40), z.object({ wall: hexColour.optional(), wall2: hexColour.optional(), trim: hexColour.optional(), roof: hexColour.optional(), accent: hexColour.optional() }).strict()]).optional(),
    wear: z.number().min(0).max(1).optional(),
    seed: z.number().int().min(0).max(1_000_000).optional(),
    detail: z.enum(['hero', 'mid', 'far']).optional(),
    budget_tris: z.number().int().min(1000).max(200_000).optional(),
    features: z.record(z.string(), z.unknown()).optional(),
    notes: z.string().max(2000).optional(),
  })
  .passthrough()
  .refine((b) => JSON.stringify(b).length <= BUILDING_BRIEF_MAX, 'the brief is too long');
export type BuildingBrief = z.infer<typeof BuildingBriefSchema>;
const sheetImage = z
  .string()
  .max(12 * 1024 * 1024)
  .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/);
const BAKE_TYPES = ['COMBINED', 'DIFFUSE', 'AO', 'SHADOW', 'EMIT', 'ROUGHNESS', 'NORMAL', 'GLOSSY'] as const;

/** Inputs per action (strict: unknown keys, a confirmation flag included, are refused). */
export const BlenderInputs = {
  get_scene_info: z
    .object({
      query: z.string().max(80).optional(),
      root: objectName.optional(),
      fields: z.array(z.enum(['location', 'size', 'ground', 'rotation', 'scale', 'parent', 'children', 'hidden', 'details', 'materials', 'modifiers', 'animation', 'topology', 'weights', 'settings'])).max(15).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  look: z
    .object({
      mode: z.enum(['viewport', 'camera', 'angles']).optional(),
      target: z.array(objectName).max(16).optional(),
      shading: z.enum(['solid', 'material', 'rendered', 'wireframe', 'xray']).optional(),
      max_size: z.number().int().min(128).max(1024).optional(),
    })
    .strict(),
  execute_blender_code: z.object({ code: z.string().min(1).max(20_000) }).strict(),
  export_glb: z.object({ selection_only: z.boolean().optional(), name: z.string().min(1).max(64).optional() }).strict(),
  render: z
    .object({
      width: z.number().int().min(64).max(2048).optional(),
      height: z.number().int().min(64).max(2048).optional(),
      samples: z.number().int().min(1).max(1024).optional(),
    })
    .strict(),
  bake: z
    .object({
      object: objectName,
      type: z.enum(BAKE_TYPES).optional(),
      size: z.number().int().min(64).max(4096).optional(),
      samples: z.number().int().min(1).max(1024).optional(),
    })
    .strict(),
  /** Build a character from a brief (and a concept sheet: generated when missing and an image backend is there). */
  character_create: z.object({ brief: CharacterBriefSchema, sheet: sheetImage.optional() }).strict(),
  /** Rebuild a character made before, with notes (what to change) and brief changes. */
  character_revise: z.object({ id: characterId, notes: z.string().min(1).max(2000), brief: z.record(z.string(), z.unknown()).optional() }).strict(),
  /** The QA report and turnaround of a character made before (re-checked). */
  character_review: z.object({ id: characterId }).strict(),
  /** Build a house or shop from a brief (the building kit: massing, roofs, real openings, lived-in detail, wear, QA). */
  building_create: z.object({ brief: BuildingBriefSchema }).strict(),
  /** Rebuild a building made before, with notes (what to change) and brief changes. */
  building_revise: z.object({ id: characterId, notes: z.string().min(1).max(2000), brief: z.record(z.string(), z.unknown()).optional() }).strict(),
  /** The QA report and stills of a building made before (rendered again). */
  building_review: z.object({ id: characterId }).strict(),
  /** Make a photoreal place, indoors or outdoors, from a description or the user's picture (hours, in the background). The same id goes on. */
  photoreal_create: z.object({ id: characterId, description: z.string().min(1).max(2000), photo: sheetImage.optional() }).strict(),
  /** More rounds of review and repair on a finished one, with what should be better, and a new bake (hours). */
  photoreal_refine: z.object({ id: characterId, notes: z.string().min(1).max(2000) }).strict(),
  /** How far one is, and its newest picture (default: the one worked on last). */
  photoreal_review: z.object({ id: characterId.optional() }).strict(),
  /** Add a finished one to this checkout's Rooms gallery, without publishing it. */
  photoreal_open: z.object({ id: characterId }).strict(),
} as const satisfies Record<BlenderAction, z.ZodType>;

/** `POST …/blender/plan` body. */
export const BlenderPlanRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get_scene_info'), input: BlenderInputs.get_scene_info }).strict(),
  z.object({ action: z.literal('look'), input: BlenderInputs.look }).strict(),
  z.object({ action: z.literal('execute_blender_code'), input: BlenderInputs.execute_blender_code }).strict(),
  z.object({ action: z.literal('export_glb'), input: BlenderInputs.export_glb }).strict(),
  z.object({ action: z.literal('render'), input: BlenderInputs.render }).strict(),
  z.object({ action: z.literal('bake'), input: BlenderInputs.bake }).strict(),
  z.object({ action: z.literal('character_create'), input: BlenderInputs.character_create }).strict(),
  z.object({ action: z.literal('character_revise'), input: BlenderInputs.character_revise }).strict(),
  z.object({ action: z.literal('character_review'), input: BlenderInputs.character_review }).strict(),
  z.object({ action: z.literal('building_create'), input: BlenderInputs.building_create }).strict(),
  z.object({ action: z.literal('building_revise'), input: BlenderInputs.building_revise }).strict(),
  z.object({ action: z.literal('building_review'), input: BlenderInputs.building_review }).strict(),
  z.object({ action: z.literal('photoreal_create'), input: BlenderInputs.photoreal_create }).strict(),
  z.object({ action: z.literal('photoreal_refine'), input: BlenderInputs.photoreal_refine }).strict(),
  z.object({ action: z.literal('photoreal_review'), input: BlenderInputs.photoreal_review }).strict(),
  z.object({ action: z.literal('photoreal_open'), input: BlenderInputs.photoreal_open }).strict(),
]);
/** A plan request. */
export type BlenderPlanRequest = z.infer<typeof BlenderPlanRequestSchema>;

/** Plan ids. */
export const BLENDER_PLAN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A planned action: Python actions carry the exact code a confirmed run executes. */
export const BlenderPlanSchema = z.object({
  planId: z.string().regex(BLENDER_PLAN_ID_RE),
  action: z.enum(BLENDER_ACTIONS),
  python: z.boolean(),
  code: z.string().max(40_000).optional(),
  expiresAt: z.number(),
});
/** A planned action. */
export type BlenderPlan = z.infer<typeof BlenderPlanSchema>;

/** `POST …/blender/run` body: `confirm` is set only by the studio's confirmation dialog. */
export const BlenderRunRequestSchema = z.object({ planId: z.string().regex(BLENDER_PLAN_ID_RE), confirm: z.literal(true).optional() }).strict();

/** `POST …/blender/run` JSON result (every action but export_glb). */
export const BlenderRunResultSchema = z.object({
  text: z.string().max(20_000),
  /** A PNG data URL (look, render, bake). */
  image: z
    .string()
    .max(24 * 1024 * 1024)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/)
    .optional(),
  /** A GLB data URL (character_create / character_revise: the built character; building_create / building_revise: the building). */
  glb: z
    .string()
    .max(48 * 1024 * 1024)
    .regex(/^data:model\/gltf-binary;base64,[A-Za-z0-9+/=]+$/)
    .optional(),
});
/** A run result. */
export type BlenderRunResult = z.infer<typeof BlenderRunResultSchema>;

/** Largest GLB an export may return. */
export const BLENDER_MAX_GLB_BYTES = 64 * 1024 * 1024;
