/**
 * WorldRenderer — the public facade of @aether/render. Wires the GPU renderer
 * (WebGPU with WebGL2 fallback), post-processing, the environment rig, the
 * incremental scene synchronizer, cameras, picking, selection, ghost preview,
 * debug overlays and image capture.
 *
 * GPU-specific code is confined to `create`, `render`, `screenshot` and
 * `renderViews`; everything else lives in GPU-free modules with unit tests.
 */
import { installGpuQuantize } from './gpu/quantized-geometry';
import { trackAttributeOwner } from './gpu/attribute-release';
import { prepareCompileTextures } from './gpu/compile-textures';
import { ENTITY_ID_KEY } from './sync/entity-node';
import { AssetSkinCache } from './gpu/asset-skin-cache';
import { warmRaycastTrees } from './geometry/raycast-bvh';
import { FrameInvalidation } from './view/frame-invalidation';
import { deferRenderPreparation, type RenderPreparation } from './gpu/render-preparation';
import { LampSet, LampSlots } from './sync/lamp-slots';
import { LampSetNode } from './gpu/lamp-set-node';
import { parallelPrograms, slowLinks, type ParallelPrograms } from './gpu/parallel-programs';
import { indexedDbProgramStore, installLazyStages, ProgramCache, type ProgramCacheStats } from './gpu/program-cache';
import type { CookedPackage } from './cook/cooked';
import { gpuFrameCost } from './gpu/frame-cost';
import { preparePresentation } from './gpu/presentation';
import { warmProceduralFields } from './gpu/procedural-fields-client';
import { ACESFilmicToneMapping, AgXToneMapping, LinearToneMapping, NeutralToneMapping, Box3, BufferAttribute, BufferGeometry, Color, FogExp2, Mesh as ThreeMesh, MeshStandardMaterial, Frustum, Group, Matrix4, PerspectiveCamera, Plane, Quaternion, Raycaster, RenderTarget, Scene, Vector2, Vector3, Vector4, type Intersection, type Light, type Material, type Mesh, type Object3D, type Texture } from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import type { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { buildStructure } from '@aether/arch';
import { gateWorker, MOTION_PAUSED, workerScheduler, Entity, deepEqual, findWaterBodies, isWaterEntity, waterAt, type EntityId, type Json, type ProceduralShape, type Vec3, type WorldDoc } from '@aether/core';
import type { CameraMode, GeneratorOutput, GeometrySource, RenderDiagnostic, SandboxRunner } from './types';
import { leanShading } from './materials/anti-tile';
import { MaterialCache } from './materials/material-cache';
import { WaterSystem } from './sync/water-system';
import { waterTierFor } from './materials/water-params';
import { advanceWater, RippleField, reflectionOn, reflectionY, resetWater, setSkyColours, setWind } from './materials/water-state';
import { GeometryCache } from './geometry/buffer-geometry';
import { createProcgenGeometrySource } from './geometry/procgen-source';
import { createGltfModelLoader, ModelCache, type ModelLoader } from './geometry/model-loader';
import { DEFAULT_TRANSCODER_PATH, supportLabel, TextureCompression } from './gpu/texture-compression';
import { textureBreakdown, trackCompressedTextureBytes, type TextureBreakdown } from './gpu/texture-memory';

function breakdownMB(b: TextureBreakdown | null): RenderMemoryStats['textureBreakdownMB'] {
  if (!b) return null;
  const mb = (x: { count: number; bytes: number }): { count: number; mb: number } => ({ count: x.count, mb: Math.round(x.bytes / 104857.6) / 10 });
  return { target: mb(b.target), compressed: mb(b.compressed), image: mb(b.image), data: mb(b.data) };
}
import { createTextureSource, TextureCache, type TextureSource } from './geometry/poster';
import type { HdriSource } from './environment/hdri';
import { photoFinishResolver } from './materials/photo-finishes';
import { getCatalog, loadCatalog } from '@aether/assets';
import { SceneSync } from './sync/scene-sync';
import { installShadowSkip, SHADOW_BATCH_LAYER, shadowSkipTest } from './sync/cell-shadow-batches';
import { FIELD_SHADOW_LAYER, fieldShadowSkipped } from './virtual/scatter-field';
import type { EntityNode } from './sync/entity-node';
import { ghostWorld } from './sync/ghost';
import { EnvironmentRig } from './environment/environment-rig';
import { SKY_RADIUS } from './environment/sky-dome';
import { CameraRig, type FollowSource, type OrbitControlsLike } from './view/camera-rig';
import type { GizmoMode } from './view/transform-gizmo';
import { createSelectionControls, SelectionGizmo, type GizmoCommit, type GizmoOptions, type GizmoTarget, type SnapHit } from './view/selection-gizmo';
import { EditOverlay, type ComponentMode } from './view/edit-overlay';
import { ProofReplay, type ProofReplayOptions, type ProofTrace } from './view/proof-replay';
import { GhostRun, type GhostTrace } from './view/ghost-run';
import { BlueprintMarks, BLUEPRINT_LEAD_SECONDS, MAX_BLUEPRINT_BOXES, markBoxOf, type MarkBox } from './view/blueprint';
import { MESH_TRIANGLES_KEY, VIEW_INTERVAL_MS, VIEW_INTERVAL_SCALED_MS } from './sync/scene-sync';
import type { MeshGeometryBundle } from './geometry/mesh-asset';
import { Avatar, type AvatarState } from './view/avatar';
import { CharacterSystem } from './characters/system';
import type { CharacterRig, Foot } from './characters/rig';
import { Highlighter } from './view/highlighter';
import { DebugOverlay } from './view/debug-overlay';
import { captureMime, captureNeedsResize, pixelsAreBlank, captureSize, MAX_VIEWS, telephotoPose, viewPose, viewRegion, type CaptureView } from './view/capture';
import { FrameStats } from './view/frame-stats';
import { gradeFor, gradeWithPreset, NEUTRAL_GRADE } from './gpu/grade';
import { animeEffects, autoTier, degrade, effectsKey, effectsOf, evScale, GRADE_PRESETS, isGradePresetId, presetFor, RENDER_TIERS, resolveEffects, type EffectOverrides, type GradePreset, type GradePresetId, type PostEffects, type RenderTier } from './gpu/finishing';
import { lightBakedRoomPeople, lightBakedRooms } from './materials/baked-hours';
import { CameraTour, composeKey, TITLE_PITCH_DOWN, TITLE_PITCH_UP, type TourKey, DRONE_TOUR_RADIUS, TOUR_SECONDS, droneTourKeys, roomTourKeys, tourKeys, tourSections } from './view/tour';
import { AdaptiveResolution, MOTION_PROFILES, motionOptions, passFloorOf, type MotionProfile } from './view/adaptive-resolution';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { textureWork } from './gpu/task-queue';
import { BATCHED_LAYER, FAR_INTERIOR_LAYER, RAYCAST_LAYERS, SMALL_MESH_LAYER } from './sync/static-batches';
import { nextTrim, type TrimIntent } from './view/exposure-trim';
import { adaptStep, adaptedLook, EYE_EASE_MAX_DT, interiorBalance, interiorFactor, toneExposure, volumeExposure, type CeilingBox } from './view/eye-adapt';
import { looksInside } from './view/arch-view';
import { ROOM_MAX_EV, ROOM_MIN_EV, RoomSelector, roomLight, roomSamplePoints, type PointLight, type RoomBox, type RoomLight } from './view/room-exposure';
import { LightVolumeController, materialAlbedo, type VolumeLighting, type VolumePart } from './view/light-volume-controller';
import { LightmapController, type LightmapScene, type LightmapStatus } from './view/lightmap-controller';
import type { LightmapQuality } from './environment/lightmap';
import type { VolumeLamp } from './environment/light-volume';
import { LightVolume } from './environment/light-volume-light';
import { LightVolumeNode } from './gpu/light-volume-node';
import { RoomLampNode, RoomSpotNode } from './gpu/room-lamp-node';
import { isConfinedLight, roomApertures, RoomLamp, RoomSpot, type LampPortal } from './sync/room-lamp';
import { ContactShadows, planContactShadows } from './view/contact-shadows';
import { contentFraming, DEFAULT_FRAMING_AZIMUTH, framingPose, frontAzimuthDeg, pickClearView, viewCandidates, type Framing, type FramingPoseOptions } from './view/framing';
import { isOpaqueVisible, sceneSightTest } from './view/sightline';
import { ArchView, type ArchViewState } from './view/arch-view';
import { daylightLampFactor, FORWARD_LIGHTS, LAMP_CUTOFF, lightIntensity } from './sync/lights';
import type { RelightLighting } from './environment/relight';
import { installFirstDrawPacer, type FirstDrawPacer } from './gpu/first-draw-pacer';
import { collectFramingItems, FOCUS_TAG, groundSheet, terrainRimVertices } from './view/content-items';
import { edgeNudge, type GroundSheet } from './view/edge-shy';
import { buildTerrainSkirt, disposeSkirt, rimHeights } from './environment/terrain-skirt';
import { drainSteps, nearestInView, nearZone, rankOpeningViews, rankOpeningViewsSteps, type OpeningPose, type OpeningStats, type OpeningSun } from './view/opening-view';
import type { ArchBuilding, ArchOpening } from './view/arch-hero';
import { archStopsSteps, MAX_STOPS, quickSceneStopsSteps, sceneStopsSteps, VEGETATION_NAME, viewpointName, type QuickStopProbe, type RoomArea, type ViewStopPose } from './view/view-stops';
import { sceneOpeningProbe } from './view/opening-probe';
import { GROW_OVERSHOOT_MAX_RADIUS, GrowIn, growDelay } from './view/grow-in';
import { installRenderPatches } from './three-patches';
import { GRADE_TEMPERATURE_MAX, GRADE_TINT_MAX, within } from './environment/light-balance';
import { installLodBias, lodBiasFor, setTextureLodBias } from './gpu/lod-bias';
import { createGpuRenderer, type BackendKind, type BackendPreference, type BackendReason, type GpuInfo } from './gpu/backend';
import { opaqueSort, type SortItem } from './gpu/render-order';
import { needsPrePass } from './gpu/finishing';
import { capTextureSize, installedTextureCap } from './gpu/texture-cap';
import { pb, pe, pj, perfOn } from '@aether/core/perf-probe';
import { CaptureTargets } from './gpu/capture-targets';
import { installShaderRelease } from './gpu/shader-release';
import { installPipelineRelease } from './gpu/pipeline-release';
import { BlackScreenWatchdog, GpuLogCapture, measureFrame, WATCHDOG_STEPS, type FrameSample, type WatchdogAction, type WatchdogOptions } from './gpu/watchdog';
import { AdaptiveTier } from './gpu/adaptive-tier';
import { HEAVY_WORLD, capTier, cutsAt, forwardLightBudget, GOVERNOR_DEFAULTS, hardwareTierCap, interiorContent, interiorDrawDistance, lodHeightScale, PerformanceGovernor, startLevel, PERFORMANCE_STEPS, readHardware, sunMapSoftRefreshFrames, WEAK_PIXEL_RATIO, weakHardware, type HardwareHints, type PerformanceCuts } from './gpu/performance';
import { classifyGpu, effectivePixelRatio, estimateFramebufferMB, estimateShadowMB, renderBudget, type GpuTier, type RenderBudget } from './gpu/budget';
import { createPostPipeline, VIGNETTE_STRENGTH, type PostPipeline, type PostQuality } from './gpu/post';
import { isPracticalMaterial, resolveSatsuei, type SatsueiState, type ShotGrade } from './gpu/satsuei';
import { planSunShadows } from './environment/sun-shadow-plan';
import { geckoSafePath, geckoStartLevel } from './gpu/gecko-safe';
import { autoTierReason } from './gpu/tier-reason';
import { QualityTransition, type TransitionState } from './view/quality-transition';
import { primeTarget } from './gpu/prime-target';
import { allowDefaultXRFramebuffer } from './gpu/xr-framebuffer';
import { shadowNoiseValue } from './gpu/sun-shadow-nodes';
import { setFoliageTint } from './materials/foliage-shading';
import { setFixedClock as setFilmClock } from './view/fixed-clock';
import { captureStill, openCaptureSession, type CameraPose, type CaptureHost, type CaptureSession, type StillImage, type StillOptions } from './view/capture-session';
import { normalizePixels } from './view/still';
import type { PathTraceOptions } from './view/pathtrace';
import { buildExportScene, exportGltf as exportSceneGltf, type GltfExportOptions, type GltfExportResult } from './view/gltf-export';
import { PathOverlay } from './view/path-overlay';
import { captureUntilComplete, type CapturePass } from './view/capture-rounds';
import { FrameBudget, MOTION_HOLD_MS } from './streaming/frame-budget';
import { slicedUploads, type SlicedUploadStats } from './streaming/sliced-upload';
import { sweepUploads } from './gpu/cpu-release';
import { UploadStreamer } from './streaming/upload-streamer';
import { postQualityOf, qualityPlan, Refinement, studioAvailable, stillPlan, type QualityPlan, type RenderQuality, type StillPlan } from './gpu/render-quality';
import { modelColliderDescs } from './geometry/model-colliders';
import type { ColliderDesc } from '@aether/procgen';
import { ComputeClient, generate, GeneratorCache, generationLanes, proceduralOutputKey, type GenerateOptions } from '@aether/procgen';
import { assetGeneratorShape } from './cook/asset-shape';
import { worldOutputShapes } from './cook/pack';
import { sha256Hex } from './cook/format';
import { DDC_CODE_VERSION } from './geometry/ddc';
import { GenPool, type CookMismatch } from './geometry/gen-pool';
import { disposeProfileTextures, registerLightSupport, type IesSpotLightCtor } from './sync/lights';
import { errorMessage, log } from './log';
import { GameFeel } from './feel/game-feel';
import type { VoxelLayer } from './voxel/voxel-layer';
import type { Environment } from '@aether/core';

/** Renderer construction options. */
/** What the black-screen watchdog (or a shader failure) tells the host. */
export interface WatchdogEvent {
  kind: 'step' | 'exhausted' | 'shader-error';
  step: string | null;
  reason: string | null;
  /** One honest sentence for the user. */
  message: string;
  /** The renderer is on WebGPU: the host may restart it on WebGL2 as the next thing to try. */
  webgpu: boolean;
  /** {@link WorldRenderer.diagnostics} at that moment. */
  diagnostics: string;
}

export interface RendererOptions {
  /** Backend policy (default 'auto', see `gpu/backend.ts`). */
  backend?: BackendPreference;
  /** Why WebGL2 is forced (recorded in the backend report, e.g. 'device-lost' after a WebGPU device loss). */
  backendReason?: BackendReason;
  /** @deprecated use `backend`; `false` means 'webgl2'. */
  preferWebGPU?: boolean;
  antialias?: boolean;
  shadows?: boolean;
  /** Start in safe mode: lowest tier, no post effects, baked room light or cascaded shadows, half the resolution cap lifted (see {@link WorldRenderer.setSafeMode}). */
  safeMode?: boolean;
  /** Tunables of the black-screen watchdog (`false`: off). */
  watchdog?: Partial<WatchdogOptions> | false;
  /** Extra cap on the device pixel ratio (the GPU budget applies its own, lower caps). */
  pixelRatioCap?: number;
  /** Sandbox for custom (LLM-written) generators. */
  sandbox?: SandboxRunner;
  onProgress?: (msg: string) => void;
  /** Override geometry generation (tests, server-precomputed outputs). */
  geometrySource?: GeometrySource;
  /** Override model loading. */
  modelLoader?: ModelLoader;
  /** Override image texture loading (imported posters). */
  textureSource?: TextureSource;
  /** Override HDR environment loading (`environment.hdri`). */
  hdriSource?: HdriSource;
  /**
   * Where the photographed leaf sprites are served (`leaf-sprites.json` / `.webp`), default `/foliage/`; null keeps
   * the procedural leaf cards.
   */
  foliageUrl?: string | null;
  /**
   * Where the Basis Universal transcoder (`basis_transcoder.js` / `.wasm`) is served, relative to the page
   * (default `basis/`). Library models with KTX2 twins then keep their textures block-compressed on the GPU;
   * null, or a GPU or browser that cannot transcode, loads the original images.
   */
  transcoderPath?: string | null;
  /** Total scatter instance budget. */
  maxInstances?: number;
  /**
   * Low-memory mode: pixel ratio 1 and ≤ ~1 MP drawing buffer, no MSAA, no
   * bloom post pass, 1024² sun shadows, smaller instance and generator
   * caches. See {@link renderBudget}.
   */
  lowMemory?: boolean;
  /** @deprecated alias of `lowMemory`. */
  lowPower?: boolean;
  /**
   * Called once when the GPU device / WebGL context is lost (driver reset,
   * GPU process crash, memory pressure). The renderer stops drawing; the
   * host should dispose it and create a new one on a fresh canvas.
   */
  onContextLost?: (info: ContextLossInfo) => void;
  /**
   * Animate new entities growing in (a ripple from the scene center) when a
   * world is built or edited. Default true; pass false for reduced motion.
   */
  growIn?: boolean;
  /**
   * Draw corner-bracket plan marks around newly built objects before they
   * grow in (only with `growIn`). Default true.
   */
  blueprint?: boolean;
  /**
   * Lower the drawing-buffer resolution while continuous rendering stays
   * under 40 fps, and restore it when there is headroom (default true).
   * Never raises the resolution above the GPU budget.
   */
  adaptiveResolution?: boolean;
  /**
   * Draw identical static props (same primitive, material and shadow flags,
   * at least six) as one instanced draw each (default true).
   */
  staticBatching?: boolean;
  /**
   * Draw huge scatter layers as culled, LOD'd instance fields within the GPU
   * class's field budget (default true; false = plain instanced meshes).
   */
  fields?: boolean;
  /**
   * Draw high-poly parts as virtual geometry (cluster LOD DAG built in a
   * worker; default true; false = plain meshes).
   */
  virtualGeometry?: boolean;
  /** Run built-in generators in a worker (default true where module workers exist). */
  workerGeneration?: boolean;
  /**
   * Where bundled baked-lightmap files (`<key>.lmap`) are served, with a trailing slash (default none: the browser cache and
   * the bake only). A bundled world ships the lightmap its own build produced.
   */
  lightmapBase?: string | null;
  /**
   * Who looks at the baked light (`environment/relight.ts`): `editor` (default) draws real-time light and bakes only when asked
   * ({@link WorldRenderer.previewBakedLight}); `viewer` (the player) loads what the cooked package ships and never bakes a lightmap.
   */
  bakedLight?: 'editor' | 'viewer';
  /**
   * The world's cooked package (cook/cooked.ts `openCookedPackage`): its geometry is read instead of generated, its program
   * sets seed the boot pre-warm, and its bundled lightmap folder (if any) replaces `lightmapBase`. Absent: the live path.
   */
  cooked?: CookedPackage | null;
  /**
   * A spot check of the cooked package failed (gen-pool.ts `onCookMismatch`): its geometry differs from what this build's
   * generators make. The lanes have stopped reading it; outputs already drawn from it stay until the world loads again
   * (the player remembers the package as distrusted and reloads once `purged` resolves).
   */
  onCookMismatch?: (m: CookMismatch, purged: Promise<void>) => void;
  /** The baked lightmap started, progressed, applied, failed or was cancelled (a status line, a cancel button). */
  onLightmapStatus?: (status: LightmapStatus) => void;
}

/** Details of a lost GPU device / WebGL context. */
export interface ContextLossInfo {
  backend: BackendKind;
  message: string;
}

/** GPU memory picture of the renderer (diagnostics, memory budgets, e2e). */
export interface RenderMemoryStats {
  gpuTier: GpuTier;
  gpu: string;
  lowMemory: boolean;
  pixelRatio: number;
  drawingBuffer: [number, number];
  shadowMapSize: number;
  post: boolean;
  /** GPU geometries / textures three.js has uploaded (counted on first draw). */
  geometries: number;
  textures: number;
  /** Live geometries and materials held by the renderer's reference-counted caches. */
  cachedGeometries: number;
  materials: number;
  /** CPU copies of procedural meshes held by the generator cache (MB). */
  generatorCacheMB: number;
  /** Estimated drawing-buffer + shadow memory on the GPU (MB). */
  estimatedGpuMB: number;
  /** Bytes of the textures three.js has uploaded (compressed ones at their real block size), MB. */
  texturesMB: number;
  /** Live texture bytes by kind (render targets, block-compressed, decoded images, raw data), MB, or null when untracked. */
  textureBreakdownMB: Record<'target' | 'compressed' | 'image' | 'data', { count: number; mb: number }> | null;
  /** KTX2 compressed textures: on, off (with the reason) or not tried yet, and the GPU formats used. */
  compression: { state: 'idle' | 'pending' | 'on' | 'off'; reason: string | null; formats: string | null; setupMs: number | null };
}

/** Ground classes that have their own footstep sound. */
export type SurfaceClass = 'grass' | 'stone' | 'wood' | 'metal' | 'dirt' | 'sand' | 'snow' | 'water' | 'fabric';

/** Footstep class of a material preset. */
export function surfaceOfPreset(preset: string): SurfaceClass {
  switch (preset) {
    case 'grass':
    case 'leaf':
      return 'grass';
    case 'wood':
    case 'bark':
      return 'wood';
    case 'metal':
    case 'gold':
      return 'metal';
    case 'dirt':
      return 'dirt';
    case 'sand':
      return 'sand';
    case 'snow':
    case 'ice':
      return 'snow';
    case 'water':
      return 'water';
    case 'fabric':
    case 'rubber':
      return 'fabric';
    default:
      return 'stone';
  }
}

/** Footstep class of an architectural finish. */
export function surfaceOfFinish(finish: string): SurfaceClass {
  if (/oak|walnut|ash|herringbone|wood|parquet|plank/.test(finish)) return 'wood';
  if (/carpet|fabric|velvet|leather/.test(finish)) return 'fabric';
  if (/metal|steel|brass|copper|chrome/.test(finish)) return 'metal';
  return 'stone';
}

/** What decides a mesh's programs, as far as a compile gather is concerned: its materials, its attributes and its kind. */
function programKey(o: Object3D): string {
  const m = o as Mesh;
  const mats = Array.isArray(m.material) ? m.material : [m.material];
  const g = m.geometry as BufferGeometry | undefined;
  const attrs = g ? Object.keys(g.attributes).sort().join(',') + (g.index ? '+i' : '') + (Object.keys(g.morphAttributes).length > 0 ? '+morph' : '') : '';
  const kind = (m as Mesh & { isInstancedMesh?: boolean }).isInstancedMesh ? 'inst' : (m as Mesh & { isBatchedMesh?: boolean }).isBatchedMesh ? 'batch' : (m as Mesh & { isSkinnedMesh?: boolean }).isSkinnedMesh ? 'skin' : 'mesh';
  return `${mats.map((x) => x?.uuid ?? "-").join('/')}|${attrs}|${kind}|${m.castShadow ? 1 : 0}${m.receiveShadow ? 1 : 0}`;
}

/** A raycaster that also tests batched static props and meshes not drawn from where the camera is ({@link RAYCAST_LAYERS}). */
/** The statistics of a picture read back as RGBA (a 24 x 24 grid of points), as the live read-back reports them. */
function measurePixels(rgba: Uint8Array, w: number, h: number): FrameSample {
  const n = 24;
  const grid = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const si = (Math.min(h - 1, Math.floor(((y + 0.5) * h) / n)) * w + Math.min(w - 1, Math.floor(((x + 0.5) * w) / n))) * 4;
      grid.set(rgba.subarray(si, si + 4), (y * n + x) * 4);
    }
  }
  return measureFrame(grid);
}

/** Entities of `world` with a shape that `prev` does not have, counted up to `cap`. */
function addedEntities(prev: WorldDoc, world: WorldDoc, cap: number): number {
  let n = 0;
  for (const [id, entity] of Object.entries(world.entities)) {
    if (entity.template || entity.shape.kind === 'none' || Object.hasOwn(prev.entities, id)) continue;
    if (++n >= cap) break;
  }
  return n;
}

function createRaycaster(): Raycaster {
  const r = new Raycaster();
  for (const l of RAYCAST_LAYERS) r.layers.enable(l);
  return r;
}

/** Renderer statistics. */
export interface RenderStats {
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  entities: number;
  instances: number;
  /** Adaptive resolution scale (1 = the GPU budget's full pixel ratio). */
  resolutionScale?: number;
  /** Steps of the performance ladder taken (0: nothing given up; see gpu/performance.ts). */
  performanceLevel?: number;
  /** Draw calls per pass saved by instancing identical static props. */
  batchedDrawsSaved?: number;
  /** Triangles the scene represents at full detail (every instance, every mesh). */
  sceneTriangles?: number;
  /** Instances held by culled scatter fields, and how many of them the last frame drew. */
  fieldInstances?: number;
  fieldDrawn?: number;
  /** Virtual geometry: instances, the triangles they represent and the triangles their cuts draw. */
  virtualInstances?: number;
  virtualSourceTriangles?: number;
  virtualDrawnTriangles?: number;
}

/** A raycast hit on a document entity (see {@link WorldRenderer.raycastEntity}). */
export interface EntityHit {
  id: EntityId;
  /** World-space hit point and (unit) surface normal. */
  point: Vec3;
  normal: Vec3;
  /** The same in the entity's local space (mesh / brush coordinates). */
  localPoint: Vec3;
  localNormal: Vec3;
  /** Document triangle index for `mesh` shapes (null otherwise). */
  triangle: number | null;
  distance: number;
}

/** Options of {@link WorldRenderer.frameContent}. */
export interface FrameContentOptions {
  /** Entities that must be in view and pull the center (in addition to `focus`-tagged ones). */
  focus?: readonly EntityId[];
  /** Extra focus points (e.g. the player spawn of a character game). */
  focusPoints?: readonly Vec3[];
  /** Flight time in seconds (0 jumps). Default 1.1. */
  duration?: number;
  /** Start from a wider, higher establishing shot and fly in (first load). */
  flyIn?: boolean;
  /** Frame only the world's buildings when it has any (architecture's opening view). */
  buildingsOnly?: boolean;
}

/** Framing of worlds with buildings: a higher, tighter three-quarter view (archviz axonometric feel). */
const ARCH_FRAMING = Object.freeze({ elevationDeg: 21, margin: 0.8, tiltDeg: 4 });

/** Lowest orbit camera height above a ground plane (metres). */
const MIN_ORBIT_HEIGHT = 0.4;
/** Default camera flight time of automatic framing (seconds). */
export const FRAME_DURATION = 1.1;
/** Establishing-shot flight time used by `flyIn` (seconds). */
const FLY_IN_DURATION = 1.6;
/** Screen share (of the half view height) below which revealed content is considered too small to read. */
const MIN_VISIBLE_SHARE = 0.06;
/** A proof replay brings its moving bodies to at least this share of the view. */
const PROOF_MIN_SHARE = 0.22;

/** Shadow refit / debug rebuild throttle (seconds) while content streams in. */
const REFIT_INTERVAL = 0.35;
/** Draws a pipeline with sun shafts waits for the sun's shadow map before giving the shafts up for this world. */
/** Share of the sun shafts given up at a drone's height (see shaftHeightShare). */
export const SHAFT_ALTITUDE_CUT = 0.85;

/**
 * How far the eye is above the content's middle for the sun shafts: 0 up to 20 m (street, terrace and rooftop views keep
 * the golden haze), 1 from about the content radius (at least 70 m) up, where every ray crossed so much lit air that the
 * shafts were one veil of the sun's colour.
 */
export function shaftHeightShare(heightAboveContent: number, radius: number): number {
  const top = Math.max(70, Number.isFinite(radius) ? radius : 0);
  const t = Math.max(0, Math.min(1, ((Number.isFinite(heightAboveContent) ? heightAboveContent : 0) - 20) / (top - 20)));
  return t * t * (3 - 2 * t);
}

/** Farthest orbit distance (m) for content of radius `radius`: three radii (the authored establishing views sit at about 2.5), at least 40 m, at most the old sky-wide limit. */
export function orbitReach(radius: number): number {
  const r = Number.isFinite(radius) && radius > 0 ? radius : 100;
  return Math.max(ORBIT_REACH_MIN, Math.min(SKY_RADIUS * 0.8, r * ORBIT_REACH_RADII));
}
export const ORBIT_REACH_RADII = 3;
export const ORBIT_REACH_MIN = 40;

/** Frames the full chain of a split plan draws into its temporal history before its picture replaces the motion one. */
export const REST_REVEAL_FRAMES = 5;
/** Drawing-buffer scale over the display of the realtime ultra tier on a discrete GPU (see WorldRenderer.supersample). */
export const ULTRA_SUPERSAMPLE = 1.5;
/** Most drawing-buffer pixels the supersampled ultra tier uses. */
export const ULTRA_MAX_PIXELS = 5.0e6;
/** Milliseconds the view stays still before the split studio chain switches to its full version. */
const REST_DELAY_MS = 220;
/** Work that can temporarily hold the viewport while its current image stays available. */
export type RenderProcessingStage = 'scene' | 'materials' | 'render' | 'lighting' | 'capture';

/** Size of the planar water mirror relative to the frame at full scale (see PlanarMirror). */
const MIRROR_SCALE = 0.5;
/** Frame time (s) beyond which an animating scene at rest cannot afford the full chain, and for how many frames in a row. */
const REST_SLOW_DT = 0.034;
/** A drawn frame slower than this (s) counts toward a run of slow frames; this many in a row are measured even while objects prepare. */
const SLOW_RUN_DT = 0.12;
const SLOW_RUN_FRAMES = 6;
/** The run ends after this many frames in a row quicker than this (s). */
const SLOW_RUN_END_DT = 0.1;
const SLOW_RUN_END_FRAMES = 4;
const REST_SLOW_FRAMES = 10;
const SHAFT_WAIT_FRAMES = 4;
const JPEG_QUALITY = 0.8;
const VIEW_NAMES: ReadonlySet<string> = new Set(['top', 'front', 'side', 'iso']);

// Scratch (per-frame paths must not allocate).
const _toonSun = new Vector3();
/** People moved from code keep animating this long after the last move in an idle editor (ms). */
const PEOPLE_DRIVEN_GRACE_MS = 4000;
const _ndc = new Vector2();
const _bounds = new Box3();
/** Vertical field of view (degrees) of the first-person walk camera. */
export const WALK_FOV = 70;
/** Height of the player's person in a baked room (m): the cast (1.74 to 1.87) looked large among the furniture. */
const ROOM_PERSON_HEIGHT = 1.7;

/** Tags of planting (never a viewpoint's subject). */
const VEGETATION_TAGS: ReadonlySet<string> = new Set(['tree', 'trees', 'plant', 'plants', 'vegetation', 'foliage', 'hedge', 'bush', 'shrub', 'shrubs', 'flora', 'cypress', 'pine', 'palm']);

/** A label from an entity name: parentheses dropped, generated names ("6 x bollard along a line", "Invisible …") refused. */
export function cleanStopName(raw: string | undefined): string | null {
  if (!raw) return null;
  const name = raw.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length < 3 || name.length > 40) return null;
  if (/^\d+\s*x\s|\balong a line\b|^invisible\b|\bboundary\b|\bbarrier\b|^entity\b/i.test(name)) return null;
  // Planting and ground cover make poor labels for a viewpoint.
  if (/\b(shrubs?|scrub|grass|tufts?|flowers?|wildflowers|ferns?|ivy|weeds|moss|row of|kerbs?|paving|pavement|scatter)\b/i.test(name)) return null;
  if (/^[a-z0-9_-]+$/.test(name) && /[-_\d]/.test(name)) return null;
  return name;
}
const _center = new Vector3();
const _up = new Vector3(0, 1, 0);
const _size = new Vector2();
const _buffer = new Vector2();
const _savedViewport = new Vector4();
const _savedScissor = new Vector4();
/** Metres in front of a hero camera, across its whole frame, that must be clear of solid surfaces. */
const LENS_CLEAR = 4;
const _savedCamPos = new Vector3();
const _savedCamQuat = new Quaternion();
const _avatarHead = new Vector3();
const _footOrigin = new Vector3();
const _down = new Vector3(0, -1, 0);
const _savedCamUp = new Vector3();
const _hits: Intersection[] = [];
const _pos = new Vector3();
const _dir = new Vector3();
const _look = new Vector3();
/** The orbit stays just above its target's level (never under the ground)... */
const ORBIT_MAX_POLAR = Math.PI * 0.495;
/** ...but a street-level look-around may raise its eyes about 20° (the peaks, a tower). */
const LOOK_MAX_PITCH = 0.35;
const _quat = new Quaternion();
const _scl = new Vector3();
/** Metres a room lamp's clip box reaches past the room's footprint (its wall centrelines). */
const ROOM_LAMP_MARGIN = 0;
/** Metres a room lamp's clip box reaches above the room's ceiling (lit through the fade, the storey above is not). */
const ROOM_LAMP_CEILING = 0.08;
/** Share of a spot light's intensity the light volume and the eye count (it lights a cone, not every direction). */
const SPOT_SHARE = 0.5;
/**
 * White-balance shift toward warm of a fully adapted interior view (grade temperature units), on top of the balance
 * that takes most of the room light's own cast out (`interiorBalance`).
 */
const INTERIOR_WARMTH = 0.45;
/** Share of the room light's own cast the interior white balance takes out (the world's `look.interiorBalance` replaces it). */
const INTERIOR_BALANCE = 1;

/**
 * What `next` changes of the building's light relative to `prev`: `geometry` when a building part changed (the baked light
 * bakes again), `light` when only a light did, null when neither.
 */
function archChangeKind(prev: WorldDoc, next: WorldDoc): 'geometry' | 'light' | null {
  if (prev.entities === next.entities) return null;
  let kind: 'geometry' | 'light' | null = null;
  for (const id in next.entities) {
    const e = next.entities[id];
    const before = prev.entities[id];
    if (e === before) continue;
    if (e?.arch || before?.arch) return 'geometry';
    if (e?.light || before?.light) kind = 'light';
  }
  for (const id in prev.entities) {
    const before = prev.entities[id];
    if (id in next.entities) continue;
    if (before?.arch) return 'geometry';
    if (before?.light) kind = 'light';
  }
  return kind;
}

/** Mean linear radiance of the upper and lower halves of an sRGB equirectangular sky map (grey without one). */
function skyHalves(map: { image: { data: unknown; width: number; height: number } } | null): { up: [number, number, number]; down: [number, number, number] } {
  const data = map?.image.data;
  const w = map?.image.width ?? 0;
  const h = map?.image.height ?? 0;
  if (!(data instanceof Uint8Array) || w < 2 || h < 2 || data.length < w * h * 4) return { up: [0.35, 0.42, 0.52], down: [0.2, 0.2, 0.18] };
  const up: [number, number, number] = [0, 0, 0];
  const down: [number, number, number] = [0, 0, 0];
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  for (let y = 0; y < h; y++) {
    // Equirectangular rows: weight by the row's solid angle (cos of the latitude).
    const lat = ((y + 0.5) / h - 0.5) * Math.PI;
    const wgt = Math.cos(lat);
    // Row 0 looks straight down (three's equirect mapping with flipY off).
    const into = y < h / 2 ? down : up;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      into[0] += lin(data[i] as number) * wgt;
      into[1] += lin(data[i + 1] as number) * wgt;
      into[2] += lin(data[i + 2] as number) * wgt;
    }
  }
  const norm = (w * h) / Math.PI;
  for (let c = 0; c < 3; c++) {
    up[c] = (up[c] as number) / norm;
    down[c] = (down[c] as number) / norm;
  }
  return { up, down };
}
/** True when an RGBA8 image is one colour (within noise): sampled sparsely, so it costs nothing. */
export function isFlat(data: Uint8Array): boolean {
  const step = Math.max(4, (Math.floor(data.length / 4 / 4096) | 0) * 4);
  for (let c = 0; c < 3; c++) {
    let lo = 255;
    let hi = 0;
    for (let i = c; i < data.length; i += step) {
      const v = data[i] as number;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (hi - lo >= 6) return false;
  }
  return true;
}

const _target = new Vector3();
const _focusTarget = new Vector3();
const _focusDir = new Vector3();
const _frustum = new Frustum();
const _viewProj = new Matrix4();
const _corner = new Vector3();
const _one = new Box3();
const _occDir = new Vector3();
const _occHits: Intersection[] = [];
/** Scatter occluder answer of {@link WorldRenderer.freeDistance}. */
const _occT = new Float64Array(1);
const _snapHits: Intersection[] = [];
const _snapPoint = new Vector3();
const _snapVertex = new Vector3();
const _snapTmp = new Vector3();
const _inv4 = new Matrix4();
const _rectCorner = new Vector3();
/** Hits closer than this to the chase target (its own body) are ignored (m). */
const OCCLUSION_NEAR = 0.25;

function isDescendant(object: Object3D, ancestor: Object3D): boolean {
  for (let o: Object3D | null = object; o; o = o.parent) if (o === ancestor) return true;
  return false;
}

/** Axis-aligned rectangle overlap (inclusive). */
export function rectsOverlap(ax0: number, ay0: number, ax1: number, ay1: number, bx0: number, by0: number, bx1: number, by1: number): boolean {
  return ax0 <= bx1 && ax1 >= bx0 && ay0 <= by1 && ay1 >= by0;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : 0;
}

/** Copy the canvas into a new 2D canvas of `w`×`h` and encode it. Must run in the same task as the render. */
/**
 * Copy the `size`×`size` square at (`sx`, `sy`) (drawing-buffer pixels, top-left origin) of
 * `source` into `out` (resized only when needed) and encode it.
 */
function grabRegion(source: HTMLCanvasElement, out: HTMLCanvasElement, sx: number, sy: number, size: number, px: number, mime: string): string {
  if (out.width !== px) out.width = px;
  if (out.height !== px) out.height = px;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.clearRect(0, 0, px, px);
  ctx.drawImage(source, sx, sy, size, size, 0, 0, px, px);
  return out.toDataURL(mime, JPEG_QUALITY);
}

/**
 * Encode RGBA8 pixels (rows bottom-up when `flipY`, as WebGL reads them) as
 * a data URL through a reused, CPU-backed 2D canvas (`willReadFrequently`:
 * a GPU-accelerated 2D canvas would wait for the GPU again when encoding).
 * The encoder runs asynchronously (`toBlob`), so even a large thumbnail
 * never blocks the page.
 */
async function encodePixels(pixels: Uint8Array, w: number, h: number, mime: string, flipY: boolean, out: HTMLCanvasElement): Promise<string> {
  if (out.width !== w) out.width = w;
  if (out.height !== h) out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D canvas unavailable');
  const image = ctx.createImageData(w, h);
  // Tight top-down rows (WebGPU pads rows to 256 bytes, WebGL2 reads bottom-up), opaque
  // (JPEG has no alpha; PNG/WebP thumbnails should not be see-through).
  normalizePixels(pixels, w, h, flipY, new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength));
  ctx.putImageData(image, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, mime, JPEG_QUALITY));
  if (!blob) return out.toDataURL(mime, JPEG_QUALITY);
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('capture encoding failed')));
    reader.onerror = () => reject(reader.error ?? new Error('capture encoding failed'));
    reader.readAsDataURL(blob);
  });
}

/** Attempts of a capture that comes back blank. */
/** Longest the first framing waits for picking trees to be built off-thread (ms); the rest finish in the background. */
const FIRST_FRAME_BVH_MS = 1200;

/** Pause after the first frame before the KTX2 transcoder is fetched ahead of need (ms). */
const KTX2_SETUP_DELAY_MS = 4000;

/** Longest the load screen waits for the first frame's shader programs to link (ms). */
const SHADER_WARMUP_MS = 15_000;
/**
 * Quiet time (ms) after the last live environment ({@link WorldRenderer.setEnvironmentOverride} with `live`) before the
 * deferred work runs: the photographed sky of the new preset, the analytic sky's reflections, the bakes, the lamps.
 */
export const LIVE_ENVIRONMENT_SETTLE_MS = 250;
/** Most often (ms) a live drag re-weights the baked volume (a CPU combine and a 3D texture upload); the lightmap follows every frame. */
export const RELIGHT_LIVE_MS = 100;
/** The view must have been still this long before idle program priming links anything (ms). */
const IDLE_PRIME_MS = 2_000;
/** Longest the preparation of a full library model holds its swap (ms). */
const UPGRADE_PREPARE_MAX_MS = 4_000;
/** Period of the CPU-copy sweep between frames (ms, see gpu/cpu-release.ts). */
const CPU_RELEASE_MS = 250;
/**
 * The warm-up compiles every object, not one per (material, layout, kind): objects that share that key still differ in
 * what makes a program (lights, receiving, light-map channels), and each one met later linked a program on the way, a
 * freeze of 1.5-5 s on an integrated GPU as a new street came into view (a hundred of them in a minute of walking).
 * Off by default: a render state for every object of a large world costs too much memory on an 8-16 GB laptop
 * (the machine swapped during loading). `globalThis.__AETHER_FULL_WARMUP = true` turns it on.
 */
const FULL_WARMUP = (globalThis as { __AETHER_FULL_WARMUP?: boolean }).__AETHER_FULL_WARMUP === true;
/**
 * Offline footage flags (`globalThis.__AETHER_CAPTURE = { on: true, lodBoost: 4 }`, set by scripts/demo/render-clean.ts):
 * a capture plans the level of detail of scatter fields and virtual geometry for a picture `lodBoost` times taller, so
 * far detail levels and distance cuts that would swap while the camera moves (a pop in the footage) sit far beyond
 * what the shot shows. Default 1 (the live planning, unchanged).
 */
function captureFlags(): { on: boolean; lodBoost: number; mirrorScale: number; shadowMapCap: number; lockEye: boolean; shadowNoise: boolean } {
  const f = (globalThis as { __AETHER_CAPTURE?: { on?: boolean; lodBoost?: number; mirrorScale?: number; shadowMapCap?: number; lockEye?: boolean; shadowNoise?: boolean } }).__AETHER_CAPTURE;
  const on = f?.on === true;
  const n = (v: number | undefined, lo: number, hi: number, d: number): number => (on && v !== undefined && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
  return { on, lodBoost: n(f?.lodBoost, 1, 16, 1), mirrorScale: n(f?.mirrorScale, 0.25, 1, MIRROR_SCALE), shadowMapCap: n(f?.shadowMapCap, 0, 8192, 0), lockEye: on && f?.lockEye === true, shadowNoise: on && f?.shadowNoise === true };
}
/** Frames after which the cached sun shadow map is drawn again whatever happened (a safety net). */
const SUN_MAP_REFRESH = 24;
/**
 * The same on the low and medium tiers: a redraw draws every caster again (two thousand draws on a street of houses, a
 * frame and a half on an integrated GPU), and every change that matters asks for one anyway; the net only catches what
 * nobody reported.
 */
const SUN_MAP_REFRESH_CHEAP = 120;
/** The safety net while the view moves under the split studio chain. */
const SUN_MAP_REFRESH_MOVING = 60;
/** Frames between redraws of the cached sun shadow map while casters animate (30 fps at 60; more on a slow GPU, see `sunMapSoftRefreshFrames`). */
const SUN_MAP_SOFT_REFRESH = 2;
/**
 * Frames between redraws of the cached sun map for a level-of-detail re-plan that followed the camera (scatter fields,
 * virtual geometry), and at rest at once. A re-plan swaps far detail levels that change a shadow by a texel at most,
 * yet asked for a redraw of every caster every few frames while the view moved (860 caster draws every 3.5 frames on a
 * hillside town: half the frame time of an integrated GPU).
 */
const SUN_MAP_VIEW_REFRESH = 30;
/** The same while the view moves under the split studio chain (2 fps at 60): animated shadows lag a little, the frame rate holds (a redraw is a frame of 5 ms more, which a 13 ms frame cannot afford often). */
const SUN_MAP_SOFT_REFRESH_MOVING = 30;
/** Assets smaller than this in every direction cast no sun shadow on the low tier (metres). */
const SMALL_CASTER_METRES = 0.9;
/** Skinned assets farther than this from the eye are not drawn on the low tier (metres). */
const FAR_ANIMAL_METRES = 55;
/** Largest image texture (px) uploaded on an integrated GPU or in low-memory mode (see gpu/texture-cap.ts). */
const INTEGRATED_TEXTURE_CAP = 512;
/** Share of the JS heap limit above which the load-time sweep (prepareSurroundings) turns through two headings only. */
const SWEEP_LEAN_HEAP_SHARE = 0.22;
/** Share above which it is skipped. */
const SWEEP_SKIP_HEAP_SHARE = 0.4;
/** Longest the first-use pass behind the load screen may take (ms). */
const FIRST_USE_MS = 15_000;
/** Time between the first-use pass's draws while objects still prepare (ms). */
const FIRST_USE_PERIOD_MS = 400;
/**
 * Projected radius (pixels of the drawn picture) under which a mesh is not drawn on an integrated GPU in the realtime
 * view: a window bar, a tile, a flower pot across the valley. Each is a draw call and its triangles for a speck.
 */
const SMALL_MESH_PX = 1.5;
/** Longest the load screen waits for the world's environment map (ms). */
const HDRI_WAIT_MS = 8_000;
/** How long late warming collects arrivals before it links them (ms). */
const LATE_ROUND_MS = 1_200;
/** Rounds of late warming. */
const LATE_ROUNDS = 5;
/** Longest one late round holds the draws (ms): the first frame is already on screen. */
const LATE_COMPILE_MS = 2_500;
/** Longest a change of quality plan waits for its programs to link off the frame before drawing anyway (ms). */
const REWARM_MS = 12_000;
/** Longest the load screen waits for the post chain to be built (ms). */
const POST_WAIT_MS = 4_000;
/** Longest the load screen waits for the leaf cards to be filled in (ms): they are made a task at a time while the programs link. */
const FOLIAGE_WAIT_MS = 3_000;
/** A replacement adding at least this many entities holds the first frame like a first world does. */
const BULK_HOLD_ENTITIES = 8;
/** Frames are held for the warm-up at most this long (ms), whatever the driver does. */
/** Wait for pending programs / preparation this long before showing a first (progressive) image, and between later bounds. */
const PROGRESSIVE_FIRST_MS = 2500;
const PROGRESSIVE_MS = 6000;
/** Spacing of progressive frames while programs still link. */
const PROGRESSIVE_EVERY_MS = 400;
/**
 * While the view moves, a world already on screen waits only this long (ms) for objects coming into view, then draws
 * every frame with what is ready: the newcomers appear as they finish instead of the picture freezing for seconds (a
 * walk down a street of furnished houses on an integrated GPU held the last image for 6 s at a time).
 */
const PROGRESSIVE_MOVING_MS = 100;
/**
 * Longest a rebuild (a change of tier or a ladder step) keeps the last complete picture (ms); then what is ready shows
 * progressively. An integrated GPU links the 40-50 programs of a new tier in 5-9 s.
 */
const REBUILD_HOLD_MS = 12_000;
/** Spacing of the unshown frames that find the objects of a rebuild (see `rebuildDiscoveryDue`). */
const REBUILD_DISCOVERY_MS = 150;
/**
 * A rebuild is over once a frame issues at least {@link REBUILD_DONE_DRAWS} of the draws of the last complete picture and
 * no more than {@link REBUILD_DONE_SHARE} of them still wait for preparation or links.
 */
const REBUILD_DONE_DRAWS = 0.9;
/** Past {@link REBUILD_HOLD_MS}, the share of the last picture's draws a hidden frame must issue before the new plan shows. */
const REBUILD_ENOUGH_DRAWS = 0.6;
/** Longest the last complete picture is kept during a rebuild whatever the new one holds (ms). */
const REBUILD_HOLD_MAX_MS = 60_000;
const REBUILD_DONE_SHARE = 0.05;
const WARMING_MAX_MS = 20_000;
const MAX_BLANK_RETRIES = 3;

/** Whether a drawn canvas is blank (see {@link pixelsAreBlank}): sampled through a 32 x 32 copy. */
function canvasIsBlank(source: HTMLCanvasElement): boolean {
  const probe = document.createElement('canvas');
  probe.width = 32;
  probe.height = 32;
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.drawImage(source, 0, 0, 32, 32);
  return pixelsAreBlank(new Uint8Array(ctx.getImageData(0, 0, 32, 32).data.buffer));
}

function grab(source: HTMLCanvasElement, w: number, h: number, mime: string): string {
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.drawImage(source, 0, 0, w, h);
  return out.toDataURL(mime, JPEG_QUALITY);
}

/** Renders World IR documents. See the module docs. */
export class WorldRenderer {
  readonly backend: BackendKind;
  readonly domElement: HTMLCanvasElement;
  private readonly scene = new Scene();
  private readonly perspective: PerspectiveCamera;
  private readonly rig: CameraRig;
  private readonly materials = new MaterialCache();
  private readonly water = new WaterSystem();
  private readonly geometries = new GeometryCache();
  private readonly models: ModelCache;
  /** KTX2 transcoding for library models with compressed twins (self-tested on first use). */
  private readonly compression: TextureCompression;
  private readonly textures: TextureCache;
  private readonly sync: SceneSync;
  /** The point lamps the renderer shades with, standing in for the entity lamps (a steady light set while a world plays). */
  private readonly lampSlots = new LampSlots();
  private readonly ghost: SceneSync;
  private readonly env: EnvironmentRig;
  private readonly highlighter = new Highlighter();
  private readonly debug = new DebugOverlay();
  private readonly avatar = new Avatar();
  /** Game feel: particle effects, camera shake, hit-stop, FOV kicks, pulses (presentation only; see `feel/`). */
  readonly fx: GameFeel;
  /** The scene's people (NPCs and the player's body). */
  private readonly characters: CharacterSystem;
  private footstepHandler: ((id: string, foot: Foot, speed: number, position: Vec3) => void) | null = null;
  private readonly frameStats = new FrameStats();
  private readonly raycaster = createRaycaster();
  private readonly occlusionRay = createRaycaster();
  /** See {@link holdQuality}. */
  private qualityHeld = false;
  /** The tier change the person asked for, until everything it affects is rebuilt (see {@link qualityTransition}). */
  private readonly transition = new QualityTransition();
  /** How the ladder began (the reason of the automatic tier, see {@link autoTierReason}). */
  private ladderStart: 'gecko' | 'heavy' | null = null;
  /** The plan changed again while a re-warm ran: warm once more when it ends. */
  private rewarmAgain = false;
  private readonly footRay = createRaycaster();
  /** Entity the chase camera follows (its own meshes never block the view). */
  private followId: EntityId | null = null;
  private readonly grow = new GrowIn();
  private growEnabled = true;
  private post: PostPipeline | null = null;
  /** Render quality (realtime, or the studio still look) and its plan. */
  private qualityPlan: QualityPlan;
  /** Progressive refinement of studio stills while the view rests. */
  private readonly refinement = new Refinement();
  /** The studio pipeline failed on this device: studio quality is unavailable. */
  private studioFailed = false;
  /** Interactive render tier: a fixed choice, or 'auto' (follows the GPU budget). */
  private tierChoice: RenderTier | 'auto' = 'auto';
  /** Load-screen text: what the load is waiting for now (stage names, never a made-up percentage). */
  private readonly onProgress: ((msg: string) => void) | null;
  /** Programs discovered by actual post/shadow passes link without blocking a draw. */
  private readonly programs: ParallelPrograms;
  /** First draws of new pipelines, one per frame once the world is shown (gpu/first-draw-pacer.ts). */
  private readonly firstDraws: FirstDrawPacer;
  /** The pre-warmed program set of the tier (null on WebGPU, without parallel linking, or opted out). */
  private readonly programCache: ProgramCache | null;
  /** Last time the view changed (a drawn frame that was not a refinement): idle work waits for a still view. */
  private viewMovedAt = 0;
  private readonly releaseShaders: () => void;
  private readonly gpuCost: ReturnType<typeof gpuFrameCost>;
  private readonly presentation: ReturnType<typeof preparePresentation>;
  private readonly preparation: RenderPreparation;
  private readonly compileTextures: { dispose(): void };
  /** The shader warm-up is running: frames are not drawn (never for longer than {@link WARMING_MAX_MS}). */
  private warming_ = false;
  private warmingSince = 0;
  private get warming(): boolean {
    return this.warming_;
  }
  private set warming(on: boolean) {
    if (on && !this.warming_) this.warmingSince = now();
    this.warming_ = on;
  }
  /** Pre-draw readiness time (ms); deferred shader work is measured in first-frame timings. */
  shaderWarmupMs = 0;
  /** What the browser says about the machine (cores, memory): weak hardware gets a cheaper automatic tier and pixel ratio. */
  private readonly hardware: HardwareHints = readHardware();
  /** Steps down the performance ladder while frames stay slow (automatic tier only). */
  private readonly governor = new PerformanceGovernor({ afterScale: 0.76 });
  private readonly adaptiveTier = new AdaptiveTier();
  /** Firefox on WebGL2 with a real GPU: nearest shadow comparison, cleared targets and a light start that climbs (gpu/gecko-safe.ts). */
  private readonly geckoSafe: boolean;
  private cuts: PerformanceCuts = cutsAt(0);
  /** A publish bake runs ({@link publishLightBake}): the light volume stays on whatever the ladder cut. */
  private publishBaking = false;
  /** The cooked package this renderer opened has baked light (a viewer loads it whatever the ladder cuts). */
  private cookedLight = false;
  /** Told when the governor gave something up: the step and what it was. */
  onPerformanceStep: ((level: number, step: string, up?: boolean) => void) | null = null;
  /** Told when the black-screen watchdog stepped down or a shader failed to build (see {@link WatchdogEvent}). */
  onWatchdog: ((e: WatchdogEvent) => void) | null = null;
  private readonly watchdog: BlackScreenWatchdog;
  private readonly watchdogOn: boolean;
  private readonly gpuLog = new GpuLogCapture();
  private uninstallGpuLog: (() => void) | null = null;
  private probe: CanvasRenderingContext2D | null = null;
  private readonly watchLog: Array<{ at: number; text: string }> = [];
  private safe = false;
  private simple = false;
  private minimal = false;
  private watchPostOff = false;
  private watchNudge = 0;
  /** User toggles of single effects (undefined keeps the tier's choice). */
  private effectOverrides: EffectOverrides = {};
  /** Effects that failed to build or draw on this device (never retried). */
  private readonly failedEffects = new Set<keyof PostEffects>();
  /** Colour-grade preset chosen by the host (null: follows the sky). */
  private gradeId: GradePresetId | null = null;
  /** The colour grade of the document's environment (null: the sky's preset). */
  private docGrade: Environment['grade'] | null = null;
  /** The look the document carries (tuned by the reviewer per world); every field, when omitted, keeps the constant of this module. */
  private docLook: Environment['look'] | null = null;
  /** `environment.exposure` as the document sets it (the sky preset's own exposure is not the author's bias). */
  private docExposure = 1;
  /** The grade preset currently applied. */
  private look: GradePreset = GRADE_PRESETS['archviz-daylight'];
  /** Called when the effective render quality changes (e.g. studio fell back to realtime). */
  onQualityChange: ((quality: RenderQuality) => void) | null = null;
  /** Architectural view modes (cutaway, exploded levels, x-ray, section) of buildings. */
  private readonly archView: ArchView;
  /** Clipping group around the scene content for the section cut (created on first use). */
  private clipGroup: (Group & { enabled: boolean; clippingPlanes: Plane[] }) | null = null;
  private clipLoading = false;
  /** Section plane: keeps y ≤ constant. */
  private readonly sectionPlane = new Plane(new Vector3(0, -1, 0), 0);
  private wasGrowing = false;
  /** Baked sky visibility and bounce light of the world's buildings (see `view/light-volume-controller.ts`). */
  private readonly lightVolume = new LightVolumeController(() => this.gatherLightVolume(), {
    settled: () => this.syncing === 0 && !this.grow.active && !this.disposed,
    onUpload: () => this.onLightVolume(),
  });
  /**
   * Baked per-surface light of the buildings (see `view/lightmap-controller.ts`): applied on top of the volume's light node, which
   * it replaces for the surfaces it covers. Built after the volume, whose bake it needs.
   */
  private readonly lightmap: LightmapController;
  /** What the world asks of its baked light (`environment.lightBake`: the publish bake's quality, or off). */
  private lightBake: { quality: 'off' | LightmapQuality; samples?: number } | undefined;
  /** {@link WorldRendererOptions.bakedLight}. */
  private bakedLightRole: 'editor' | 'viewer' = 'editor';
  /** The editor shows a baked preview ({@link previewBakedLight}). */
  private previewing = false;
  /** When the volume was last re-weighted during a live drag (ms). */
  private relightAt = -1e9;
  private relightTimer: ReturnType<typeof setTimeout> | null = null;
  /** Mean radiance of the sky map's halves, by map and version (reading the map is a pass over its pixels). */
  private skyHalvesMemo: { map: unknown; version: number; v: ReturnType<typeof skyHalves> } | null = null;
  /** Soft footprints under the furniture of buildings (see `view/contact-shadows.ts`). */
  private readonly contact = new ContactShadows();
  /** Scene syncs still generating geometry (the light volume waits for them). */
  private syncing = 0;
  /** Reused 2D canvas for critique-view crops (released on dispose). */
  private viewCanvas: HTMLCanvasElement | null = null;
  /** CPU-backed canvas that encodes asynchronous captures. */
  private encodeCanvas: HTMLCanvasElement | null = null;
  /**
   * Reused targets of asynchronous captures by size (see {@link renderToPixels}),
   * normally at most two within a byte budget; active readbacks can temporarily exceed it.
   */
  private readonly captureTargets = new CaptureTargets();
  /** Asynchronous readback failed once on this device: captures use the synchronous canvas path. */
  private asyncCaptureFailed = false;
  private boundsDirty = true;
  /** Something visible changed since the last drawn frame (on-demand rendering). */
  private readonly frameInvalidation = new FrameInvalidation();
  private get needsDraw(): boolean {
    return this.frameInvalidation.dirty;
  }
  /** Any content or view-state change that asks for a frame also asks for a fresh sun shadow map (see {@link cacheSunMap}). */
  private set needsDraw(on: boolean) {
    if (on) {
      this.frameInvalidation.change();
      this.sunMapDirty = true;
      const trace = (globalThis as { __AETHER_DIRTY_TRACE?: Map<string, number> }).__AETHER_DIRTY_TRACE;
      if (trace) { const at = (new Error().stack ?? '').split('\n').slice(2, 5).map((x) => x.trim().split(' ')[1]).join(' < '); trace.set(at, (trace.get(at) ?? 0) + 1); }
    }
    else this.frameInvalidation.clear();
  }
  /** The sun's shadow map no longer matches the scene: content changed. */
  private sunMapDirty = true;
  /** Casters that animate or re-plan with the view (people, wind, scatter fields): the map follows them at a lower rate. */
  private sunMapSoft = false;
  /** Scatter fields or virtual geometry re-planned with the view since the sun map was drawn (see SUN_MAP_VIEW_REFRESH). */
  private sunMapView = false;
  /** Frames since the sun's shadow map was drawn. */
  private sunMapAge = 0;
  /** The sun light, map size and fitted frustum the map was drawn for. */
  private sunMapKey: object | null = null;
  private readonly sunMapSig = new Float64Array(14);
  private debugDirty = false;
  private sinceRefit = REFIT_INTERVAL;
  private framed = false;
  /** Sphere of the meaningful content (refreshed with the bounds). */
  private framing: Framing | null = null;
  private disposed = false;
  private lost = false;
  private lowMemory = false;
  private budget: RenderBudget;
  /** GPU description and class (drives {@link budget}). */
  readonly gpu: Readonly<GpuInfo & { tier: GpuTier }>;
  /** Generator output cache owned by this renderer (null with a custom geometry source). */
  private readonly generatorCache: GeneratorCache | null;
  /** Worker for built-in generators (null in Node or when disabled). */
  private readonly compute: ComputeClient | null;
  /** Generation lanes (built-in generators, validation and preparation of sandbox output, the geometry cache). */
  private readonly genPool: GenPool | null;
  /** The sandbox custom generators run in (the editor's publish generates outputs the lanes skipped: {@link storeOutputsForCook}). */
  private cookSandbox: SandboxRunner | null = null;
  /** Extra pixel-ratio cap from the options (or {@link setPixelRatioCap}). */
  private ratioCap: number;
  private cssWidth = 1;
  private cssHeight = 1;
  /** Bumped whenever the post pipeline is dropped, so a late async creation is discarded. */
  private postGen = 0;
  /** The user/host wants adaptive resolution (the studio quality suspends it). */
  private adaptiveWanted = true;
  private postPending = false;
  /** The pipeline of the other phase (motion / rest of the split studio chain), kept built so the switch costs nothing. */
  private postStash: PostPipeline | null = null;
  /** The sun shadow map edge each pipeline with shafts was built against. */
  private readonly postBuiltSize = new WeakMap<PostPipeline, number>();
  /** The view has rested long enough for the full chain (always true for plans that do not split). */
  private atRest = true;
  /** The load sweep draws with the motion phase of a split chain (see prepareSurroundings). */
  private sweepMotion = false;
  /** The phase of a split chain to draw whatever the view does (the first-use pass behind the load screen; null: as the view says). */
  private phaseOverride: 'rest' | 'motion' | null = null;
  /** Post-chain programs link off the frame, the draw skipped meanwhile (the first-use pass: nothing on screen to keep). */
  private linkPostAsync = false;
  /** The first-use pass under way (see {@link prepareFirstUse}). */
  private firstUse: Promise<void> | null = null;
  /** Programs in use when the last first-use pass ended clean. */
  private firstUsePrograms = -1;
  /** What the first-use passes did (diagnostics): rounds, draws, draws put off while a phase's chain was built, times. */
  readonly firstUseStats = { rounds: 0, draws: 0, waits: 0, clean: false, startedAt: 0, endedAt: 0 };
  /** The current motion phase has displayed an actual completed frame. */
  private motionFrameReady = false;
  /** Measurement hook (tests): true draws every frame with the lean surface shading, null follows the view's motion. */
  forceLean: boolean | null = null;
  private lastChangeAt = 0;
  /** Adaptive scale in force before the view rested (restored when it moves again). */
  private motionScale = 1;
  private readonly onContextLost: ((info: ContextLossInfo) => void) | undefined;
  /** Draw counters of the last frame actually drawn (stable while on-demand rendering idles). */
  private lastDrawCalls = 0;
  private framesDrawn = 0;
  /** Frame-time driven resolution scale (see {@link AdaptiveResolution}). */
  private readonly adaptive = new AdaptiveResolution(MOTION_PROFILES.smooth.opts);
  /** Frame rate first by default (published games, the studio's default setting); `setMotionProfile('sharp')` holds 30 fps sharper. */
  private motionProfile: MotionProfile = 'sharp';
  /** The previous animation frame drew (continuous rendering streak). */
  private drewLastFrame = false;
  private lastTriangles = 0;
  private readonly orbit: OrbitControlsLike | null;
  /** Editor transform gizmo (created on first use). */
  private gizmo: SelectionGizmo | null = null;
  /** Invisible handle the component gizmo drags (mesh editing). */
  private componentHandle: Group | null = null;
  /** Editor overlays: mesh components, brush ring, joints. */
  private readonly editOverlay = new EditOverlay();
  /** Ghost re-enactment of the last verification run (lazily creates its own ghost sync). */
  private readonly proof: ProofReplay;
  private readonly ghostRun = new GhostRun();
  private proofSync: SceneSync | null = null;
  /** Corner-bracket plan marks drawn around newly built objects before they grow in. */
  private readonly blueprint = new BlueprintMarks();
  private blueprintEnabled = true;
  /** Block terrain layer (loaded lazily for voxel worlds). */
  private voxelLayer: VoxelLayer | null = null;
  private voxelLoading: Promise<VoxelLayer> | null = null;
  private voxelVersion = -1;
  /** Last pointer position over the canvas in NDC (gizmo snapping). */
  private readonly pointerNdc = new Vector2();
  /** Cinematic camera path drawn over the viewport (publishing). */
  private readonly pathOverlay = new PathOverlay();
  /** An exclusive capture (video / still export) owns the drawing buffer: the viewport does not draw. */
  private captureActive = false;
  /** Viewport size requested while a capture ran (applied when it ends). */
  private pendingResize: [number, number] | null = null;
  /** The running capture session (ended on dispose). */
  private capture: CaptureSession | null = null;
  /** Direct camera input ends a fly-through. */
  private readonly onUserCamera = (): void => {
    if (this.rig.touring) this.rig.stopTour();
  };
  private readonly onPointerMove = (e: PointerEvent): void => {
    const rect = this.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.pointerNdc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  };

  private constructor(
    private readonly renderer: WebGPURenderer,
    canvas: HTMLCanvasElement,
    backend: BackendKind,
    controls: OrbitControlsLike | null,
    camera: PerspectiveCamera,
    opts: RendererOptions,
    gpu: GpuInfo,
  ) {
    this.compileTextures = prepareCompileTextures(renderer);
    // Before parallelPrograms: its link path must see shaders compiled again after release.
    this.releaseShaders = installShaderRelease(renderer.backend as unknown as Parameters<typeof installShaderRelease>[0]);
    // Programs of pipelines three let go (a tier change rebuilds every lit material) are deleted, not kept beside the new ones.
    const releasePipelines = installPipelineRelease(renderer.backend as unknown as Parameters<typeof installPipelineRelease>[0], (renderer as unknown as { _pipelines?: Parameters<typeof installPipelineRelease>[1] })._pipelines);
    // The tier's program set, linked ahead of need while the world is generated (gpu/program-cache.ts). WebGL2 only:
    // WebGPU builds its pipelines off the frame.
    const glBackend = renderer.backend as unknown as { gl?: WebGL2RenderingContext; parallel?: { COMPLETION_STATUS_KHR: number } | null; isWebGPUBackend?: boolean };
    this.programCache = glBackend.isWebGPUBackend !== true && glBackend.gl && glBackend.parallel && (globalThis as { __AETHER_PROGRAM_CACHE?: boolean }).__AETHER_PROGRAM_CACHE !== false ? new ProgramCache(glBackend.gl, glBackend.parallel, opts.cooked ? opts.cooked.programStore(indexedDbProgramStore()) : indexedDbProgramStore()) : null;
    const lazyStages = this.programCache ? installLazyStages(renderer.backend as unknown as Parameters<typeof installLazyStages>[0], this.programCache) : () => undefined;
    const releaseShaders = this.releaseShaders;
    this.releaseShaders = () => { lazyStages(); releasePipelines(); releaseShaders(); };
    this.programs = parallelPrograms(renderer.backend as unknown as Parameters<typeof parallelPrograms>[0], () => this.requestPreparedFrame(false), e => log.warn(`parallel shader linking failed: ${errorMessage(e)}`), this.programCache);
    this.attachProbe();
    this.firstDraws = installFirstDrawPacer(renderer.backend as unknown as Parameters<typeof installFirstDrawPacer>[0], {
      frame: () => this.framesDrawn,
      active: () => !this.loadingScreen && this.framesDrawn > 0 && !this.captureActive && !this.tracing,
      again: () => {
        if (!this.disposed) this.needsDraw = true;
      },
    });
    this.gpuCost = gpuFrameCost(renderer.backend as unknown as Parameters<typeof gpuFrameCost>[0]);
    const webgpuBackend = (renderer.backend as unknown as { isWebGPUBackend?: boolean }).isWebGPUBackend === true;
    // Opt-in (`__AETHER_SLICED_UPLOAD = true`): in runs that load two heavy worlds in one page, buffers handed to three this
    // way ended in draws with no vertex buffer bound (GL_INVALID_OPERATION) and missing pieces; see docs/PERFORMANCE.md.
    const uploads = (globalThis as { __AETHER_SLICED_UPLOAD?: boolean }).__AETHER_SLICED_UPLOAD === true ? slicedUploads(renderer.backend) : null;
    this.slicedUploads = uploads;
    this.uploadStreamer = uploads && (globalThis as { __AETHER_UPLOAD_AHEAD?: boolean }).__AETHER_UPLOAD_AHEAD !== false ? new UploadStreamer(this.scene as never, { step: (g) => uploads.step(g), budget: this.frameBudget, blocked: () => this.programs.pending > 0 }) : null;
    // Render-only geometry gives its CPU arrays back once uploaded (gpu/cpu-release.ts). On a timer as well as each frame: during
    // the load the preparation queue uploads most of it without a frame being drawn.
    this.cpuReleaseTimer = setInterval(() => { if (!this.disposed && !this.lost) sweepUploads(renderer.backend); }, CPU_RELEASE_MS);
    // Before the preparation queue: it draws through the `_renderObjectDirect` it finds (gpu/quantized-geometry.ts).
    installGpuQuantize(renderer);
    trackAttributeOwner(renderer);
    this.preparation = deferRenderPreparation(renderer, {
      ready: () => this.requestPreparedFrame(),
      error: e => log.warn(`render preparation failed: ${errorMessage(e)}`),
      // WebGL only: there uploads queued behind a linking program wait in the GL command queue. WebGPU builds pipelines
      // off the queue, and with some always building, blocking left 3,000 objects waiting through a whole load.
      blocked: () => !webgpuBackend && this.programs.pending > 0,
      // Behind the load screen nothing needs a smooth frame: prepare in long slices (see setLoading).
      // A per-frame budget (streaming/frame-budget.ts): 2 ms a frame while the view moves, 8 ms at rest, long slices behind the
      // load screen.
      sliceMs: () => this.frameBudget.sliceMs(),
      delayMs: () => this.frameBudget.delayMs(),
      spent: (ms) => this.frameBudget.spend(ms),
      ...(uploads ? { upload: (g: unknown) => uploads.step(g) } : {}),
      atomic: draw => this.programs.synchronous(draw),
    });
    this.presentation = preparePresentation(renderer, () => this.restReveal > 0 || (!this.progressive && (this.preparation.pending > 0 || this.programs.pending > 0)));
    this.backend = backend;
    this.domElement = canvas;
    this.perspective = camera;
    this.gpu = Object.freeze({ description: gpu.description, tier: classifyGpu(gpu.description), report: gpu.report });
    this.geckoSafe = geckoSafePath(backend, gpu.description);
    this.lowMemory = opts.lowMemory === true || opts.lowPower === true;
    this.lightmap = new LightmapController(this.lightVolume.light, {
      gather: () => this.gatherLightmap(),
      gatherBuilt: () => this.gatherLightmap(true),
      volume: () => (this.lightVolume.baking ? null : this.lightVolume.bakedVolume),
      settled: () => this.syncing === 0 && !this.grow.active && !this.disposed,
      onChange: () => this.onLightmap(),
      attach: (source) => this.sync.setLightmapSource(source),
      onStatus: (st) => opts.onLightmapStatus?.(st),
      autoLoad: () => this.bakedLightRole === 'viewer' && this.lightBake?.quality !== 'off',
      bakeAllowed: opts.bakedLight !== 'viewer',
      autoQuality: () => this.lightmapAutoQuality(),
      staticBase: opts.cooked?.lightmapBase ?? opts.lightmapBase ?? null,
    });
    this.bakedLightRole = opts.bakedLight ?? 'editor';
    // The cooked package's volume sits beside its lightmap.
    this.lightVolume.setStaticBase(opts.cooked?.lightmapBase ?? null);
    this.cookedLight = !!opts.cooked?.lightmapBase;
    this.watchdogOn = opts.watchdog !== false;
    // `globalThis.__aetherWatchdog` (tests): shorter waits than a person would sit through.
    this.watchdog = new BlackScreenWatchdog(opts.watchdog === false ? {} : (opts.watchdog ?? (globalThis as { __aetherWatchdog?: Partial<WatchdogOptions> }).__aetherWatchdog));
    this.gpuLog.onShaderFailure = (text) => this.shaderFailed(text);
    if (this.watchdogOn && typeof console !== 'undefined') this.uninstallGpuLog = this.gpuLog.install();
    this.budget = this.budgetFor(this.lowMemory);
    // Integrated GPUs keep textures in system memory: image maps above INTEGRATED_TEXTURE_CAP are uploaded at that size.
    capTextureSize(renderer, this.gpu.tier === 'integrated' || this.gpu.tier === 'unknown' || this.lowMemory ? INTEGRATED_TEXTURE_CAP : 0);
    this.adaptive.configure(motionOptions(this.motionProfile, this.gpu.tier));
    this.adaptive.enabled = opts.adaptiveResolution !== false;
    this.adaptiveWanted = this.adaptive.enabled;
    // The second texture lookup that hides texture repeats costs fill rate: not on software rasterisers or in low-memory mode.
    // Nor where the automatic tier is `low` (weak hardware): each of these lookups is hundreds of lines of the lit shader,
    // and a lit program is what a weak machine spends its load time linking.
    // `globalThis.__AETHER_RICH` (tests): true builds the rich finish shaders on a software rasteriser, to check them on a backend.
    const richMaterials = (globalThis as { __AETHER_RICH?: boolean }).__AETHER_RICH === true || (this.gpu.tier !== 'software' && !this.lowMemory && this.autoTierNow() !== 'low');
    this.materials.antiTile = richMaterials;
    this.materials.groundDetail = richMaterials;
    // The layered terrain blends four photographed surfaces per pixel: also not on software rasterisers.
    this.materials.layeredTerrain = richMaterials;
    // Surface layers and shader expressions: the cheap subset where the rich finishes are off, otherwise the automatic tier.
    this.materials.shadeTier = richMaterials ? this.autoTierNow() : 'low';
    // Leaf cards: 2 × 2 variants of 256 px per atlas (128 px in low-memory mode), composed from photographed leaves.
    if (this.lowMemory) this.materials.foliage.configure(256);
    this.materials.foliage.usePhotos(opts.foliageUrl === undefined ? '/foliage/' : opts.foliageUrl);
    this.materials.foliage.onChange = () => {
      this.needsDraw = true;
    };
    // Water: waves and sky on software rasterisers, depth absorption, refraction and foam on GPUs (the planar mirror, tier high, is opt-in).
    const forcedWater = (globalThis as { __WATER_TIER?: string }).__WATER_TIER;
    const autoWater = waterTierFor(this.gpu.tier, this.lowMemory, false);
    // WebGPU cannot copy a multisampled depth buffer (the WebGL2 way of reading the scene behind the water), so there the
    // standard and high tiers read the scene the renderer draws without the water (see scene-backdrop.ts).
    this.materials.backdropWater = backend === 'webgpu';
    this.materials.waterTier = forcedWater === 'off' ? null : forcedWater === 'simple' || forcedWater === 'standard' || forcedWater === 'high' ? forcedWater : autoWater;
    this.onProgress = opts.onProgress ?? null;
    this.ratioCap = Number.isFinite(opts.pixelRatioCap) && (opts.pixelRatioCap as number) > 0 ? (opts.pixelRatioCap as number) : Number.POSITIVE_INFINITY;
    this.onContextLost = opts.onContextLost;
    this.rig = new CameraRig(camera, controls);
    this.orbit = controls;
    this.rig.occlusionSink = (from, to, out) => this.freeDistance(from, to, out);
    this.generatorCache = opts.geometrySource ? null : new GeneratorCache(256, this.budget.generatorCacheBytes);
    // Built-in generators run in the compute worker (heavy sculptures never block the page).
    this.compute = !opts.geometrySource && typeof Worker !== 'undefined' && opts.workerGeneration !== false ? new ComputeClient({ idleTimeoutMs: 30_000 }) : null;
    const compute = this.compute;
    // Half as many trusted lanes as sandbox workers: they validate, prepare and cache, the sandbox does the heavy part.
    this.genPool = compute ? new GenPool({ lanes: Math.min(4, Math.ceil(generationLanes() / 2)) }) : null;
    if (this.genPool) (globalThis as { __aetherGenStats?: unknown }).__aetherGenStats = this.genPool.stats;
    // A cooked world reads its geometry from the package; the cook's own recording run (`__AETHER_COOK_RECORD`, set by
    // scripts/cook.ts) keeps every output in the geometry cache, however cheap.
    const cookRecord = (globalThis as { __AETHER_COOK_RECORD?: boolean }).__AETHER_COOK_RECORD === true;
    if (this.genPool && opts.cooked && opts.onCookMismatch) this.genPool.onCookMismatch(opts.onCookMismatch);
    if (this.genPool && (opts.cooked || cookRecord)) this.genPool.setCook({ ...(cookRecord ? { keepAll: true } : {}), ...(opts.cooked ? { index: opts.cooked.laneIndex } : {}) });
    this.cookSandbox = opts.sandbox ?? null;
    const source =
      opts.geometrySource ??
      createProcgenGeometrySource({
        ...(opts.sandbox ? { sandbox: opts.sandbox } : {}),
        ...(this.generatorCache ? { cache: this.generatorCache } : {}),
        ...(this.genPool ? { pool: this.genPool } : compute ? { builtin: (g: string, p: Record<string, Json>, seed: number) => compute.generate(g, p, seed) } : {}),
      });
    // Finish textures (architecture) synthesise in the compute worker and redraw when they land.
    this.materials.finishes.configure({
      ...(compute ? { synth: (f, size) => compute.finish(f, size) } : {}),
      onUpdate: () => {
        this.needsDraw = true;
      },
      size: this.budget.finishTextureSize,
    });
    this.compression = new TextureCompression(renderer, opts.transcoderPath === undefined ? DEFAULT_TRANSCODER_PATH : opts.transcoderPath);
    trackCompressedTextureBytes(renderer);
    this.models = new ModelCache(opts.modelLoader ?? createGltfModelLoader({ compression: this.compression }));
    this.textures = new TextureCache(opts.textureSource ?? createTextureSource());
    const common = { source, materials: this.materials, geometries: this.geometries, models: this.models, textures: this.textures };
    this.characters = new CharacterSystem({
      models: this.models,
      shadows: opts.shadows !== false,
      onFootstep: (id, foot, speed, p) => this.footstepHandler?.(id, foot, speed, [p.x, p.y, p.z]),
      // A torch in a hand burns: the fire follows the flame through every animation.
      onProp: (id, prop) => this.fx?.propEmitter(id, prop?.flame ?? null),
    });
    this.avatar.setSystem(this.characters);
    this.ghostRun.setSystem(this.characters);
    this.sync = new SceneSync({
      ...common,
      liteModels: () => this.lowMemory || this.gpu.tier === 'software' || this.autoTierNow() === 'low',
      // Large library models show their light copy first; the full files load once the first picture is up (see
      // holdModelUpgrades), nearest first, and are prepared before they replace the copy.
      modelUpgrades: {
        allowed: () => !this.disposed && !this.lost && !this.loadingScreen && !this.upgradesHeld && this.framesDrawn > 0,
        resting: () => now() - this.viewMovedAt > IDLE_PRIME_MS,
        prepare: (content) => this.prepareUpgrade(content),
      },
      characters: this.characters,
      maxInstances: opts.maxInstances ?? this.budget.maxInstances,
      staticBatching: opts.staticBatching !== false,
      backgroundMerges: true,
      // A caster culled from the view for being far or small keeps casting from its cell's batch.
      cellShadows: { layers: [1, 1 << SMALL_MESH_LAYER, 1 << FAR_INTERIOR_LAYER], budgetMs: () => this.frameBudget.sliceMs() },
      fields: opts.fields === false ? false : { maxInstances: this.budget.fieldInstances, triangles: this.budget.fieldTriangles },
      // Low-memory mode keeps no hierarchy cache beyond the meshes on screen.
      virtual: opts.virtualGeometry === false ? false : { triangles: this.budget.virtualTriangles, dag: { cacheBytes: this.lowMemory ? 0 : 96 * 1024 * 1024 } },
      onBatchesChanged: () => this.requestPreparedFrame(false),
      onContentChanged: () => {
        this.boundsDirty = true;
        this.debugDirty = true;
        this.needsDraw = true;
        this.archView?.invalidate();
      },
    });
    // The sun's depth pass draws static casters per grid cell; their own meshes are skipped there (see cell-shadow-batches).
    // It draws a scatter field's levels through their coarser stand-ins, and skips the levels themselves (see scatter-field).
    const cellSkip = shadowSkipTest(() => this.sync.cellShadowBatches);
    const fieldMask = 1 << FIELD_SHADOW_LAYER;
    installShadowSkip(this.renderer, (object, camera) => cellSkip(object, camera) || ((camera.layers.mask & fieldMask) !== 0 && fieldShadowSkipped(object)));
    this.ghost = new SceneSync({
      ...common,
      variant: 'ghost',
      maxInstances: 50_000,
      fields: false,
      virtual: false,
      onContentChanged: () => {
        this.needsDraw = true;
      },
    });
    this.archView = new ArchView(this.sync);
    this.growEnabled = opts.growIn !== false;
    this.blueprintEnabled = this.growEnabled && opts.blueprint !== false;
    this.proof = new ProofReplay(() => {
      if (!this.proofSync) {
        this.proofSync = new SceneSync({ ...common, variant: 'proof', maxInstances: 5_000, fields: false, virtual: false, onContentChanged: () => (this.needsDraw = true) });
        this.scene.add(this.proofSync.root);
        this.proof.ghostsIfCreated = this.proofSync;
      }
      return this.proofSync;
    }, (id) => this.sync.object(id));
    this.sync.setLightBudget(FORWARD_LIGHTS[this.gpu.tier]);
    this.env = new EnvironmentRig(this.materials, opts.shadows !== false, opts.hdriSource);
    this.env.onAsyncChange = () => {
      this.needsDraw = true;
    };
    this.qualityPlan = qualityPlan('realtime', this.budget, this.gpu.tier === 'software', this.autoTierNow());
    this.env.sun.shadow.radius = this.qualityPlan.shadowRadius;
    this.env.setAutoHdri(this.qualityPlan.tier === 'high' || this.qualityPlan.tier === 'ultra');
    this.env.shadowMapCap = this.budget.shadowMapCap;
    this.fx = new GameFeel(this.scene, this.qualityPlan.tier, this.lowMemory, { object: (id) => this.sync.object(id) });
    this.scene.add(this.env.group, this.sync.root, this.ghost.root, this.highlighter.group, this.debug.group, this.avatar.group, this.editOverlay.group, this.proof.group, this.ghostRun.group, this.blueprint.group, this.pathOverlay.group, this.lightVolume.light, this.contact.mesh, this.lampSlots.group);
    canvas.addEventListener('pointermove', this.onPointerMove, { passive: true });
    canvas.addEventListener('pointerdown', this.onUserCamera, { passive: true });
    canvas.addEventListener('wheel', this.onUserCamera, { passive: true });
  }

  /** Create a renderer on `canvas` (WebGPU when possible, else WebGL2). */
  static async create(canvas: HTMLCanvasElement, opts: RendererOptions = {}): Promise<WorldRenderer> {
    const fields = warmProceduralFields();
    const lowMemory = opts.lowMemory === true || opts.lowPower === true;
    const { renderer, backend, gpu } = await createGpuRenderer(canvas, {
      preference: opts.backend ?? (opts.preferWebGPU === false ? 'webgl2' : 'auto'),
      ...(opts.backendReason ? { forcedReason: opts.backendReason } : {}),
      // MSAA is fixed at context creation: low-memory mode starts without it.
      antialias: opts.antialias !== false && !lowMemory,
      shadows: opts.shadows !== false,
      pixelRatioCap: 1,
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });
    installRenderPatches(renderer);
    void installLodBias();
    const width = Math.max(1, canvas.clientWidth || canvas.width || 1);
    const height = Math.max(1, canvas.clientHeight || canvas.height || 1);
    const camera = new PerspectiveCamera(55, width / height, 0.1, SKY_RADIUS * 2.5);
    camera.position.set(12, 9, 16);
    camera.lookAt(0, 1, 0);
    let controls: OrbitControlsLike | null = null;
    let onControlsChange: ((listener: () => void) => void) | null = null;
    try {
      const { OrbitControls } = await import('three/addons/controls/OrbitControls.js');
      const c = new OrbitControls(camera, canvas);
      c.target.set(0, 1, 0);
      c.maxPolarAngle = ORBIT_MAX_POLAR;
      c.minDistance = 0.5;
      c.maxDistance = SKY_RADIUS * 0.8;
      controls = c;
      onControlsChange = (listener) => c.addEventListener('change', listener);
    } catch (e) {
      log.warn(`orbit controls unavailable: ${errorMessage(e)}`);
    }
    // What only the GPU renderer provides for lights: IES-profile spots now, rectangular-light tables on first use.
    try {
      const three = await import('three/webgpu');
      registerLightSupport({
        ies: three.IESSpotLight as unknown as IesSpotLightCtor,
        loadArea: async () => {
          const lib = await import('three/addons/lights/RectAreaLightTexturesLib.js');
          three.RectAreaLightNode.setLTC(lib.RectAreaLightTexturesLib.init());
        },
      });
    } catch (e) {
      log.warn(`IES and area lights unavailable: ${errorMessage(e)}`);
    }
    // The baked light volume of buildings is a light type of its own: tell the node renderer how to shade it.
    try {
      renderer.library.addLight(LightVolumeNode, LightVolume);
      renderer.library.addLight(RoomLampNode, RoomLamp);
      renderer.library.addLight(RoomSpotNode, RoomSpot);
      renderer.library.addLight(LampSetNode, LampSet);
    } catch (e) {
      log.warn(`light volume unavailable: ${errorMessage(e)}`);
    }
    (renderer as unknown as { setOpaqueSort(f: (a: SortItem, b: SortItem) => number): void }).setOpaqueSort(opaqueSort);
    await fields;
    const wr = new WorldRenderer(renderer, canvas, backend, controls, camera, opts, gpu);
    // A lost device/context stops drawing and tells the host (three's default only logs an error).
    renderer.onDeviceLost = (info: { message?: unknown }) => wr.handleContextLost(typeof info?.message === 'string' ? info.message : 'unknown reason');
    // User camera input marks the next on-demand frame dirty.
    // The view moved: a frame, not a new sun shadow map (the content-fitted map does not depend on the camera; cascades
    // re-fit themselves). requestRender() would draw every caster again on every frame of an orbit.
    onControlsChange?.(() => wr.requestViewFrame());
    wr.resize(width, height);
    if (opts.safeMode === true) wr.setSafeMode(true);
    else wr.startCautiously();
    // The tier's program set links while the world is still being generated: its pipelines then take them as they are.
    if (wr.qualityPlan.quality === 'realtime' && !wr.simple) void wr.programCache?.prewarm(wr.qualityPlan.programTier);
    if (wr.budget.post) {
      const want = wr.wantedEffects();
      if (want) {
        // Shafts march a shadow map that exists only after the first draw: the pipeline is then built by the first frames.
        if (!want.shafts || wr.env.shaftLight) {
          wr.post = await createPostPipeline(renderer, wr.scene, camera, 0.4, postQualityOf(want) ?? 'standard', { effects: want, sun: wr.env.shaftLight ?? wr.env.sun, contactLight: wr.env.sun, satsueiSun: () => wr.satsueiSun(), restFreeze: wr.qualityPlan.quality === 'realtime' });
          wr.applyLook();
        }
      }
    }
    opts.onProgress?.(`Renderer ready (${backend}, ${wr.gpu.tier} GPU)`);
    return wr;
  }

  /**
   * Hold (true) or release the full-file upgrades of light library models (scene-sync `modelUpgrades`): a host whose
   * cover stays up after the world is loaded (a guide getting ready) holds them so the full files do not compete with
   * what the first view still needs. They are held while the load screen is up anyway.
   */
  holdModelUpgrades(on: boolean): void {
    this.upgradesHeld = on;
  }

  /** Light library models waiting for, or loading, their full file. */
  get modelUpgradesPending(): number {
    return this.sync.upgradesPending;
  }

  /**
   * The full-file upgrades of light library models: copies queued since the world loaded (`total`) and those done
   * (`done`: downloaded, transcoded, their textures uploaded and programs linked, and swapped in; or failed, keeping the
   * light copy). `done === total` (0 of 0 when nothing upgrades) once none is waiting or loading.
   */
  modelUpgradeProgress(): { done: number; total: number } {
    return this.sync.upgradeProgress();
  }

  /**
   * Weighted fractional progress (0..1) of the same upgrades: files count for their bytes, a file loading for its stage
   * (download by real bytes, decode and prepare, swap); 1 when nothing upgrades.
   */
  modelUpgradeFraction(): number {
    return this.sync.upgradeFraction();
  }

  /**
   * Prepare a full library model before it replaces its light copy: its programs link and its textures upload in the
   * scene pass, off the scene graph (every mesh, in view or not), so the first frame that draws it does not wait for it.
   * Bounded: a compile that never settles lets the swap go ahead after {@link UPGRADE_PREPARE_MAX_MS}.
   */
  private prepareUpgrade(content: Object3D): Promise<void> {
    if (this.disposed || this.lost) return Promise.resolve();
    const culled: Object3D[] = [];
    content.traverse((o) => {
      if (o.frustumCulled) {
        o.frustumCulled = false;
        culled.push(o);
      }
    });
    const endJob = pj('prepare');
    const t0 = pb();
    content.updateMatrixWorld(true);
    let compiling: Promise<unknown>;
    try {
      compiling = Promise.resolve(this.compileInScenePass(() => this.renderer.compileAsync(content, this.perspective, this.scene)));
    } catch (e) {
      compiling = Promise.reject(e);
    } finally {
      for (const o of culled) o.frustumCulled = true;
      pe('prepare', t0);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([compiling.then(() => undefined), new Promise<void>((resolve) => (timer = setTimeout(resolve, UPGRADE_PREPARE_MAX_MS)))]).finally(() => {
      clearTimeout(timer);
      endJob();
    });
  }

  private probed = false;

  /**
   * `?perf=1`: wrap the frame, the draw, the program links and the texture uploads of this renderer in spans for the
   * diagnostic overlay (@aether/core perf-probe). A no-op unless the overlay is installed; safe to call again.
   */
  attachProbe(): void {
    if (this.probed || !perfOn()) return;
    this.probed = true;
    type Fn = (...a: unknown[]) => unknown;
    const wrap = (o: object | undefined, name: string, kind: string, detail?: (a: unknown[]) => string | undefined): void => {
      const rec = o as Record<string, Fn> | undefined;
      const f = rec?.[name];
      if (typeof f !== 'function') return;
      rec![name] = function (this: unknown, ...a: unknown[]): unknown {
        const t0 = pb();
        try {
          return f.apply(this, a);
        } finally {
          pe(kind, t0, detail?.(a));
        }
      };
    };
    const size = (a: unknown[]): string | undefined => {
      const t = a[0] as { image?: { width?: number; height?: number }; mipmaps?: Array<{ width: number; height: number }> } | undefined;
      const w = t?.mipmaps?.[0]?.width ?? t?.image?.width;
      const h = t?.mipmaps?.[0]?.height ?? t?.image?.height;
      return w ? `${w}x${h}` : undefined;
    };
    wrap(this, 'render', 'frame');
    wrap(this.renderer, 'render', 'draw');
    const be = this.renderer.backend as object;
    for (const n of ['createProgram', 'createRenderPipeline', 'createComputePipeline', '_completeCompile']) wrap(be, n, 'compile');
    for (const n of ['createTexture', 'updateTexture', 'generateMipmaps']) wrap(be, n, 'upload', size);
  }

  /**
   * Milliseconds since adaptive resolution or the performance ladder last moved (Infinity: never). A move rebuilds what
   * the picture is made of (the ladder's steps link new programs, which show as a long run of slow frames), so a host
   * about to ask for smooth motion (the guided tour) waits for the picture to settle first.
   */
  get msSinceQualityMove(): number {
    return now() - this.qualityMovedAt;
  }

  /** What the `?perf=1` overlay shows of this renderer (cheap; plain values). */
  perfSnapshot(): {
    gpu: string;
    tier: string;
    tierReason: string | null;
    textureCap: number;
    ladder: number;
    scale: number;
    upgrades: { done: number; total: number; inFlight: number; waiting: number; held: boolean };
    programs: number;
    textures: number;
    compression: string;
    pixelRatio: number;
    drawingBuffer: [number, number];
    drawCalls: number;
    triangles: number;
    /** Frames the ladder and adaptive resolution cannot measure (progressive, rebuilding): counts since the start. */
    blind: { progressive: number; rebuilding: boolean; rewarming: boolean; bake: boolean; drew: boolean };
    /** Frames offered to the governors, those measured, the adaptive frame rate it sees and whether the view is at rest. */
    gov: { offered: number; measured: number; fps: number; enabled: boolean; atRest: boolean; held: boolean; gpuMs: number; preparing: number };
  } {
    const prog = this.sync.upgradeProgress();
    return {
      gpu: this.gpu.description,
      tier: `${this.renderTier} (gpu ${this.gpu.tier})`,
      tierReason: this.autoTierReason,
      textureCap: installedTextureCap(this.renderer),
      ladder: this.governor.level,
      scale: this.adaptive.scale,
      upgrades: { ...prog, inFlight: this.sync.upgradesActive, waiting: this.sync.upgradesPending - this.sync.upgradesActive, held: this.upgradesHeld },
      programs: this.programs.pending,
      textures: this.renderer.info.memory.textures ?? 0,
      compression: this.compression.state,
      pixelRatio: this.renderer.getPixelRatio(),
      drawingBuffer: [this.domElement.width, this.domElement.height],
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      blind: { progressive: this.progressiveFrames, rebuilding: this.rebuildSince !== 0, rewarming: this.rewarming, bake: this.lightVolumeBaking, drew: this.drewLastFrame },
      gov: { offered: this.govFrames, measured: this.govMeasured, fps: this.adaptive.smoothedFps, enabled: this.adaptive.enabled, atRest: this.atRest, held: this.qualityHeld, gpuMs: (this.gpuCost.seconds ?? 0) * 1000, preparing: this.preparation.pending },
    };
  }

  /** The load screen is up (true) or gone: while up, preparation runs in long slices. */
  setLoading(on: boolean): void {
    this.loadingScreen = on;
    this.frameBudget.setLoading(on);
    // Bakes and background workers wait for the first picture (@aether/core worker-scheduler).
    workerScheduler().setPaused('first-picture', on);
  }

  /** Program links that took over 1.5 s in this page (diagnostics). */
  get slowProgramLinks(): ReadonlyArray<{ ms: number; chars: number }> {
    return slowLinks;
  }

  /** What the pre-warmed program set did: its size, programs taken from it, links outside it (null without the cache). */
  get prewarmStats(): Readonly<ProgramCacheStats> | null {
    return this.programCache?.stats ?? null;
  }

  /**
   * The first picture of the world is on screen (the host lifted its load screen). Pre-warmed programs nobody took are let
   * go a little later; while the view is at rest, the rest of the tier's set (recorded or cooked) is linked into the pool,
   * for meshes that come into view later, and then the neighbouring tiers' sets are linked once into the browser's program
   * cache, so a tier change links from it.
   */
  markFirstPicture(): void {
    const cache = this.programCache;
    if (!cache || this.disposed) return;
    cache.markFirstPicture();
    const i = RENDER_TIERS.indexOf(this.qualityPlan.programTier);
    const neighbours = [RENDER_TIERS[i + 1], RENDER_TIERS[i - 1]].filter((t): t is RenderTier => t !== undefined);
    // At rest only: links beside a moving view cost its frames (Lisbon Hills, a cooked cold orbit: p95 133 to 233-333 ms).
    void cache.prime(neighbours, () => !this.disposed && !this.lost && !this.loadingScreen && this.programs.pending === 0 && this.preparation.pending === 0 && now() - this.viewMovedAt > IDLE_PRIME_MS);
  }

  /** Frames actually drawn since creation (on-demand rendering skips the rest). */
  get frameCount(): number {
    return this.framesDrawn;
  }

  /** Geometry uploaded in slices so far (probes; null when uploads are not sliced). */
  get slicedUploadStats(): Readonly<SlicedUploadStats> | null {
    return this.slicedUploads?.stats ?? null;
  }

  /** Main-thread budget mode of background work now (probes). */
  get frameBudgetMode(): string {
    return this.frameBudget.mode;
  }

  /** True once the GPU device / WebGL context was lost (the renderer no longer draws). */
  get contextLost(): boolean {
    return this.lost;
  }

  private handleContextLost(message: string): void {
    if (this.lost || this.disposed) return;
    this.lost = true;
    log.warn(`${this.backend} context lost: ${message.slice(0, 200)}`);
    try {
      this.onContextLost?.({ backend: this.backend, message: message.slice(0, 200) });
    } catch (e) {
      log.warn(`context-lost handler failed: ${errorMessage(e)}`);
    }
  }

  /** Sphere of the meaningful content used for fog and shadow fitting (null before content). */
  get contentSphere(): Readonly<Framing> | null {
    return this.framing;
  }

  /** Fog currently applied to the scene (color and density after the content-size policy), null when none. */
  get fogState(): Readonly<{ color: string; density: number }> | null {
    return this.env.fogState;
  }

  /** True while content is still materialising (grow-in) or the camera is flying: captures should wait. */
  get animating(): boolean {
    return this.grow.active || this.cameraFlying || this.archView.animating;
  }

  /** Change the architectural view (walls, levels, x-ray, section); see {@link ArchViewState}. */
  setArchView(patch: Partial<ArchViewState>): void {
    this.archView.set(patch);
    if (this.archView.value.section !== null) void this.ensureClipGroup();
    this.needsDraw = true;
  }

  /** The current architectural view. */
  get archViewState(): ArchViewState {
    return this.archView.value;
  }

  /** The world shows at least one parametric building. */
  get hasBuildings(): boolean {
    return this.archView.active;
  }

  /** The buildings' light volume is waiting to bake or baking (captures that want the finished light wait for it). */
  get lightVolumeBaking(): boolean {
    return this.lightVolume.baking || this.lightmap.baking;
  }

  /**
   * Prepare what surrounds the eye before anyone looks at it: the view turns through `steps` headings (hidden, nothing is
   * drawn to the canvas) and links and prepares the objects each one sees. Without it the first turn of the camera after
   * loading met hundreds of unprepared objects at once (491 on a furnished street: a 4-second frame on an integrated GPU).
   * Frustum-culled per heading, so it holds only what looking around would load anyway. Bounded; never throws.
   */
  async prepareSurroundings(steps = 6, boundMs = 20_000): Promise<void> {
    // Off by default since the tier's program set is pre-warmed (gpu/program-cache.ts) and the load gate is the first
    // picture: the sweep held a small outpost's load screen 7-16 s. Programs met later link off the frame (the view keeps
    // its last complete picture meanwhile) and objects prepare in time slices. `__AETHER_SWEEP = true` turns it back on.
    if (this.disposed || this.lost || (globalThis as { __AETHER_SWEEP?: boolean }).__AETHER_SWEEP !== true) return;
    // Memory first: every heading prepares what it sees, and a world that already holds a large share of the page's heap
    // (a hillside town of 31,000 instances at 1.3 GB of 4.4) would push a 14 GB laptop into swap. Such worlds turn
    // through fewer headings, or none.
    const heap = (performance as unknown as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } }).memory;
    const share = heap?.usedJSHeapSize && heap.jsHeapSizeLimit ? heap.usedJSHeapSize / heap.jsHeapSizeLimit : 0;
    if (share >= SWEEP_SKIP_HEAP_SHARE) return;
    if (share >= SWEEP_LEAN_HEAP_SHARE) steps = Math.min(steps, 2);
    const cam = this.perspective;
    const q = cam.quaternion.clone();
    const end = now() + boundMs;
    const webgpu = (this.renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend === true;
    // WebGPU builds its pipelines off the frame, so a newly seen object costs no freeze; and compiling from turned
    // headings there left pipelines that never resolved (nothing drawn after 126 s on a furnished street). WebGL only.
    if (webgpu) return;
    // The headings are drawn for real: keep them off the screen (the load screen is translucent over the canvas).
    const canvas = this.domElement as HTMLCanvasElement;
    const shown = canvas.style.visibility;
    canvas.style.visibility = 'hidden';
    const turn = (i: number): void => {
      cam.quaternion.copy(q);
      cam.rotateOnWorldAxis(_up, (i / steps) * Math.PI * 2);
      cam.updateMatrixWorld();
    };
    try {
      // Every heading's programs are queued at once, so the driver links them side by side: one heading after the
      // other ran out of time on a cliff town (30 s for two of four headings) and the first turn of the camera then
      // met the rest, linking synchronously (a 12-second frame on an integrated GPU).
      const compiles: Promise<unknown>[] = [];
      for (let i = 1; i <= steps && !this.disposed && !this.lost; i++) {
        turn(i);
        const recull = this.uncullForCompile();
        try {
          compiles.push(this.compileInScenePass(() => this.renderer.compileAsync(this.scene, cam, this.scene)));
        } finally {
          recull();
        }
      }
      await this.bounded(Promise.all(compiles), Math.max(0, end - now()));
      // A real draw of each heading (sun map included) creates what a compile walk does not: shadow-pass variants,
      // the meshes distance culling brings back. Their links then finish here, behind the load screen.
      // The rig may have put the camera back while the walk awaited: turn it again for each draw.
      for (let i = 1; i <= steps && now() < end && !this.disposed && !this.lost; i++) {
        turn(i);
        this.sunMapDirty = true;
        this.drawOnce(false);
        await this.until(() => this.programs.pending === 0 && this.preparation.pending === 0, Math.max(0, Math.min(4000, end - now())));
      }
      // A split chain draws its motion phase from the first turn of the camera: a pipeline of its own, without the
      // still phase's occlusion and contact shadows, so every lit material links again (40 programs, a 4- to 12-second
      // first frame on an integrated GPU). Build it and draw each heading with it here too.
      if (this.qualityPlan.moveEffects !== null && (globalThis as { __AETHER_SWEEP_MOTION?: boolean }).__AETHER_SWEEP_MOTION !== false && now() < end && !this.disposed && !this.lost) {
        this.sweepMotion = true;
        try {
          this.syncPost();
          const want = this.wantedEffects();
          const key = want ? effectsKey(want) : null;
          await this.until(() => !this.postPending && (key === null || this.post?.key === key), Math.max(0, Math.min(10_000, end - now())));
          if (key === null || this.post?.key === key) {
            for (let i = 1; i <= steps && now() < end && !this.disposed && !this.lost; i++) {
              turn(i);
              this.drawOnce(false);
              await this.until(() => this.programs.pending === 0 && this.preparation.pending === 0, Math.max(0, Math.min(4000, end - now())));
            }
          }
        } finally {
          this.sweepMotion = false;
          this.syncPost();
        }
      }
    } catch (e) {
      log.warn(`surroundings preparation failed: ${errorMessage(e)}`);
    } finally {
      canvas.style.visibility = shown;
      cam.quaternion.copy(q);
      cam.updateMatrixWorld();
      // The sun's map draws every caster, with programs of its own: draw it once more now, behind the load screen, so
      // the shadow programs of what was just prepared link here and not on the first move (15 links, a 3-second frame).
      this.sunMapDirty = true;
      this.needsDraw = true;
    }
  }

  /**
   * Use every program once behind the load screen. A program the driver has linked still costs its first draw: on Mesa the
   * first frame that used Kestrel Outpost's programs took two GPU-process tasks of 1.3 s each, and every object first seen on
   * the first turn of the camera cost another (19-30 GPU-process tasks over 50 ms after the first picture on a cold visit).
   * One object of each program is drawn with frustum culling off (out of view it is clipped: the picture does not change),
   * the sun map with it, in each phase of a split chain; the post chain's own programs link off the frame here (the rest
   * phase's used to link inside the first frame at rest, 1.4-3.2 s). Cheaper than the four-heading sweep
   * ({@link prepareSurroundings}, which this replaces when that is off): no hidden canvas, one walk, one view.
   * WebGL only; bounded; never throws. Off with `__AETHER_FIRST_USE = false`.
   */
  prepareFirstUse(boundMs = FIRST_USE_MS): Promise<void> {
    // One at a time; nothing to do when the last pass ended clean and no program was created since.
    if (!this.firstUse && this.firstUseStats.clean && this.renderer.info.memory.programs === this.firstUsePrograms && this.programs.pending === 0 && this.preparation.pending === 0) return Promise.resolve();
    this.firstUse ??= this.runFirstUse(boundMs).finally(() => {
      this.firstUse = null;
    });
    return this.firstUse;
  }

  private async runFirstUse(boundMs: number): Promise<void> {
    if (this.disposed || this.lost || (globalThis as { __AETHER_FIRST_USE?: boolean }).__AETHER_FIRST_USE === false || (globalThis as { __AETHER_SWEEP?: boolean }).__AETHER_SWEEP === true) return;
    if ((this.renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend === true) return;
    const end = now() + boundMs;
    const left = (): number => Math.max(0, end - now());
    // The player's person, loaded ahead for a world that opens into play (preloadPlayer), takes part once it is in.
    const idle = (): boolean => this.programs.pending === 0 && this.preparation.pending === 0 && !this.postPending && !this.avatar.loading;
    // The motion phase first, the rest phase last: the view rests when the load screen lifts.
    const phases: Array<'rest' | 'motion' | null> = this.qualityPlan.moveEffects !== null && this.budget.post ? ['motion', 'rest'] : [null];
    try {
      // Each draw uses what is ready and starts what it met for the first time (objects prepare, the post chain's programs
      // link). A frame drawn with work pending is not presented (gpu/presentation.ts), so the canvas keeps its last
      // picture. Until a draw of each phase meets nothing new. While objects prepare, a round draws only when some finished
      // since the last, and the rest phase once (its chain's links start): every draw is a full frame on the GPU process.
      // Started from the load gate only (Simulation.loadFully): started right after the compile walk, beside the
      // preparation, it gained nothing (the GPU process was the bottleneck) and now and then left the cliffs of Kestrel
      // Outpost undrawn on a warm visit.
      let clean = 0;
      let shadows = true;
      let lastPending = -1;
      let restDrawn = false;
      const stats = this.firstUseStats;
      stats.startedAt ||= Math.round(now());
      while (left() > 0 && !this.disposed && !this.lost && clean < phases.length) {
        const busy = !idle();
        const pending = this.preparation.pending + this.programs.pending + (this.avatar.loading ? 1 : 0);
        if (busy && pending === lastPending) {
          await new Promise<void>((resolve) => setTimeout(resolve, FIRST_USE_PERIOD_MS));
          continue;
        }
        lastPending = pending;
        const round = busy ? phases.filter((p) => p !== 'rest' || !restDrawn) : phases;
        // Gathered again each round: models that arrived since take part.
        const { restore, keep } = this.everyProgramInView();
        try {
          for (const phase of round) {
            if (this.disposed || this.lost) break;
            this.phaseOverride = phase;
            this.syncPost();
            const want = this.wantedEffects();
            if (want && this.post?.key !== effectsKey(want)) {
              // That phase's chain is still being built: drawn on a later round.
              clean = 0;
              stats.waits++;
              continue;
            }
            const linking = this.programs.draws.linking, deferred = this.preparation.deferred, wasIdle = idle();
            if (shadows) this.sunMapDirty = true;
            this.linkPostAsync = true;
            // Only the representatives are drawn (everything else hidden: the view's own objects drew in the frames before),
            // and the scene pass always renders: a draw in the animation frame of the last viewport frame reused that frame's
            // scene pass and drew nothing (one composite draw, the round ended "clean" with nothing used).
            const unhide = this.hideAllBut(keep);
            try {
              this.advanceNodeFrame();
              this.drawOnce(false);
            } finally {
              unhide();
              this.linkPostAsync = false;
            }
            const fresh = this.programs.draws.linking !== linking || this.preparation.deferred !== deferred || !wasIdle || !idle();
            clean = fresh ? 0 : clean + 1;
            stats.draws++;
            if (phase === 'rest') restDrawn = true;
            // The sun map again only while new objects keep coming in (it draws every caster).
            shadows = fresh;
          }
        } finally {
          restore();
        }
        stats.rounds++;
        await new Promise<void>((resolve) => setTimeout(resolve, idle() ? 0 : FIRST_USE_PERIOD_MS));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      stats.clean = clean >= phases.length;
      this.firstUsePrograms = this.renderer.info.memory.programs;
    } catch (e) {
      log.warn(`first-use pass failed: ${errorMessage(e)}`);
    } finally {
      this.firstUseStats.endedAt = Math.round(now());
      this.linkPostAsync = false;
      this.phaseOverride = null;
      this.syncPost();
      this.sunMapDirty = true;
      this.needsDraw = true;
    }
  }

  /**
   * One object of each program (see {@link programKey}) drawn whatever the camera sees: frustum culling off, batched copies
   * not culled one by one. Only meshes the camera draws: the sources of merged batches (on their own layer) keep their flags,
   * which the batches key their members on. Returns the restore.
   */
  private everyProgramInView(): { restore: () => void; keep: Set<Object3D> } {
    // The player's person when loaded ahead and not placed yet (preloadPlayer): 4 m behind the camera, where it is clipped.
    const cam = this.perspective;
    const back = cam.getWorldDirection(new Vector3()).multiplyScalar(-4).add(cam.position);
    const unstage = this.avatar.showForWarmup(back.x, back.y - 1, back.z);
    // The character system picks detail and shadow casting by distance on its next step: that step now, at the new place,
    // so the person draws (and casts) as it will in play.
    if (this.avatar.group.visible && !this.avatar.isPlaced) this.characters.update(1 / 1000);
    const keep = new Set<Object3D>();
    if (this.avatar.group.visible && !this.avatar.isPlaced) keep.add(this.avatar.group);
    const seen = new Set<string>();
    const changed: Array<{ o: Mesh & { perObjectFrustumCulled?: boolean }; culled: boolean; perObject: boolean | undefined }> = [];
    const layers = this.perspective.layers;
    this.scene.traverseVisible((o) => {
      const m = o as Mesh & { perObjectFrustumCulled?: boolean };
      if (m.isMesh !== true && (o as { isPoints?: boolean }).isPoints !== true && (o as { isLine?: boolean }).isLine !== true) return;
      if (!layers.test(o.layers)) return;
      // Geometry without positions (a placeholder waiting for its data) has nothing to draw, and drawing it with culling off
      // would leave three a program state without attributes for the object once its data arrives.
      if ((m.geometry as BufferGeometry | undefined)?.getAttribute?.('position') === undefined) return;
      const key = programKey(o) + o.layers.mask;
      if (seen.has(key)) return;
      seen.add(key);
      keep.add(m);
      if (!m.frustumCulled && m.perObjectFrustumCulled !== true) return;
      changed.push({ o: m, culled: m.frustumCulled, perObject: m.perObjectFrustumCulled });
      m.frustumCulled = false;
      if (m.perObjectFrustumCulled === true) m.perObjectFrustumCulled = false;
    });
    const restore = (): void => {
      for (const c of changed) {
        c.o.frustumCulled = c.culled;
        if (c.perObject !== undefined) c.o.perObjectFrustumCulled = c.perObject;
      }
      unstage();
    };
    return { restore, keep };
  }

  /**
   * Hide every visible drawable the camera draws except those in `keep` (and what they hold); those on layers the camera
   * leaves out (casters drawn only into the sun map) stay. Returns the restore.
   */
  private hideAllBut(keep: ReadonlySet<Object3D>): () => void {
    const hidden: Object3D[] = [];
    const layers = this.perspective.layers;
    const walk = (o: Object3D): void => {
      if (!o.visible || keep.has(o)) return;
      const d = o as Object3D & { isMesh?: boolean; isPoints?: boolean; isLine?: boolean; isSprite?: boolean };
      if ((d.isMesh === true || d.isPoints === true || d.isLine === true || d.isSprite === true) && layers.test(o.layers)) {
        o.visible = false;
        hidden.push(o);
      }
      for (const c of o.children) walk(c);
    };
    walk(this.scene);
    return () => {
      for (const o of hidden) o.visible = true;
    };
  }

  /** Pending asynchronous work, independent of optional performance-stat collection. */
  get processingStage(): RenderProcessingStage | null {
    if (this.disposed || this.lost) return null;
    if (this.captureActive || this.tracing) return 'capture';
    if (this.syncing > 0 || !this.sync.idle) return 'scene';
    if (this.foliagePending || (this.compute?.pendingCount ?? 0) > 0 || textureWork.pending > 0) return 'materials';
    if (this.warming || (this.firstDraws?.pending ?? 0) > 0 || this.postPending || this.preparation.pending > 0 || this.programs.pending > 0 || this.sync.batchPreparationPending > 0) return 'render';
    // Background light bakes have their own progress/cancel control. The viewport
    // remains usable and must not look blocked for the duration of a path trace.
    return null;
  }

  /** Photographed leaf cards are still being composed (captures that want the final foliage wait for them). */
  get foliagePending(): boolean {
    return this.materials.foliage.pending;
  }

  /** A baked light volume lights the buildings. */
  get lightVolumeReady(): boolean {
    return this.lightVolume.ready;
  }

  /** Diagnostics: what the light volume gives an eye at a point, the exposure it asks for and the outdoor reference. */
  lightVolumeAt(x: number, y: number, z: number): { vis: number; bounce: number; lamps: number; ev: number; outdoor: { ambient: number; sun: number }; eyeEv: number; shadowHalf: number; inside: boolean } | null {
    const s = this.lightVolume.eyeSample(x, y, z);
    return s ? { ...s, ev: volumeExposure(s, this.volumeOutdoor), outdoor: { ...this.volumeOutdoor }, eyeEv: this.eyeEv, shadowHalf: this.env.sun.shadow.camera.right, inside: this.shadowInside } : null;
  }

  /** Size and cost of the last light-volume bake (null before one finished). */
  get lightVolumeStats(): Readonly<NonNullable<LightVolumeController['lastBake']>> | null {
    return this.lightVolume.lastBake;
  }

  /** Finish a pending light-volume bake right away (stills); true when a volume is on screen. */
  finishLightVolume(): boolean {
    return this.lightVolume.finishNow();
  }

  /** A new light volume is on the GPU: the analytic fills step aside, the eye re-adapts, the view redraws. */
  private onLightVolume(): void {
    if (this.disposed) return;
    // A volume baked for a publish only (the ladder cut it) is not shown.
    this.syncLightNode();
    if (!this.volumeShown) {
      this.lightmap.volumeChanged();
      return;
    }
    this.env.setVolumeLit(true);
    this.lightmap.volumeChanged();
    this.roomLights = null;
    this.roomScanAt = -1e9;
    this.roomRetries = 0;
    this.eyeClock = 1;
    this.applyLook();
    // The interior shadow fit may now apply.
    this.boundsDirty = true;
    this.needsDraw = true;
  }

  /** Interior light follows the world: the analytic fills, and the baked volume for buildings. */
  private syncInteriorLight(): void {
    const on = this.volumeShown;
    this.env.setInteriorBounce(this.archView.active);
    // A publish bake needs the volume even where the performance ladder cut it (the lightmap's later bounces come from it): it
    // bakes then without being shown, so no material changes (and no program is linked) while the publish runs.
    // A viewer whose package has a baked lightmap keeps the volume's parts too (loaded from the package, never drawn when cut):
    // the lightmap is applied against them, so a weak GPU that drops the volume still gets the baked light.
    const keep = this.archView.active && !this.lowMemory && (this.publishBaking || (this.bakedLightRole === 'viewer' && this.cookedLight));
    this.lightVolume.setShown(on);
    this.lightVolume.setEnabled(on || keep);
    // The baked lightmap outlives the volume cut by the performance ladder (it is the cheaper of the two): only a building
    // without a view, or the low-memory mode, takes it away.
    this.lightmap.setEnabled(this.archView.active && !this.lowMemory);
    this.syncLightNode();
    this.env.setVolumeLit((on && this.lightVolume.ready) || this.lightmap.hasMeshes);
    if (!this.archView.active) this.contact.set([]);
  }

  /** The light node serves the volume or the lightmap: it stays in the scene while either is on. */
  private syncLightNode(): void {
    this.lightVolume.light.visible = (this.lightVolume.active && this.volumeShown) || this.lightmap.hasMeshes;
  }

  /** The light volume lights the view (a building, not cut by the performance ladder or the low-memory mode). */
  private get volumeShown(): boolean {
    return this.archView.active && !this.lowMemory && this.cuts.lightVolume;
  }

  /** A lightmap was applied or taken away: the analytic fills step aside or return, the view redraws. */
  private onLightmap(): void {
    if (this.disposed) return;
    this.syncLightNode();
    this.env.setVolumeLit((this.archView.active && !this.lowMemory && this.cuts.lightVolume && this.lightVolume.ready) || this.lightmap.hasMeshes);
    this.eyeClock = 1;
    this.applyLook();
    this.boundsDirty = true;
    this.needsDraw = true;
  }

  /**
   * What `environment.lightBake` asks for, applied when it changes: the quality of the publish bake (the cook bakes it, a viewer
   * loads it) or `off` (no baked light). The editor keeps drawing real-time light; a change it makes while a preview is shown
   * bakes the preview again at the new quality, and `asked` (an edit of this world, not its opening) starts a preview.
   */
  private applyLightBake(want: Environment['lightBake'], asked = false): void {
    const key = want ? JSON.stringify(want) : '';
    if (key === (this.lightBake ? JSON.stringify(this.lightBake) : '')) return;
    this.lightBake = want;
    if (want?.quality === 'off') {
      this.previewing = false;
      this.lightmap.clear();
      return;
    }
    if (this.bakedLightRole === 'viewer') {
      this.lightmap.reset();
      return;
    }
    if (this.previewing || (asked && want)) this.previewBakedLight(true);
  }

  /**
   * The editor's "Preview baked light": bake the buildings' re-lightable light in the background (a worker, through the page's
   * worker scheduler) and show it, or go back to real-time light. The bake is the publish bake's (the world's quality, else
   * medium); a stored one (the cache) shows at once. A time-of-day drag never bakes again: the parts are re-weighted.
   */
  previewBakedLight(on: boolean): void {
    if (this.bakedLightRole === 'viewer') return;
    this.previewing = on;
    if (!on) {
      this.lightmap.clear();
      this.lightmap.reset();
      return;
    }
    const want = this.lightBake;
    if (want && want.quality !== 'off') this.lightmap.request(want.quality, want.samples);
    else this.lightmap.request('medium');
  }

  /** The editor shows a baked preview. */
  get previewingBakedLight(): boolean {
    return this.previewing;
  }

  private lightmapAutoQuality(): LightmapQuality {
    return 'medium';
  }

  /** What a lightmap bake reads: the building's own meshes (merge members too), the volume's trace parts and the light. */
  /** `asBuilt`: every wall as built, also one the view has sectioned (a publish bakes the building a viewer sees). */
  private gatherLightmap(asBuilt = false): LightmapScene | null {
    const g = this.gatherLightVolume();
    if (!g) return null;
    const meshes: Mesh[] = [];
    const seen = new Set<Mesh>();
    const ROLE_RANK: Record<string, number> = { room: 0, wall: 1, ceiling: 2, roof: 3, stair: 4, column: 5 };
    const order = g.parts.filter((p) => !p.movable && p.role !== 'door' && p.role !== 'window' && p.role !== 'opening').sort((a, b) => (ROLE_RANK[a.role] ?? 9) - (ROLE_RANK[b.role] ?? 9));
    const walls: Array<{ meshes: Mesh[]; cut: boolean }> = [];
    for (const p of order) {
      // A wall the view has sectioned (`drawn` set: the part holds the wall as built) draws other geometry than the wall as built.
      const wall = p.role === 'wall' ? { meshes: [] as Mesh[], cut: !asBuilt && p.drawn !== undefined } : null;
      for (const vm of asBuilt ? p.meshes : (p.drawn ?? p.meshes)) {
        if (vm.seeThrough || seen.has(vm.mesh)) continue;
        seen.add(vm.mesh);
        (wall ? wall.meshes : meshes).push(vm.mesh);
      }
      if (wall) walls.push(wall);
    }
    return { meshes, walls, parts: g.parts, lighting: g.lighting, groundY: g.groundY };
  }

  /**
   * Bake the buildings' light now at this quality (the cook, tests). A viewer bakes nothing (`force`: the cook's recording page,
   * which is a viewer that publishes).
   */
  bakeLight(quality: LightmapQuality, samples?: number, force = false): void {
    if (this.bakedLightRole === 'viewer' && !force) return;
    this.lightmap.request(quality, samples, force);
  }

  /** The worker request of a lightmap bake at `quality`, its file key and triangle counts, without baking (scripts/blender-bake.ts). */
  lightBakeJob(quality: LightmapQuality, samples?: number): ReturnType<LightmapController['bakeJob']> {
    return this.lightmap.bakeJob(quality, samples);
  }

  /** Apply a `.lmap` file baked elsewhere (scripts/blender-bake.ts through the cook); true when it matches this building. */
  applyLightmapFile(bytes: Uint8Array): Promise<boolean> {
    return this.lightmap.applyFile(bytes);
  }

  /** The `.lvol` file of the light volume on screen and its key (the cook ships it beside the lightmap), or null. */
  async lightVolumeAsset(): Promise<{ key: string; bytes: Uint8Array } | null> {
    return this.lightVolume.asset();
  }

  /**
   * The publish bake of the buildings' re-lightable light (docs/LIGHTING-BAKE.md, "Bake at publish"), for a package made in
   * this page (the editor's cooked publish): the light volume on screen, then the lightmap at `quality` and `samples`, baked
   * by `outside` when it can (a baker on this computer, given the job) else split over the page's workers
   * (`view/publish-bake.ts`). Nothing is applied on screen. Null when there is no building or no light volume came up within
   * `volumeWaitMs`.
   */
  async publishLightBake(opts: {
    quality: LightmapQuality;
    samples: number;
    signal?: AbortSignal;
    onProgress?(p: { stage: 'volume' | 'lightmap' | 'finish'; fraction: number; etaSeconds: number | null; label: string }): void;
    outside?(job: { key: string; quality: string; triCounts: number[]; request: unknown }, signal?: AbortSignal): Promise<Uint8Array | null>;
    lanes?: number;
    volumeWaitMs?: number;
  }): Promise<{ lightmap: { key: string; bytes: Uint8Array }; volume: { key: string; bytes: Uint8Array }; baker: string; ms: number; lanes: number } | null> {
    const { signal } = opts;
    if (!this.archView.active || this.lowMemory) return null;
    this.publishBaking = true;
    this.syncInteriorLight();
    try {
      return await this.publishLightBakeOn(opts);
    } finally {
      this.publishBaking = false;
      this.syncInteriorLight();
    }
  }

  private async publishLightBakeOn(opts: Parameters<WorldRenderer['publishLightBake']>[0]): ReturnType<WorldRenderer['publishLightBake']> {
    const { signal } = opts;
    const t0 = performance.now();
    // The volume first: the lightmap's later bounces come from it (and it ships beside the lightmap).
    const waitUntil = t0 + (opts.volumeWaitMs ?? 600_000);
    while (!(this.lightVolume.ready && !this.lightVolume.baking)) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('cancelled', 'AbortError');
      if (performance.now() > waitUntil) return null;
      opts.onProgress?.({ stage: 'volume', fraction: 0, etaSeconds: null, label: this.lightVolume.baking ? 'Baking the light volume' : 'Waiting for the light volume' });
      await new Promise((r) => setTimeout(r, 500));
    }
    // Pieces still growing in (the ones the publish just generated) are surfaces at a fraction of their size: the bake waits.
    const growUntil = performance.now() + 120_000;
    while ((this.grow.active || this.syncing > 0) && performance.now() < growUntil) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('cancelled', 'AbortError');
      opts.onProgress?.({ stage: 'volume', fraction: 0, etaSeconds: null, label: 'Waiting for the building to settle' });
      await new Promise((r) => setTimeout(r, 250));
    }
    // Walls the editor's view has sectioned are baked as built (their trace copies, `asBuiltWall`): the viewer draws them whole.
    const job = await this.lightmap.bakeJob(opts.quality, opts.samples);
    if (!job) return null;
    let bytes: Uint8Array | null = null;
    let baker = '';
    let lanes = 0;
    if (opts.outside) {
      opts.onProgress?.({ stage: 'lightmap', fraction: 0, etaSeconds: null, label: 'Baking light on this computer' });
      bytes = await opts.outside({ key: job.key, quality: opts.quality, triCounts: job.triCounts, request: job.request }, signal).catch(() => null);
      if (bytes) baker = 'local';
    }
    if (!bytes) {
      const { bakeLightmapSplit } = await import('./view/publish-bake');
      const r = await bakeLightmapSplit(
        { key: job.key, request: job.request, triCounts: job.triCounts, quality: opts.quality },
        {
          ...(signal ? { signal } : {}),
          ...(opts.lanes !== undefined ? { lanes: opts.lanes } : {}),
          onProgress: (p) => opts.onProgress?.({ stage: p.fraction >= 0.96 ? 'finish' : 'lightmap', fraction: p.fraction, etaSeconds: p.etaSeconds, label: p.fraction >= 0.96 ? 'Finishing the lightmap' : `Baking light on ${p.running} of ${p.lanes} workers` }),
        },
      );
      bytes = r.bytes;
      baker = `page-${r.lanes}`;
      lanes = r.lanes;
    }
    const volume = await this.lightVolume.asset();
    if (!volume) return null;
    return { lightmap: { key: job.key, bytes }, volume, baker, ms: performance.now() - t0, lanes };
  }

  /** Stop a running or waiting lightmap bake. */
  cancelLightmapBake(): void {
    this.lightmap.cancel();
  }

  /** The lightmap's state: what runs, how far, what was baked. */
  get lightmapStatus(): LightmapStatus {
    return this.lightmap.status;
  }

  /** Size, cost and source of the lightmap on screen (null without one). */
  get lightmapStats(): Readonly<NonNullable<LightmapController['lastBake']>> | null {
    return this.lightmap.ready ? this.lightmap.lastBake : null;
  }

  /** Bakes the worker was given since the renderer started (0 when every lightmap came from a bundled file or the cache). */
  get lightmapBakesStarted(): number {
    return this.lightmap.bakesStarted;
  }

  /** What the key of the last lightmap lookup was made of (diagnostics: why a bundled file did not match). */
  get lightmapKeyInputs(): { content: string; scalars: string; parts: string[] | null } | null {
    return this.lightmap.keyInputs ? { ...this.lightmap.keyInputs, parts: this.lightmap.keyParts } : null;
  }

  /** The `.lmap` file of the lightmap on screen (save it with the project or ship it with a bundled world). */
  get lightmapAsset(): Uint8Array | null {
    return this.lightmap.asset;
  }

  /**
   * Confine every room lamp and spot to its room: the room's floor footprint (a little wider, for its own walls) from
   * the floor to just above the lamp. Lamps have no shadow maps, so this is what keeps a bedroom pendant out of the
   * corridor and a downlight's cone out of the room below.
   */
  private clipLampsToRooms(): void {
    const room = new Box3();
    // The ceiling over each room: a lamp lights up to it (a pendant's own height plus a margin fell short of a tall
    // ceiling, which then stayed dark brown with the lamp right under it).
    const ceilingTop = new Map<string, number>();
    const cb = new Box3();
    this.sync.forEachNode((node) => {
      const a = node.entity.arch;
      if (a?.role !== 'ceiling' || !a.room) return;
      cb.makeEmpty();
      for (const b of node.bindings) cb.expandByObject(b.mesh);
      if (!cb.isEmpty()) ceilingTop.set(a.room, Math.max(ceilingTop.get(a.room) ?? -Infinity, cb.max.y));
    });
    // Open apertures of the building (archways without a leaf): lamps pass light through those of their room.
    const apertures: LampPortal[] = [];
    this.grow.withFullScale(() => {
      this.scene.updateMatrixWorld();
      this.sync.forEachNode((node) => {
        const a = node.entity.arch;
        if (a?.role !== 'opening' || a.kind !== 'opening' || node.entity.template) return;
        const params = node.entity.shape.kind === 'procedural' ? node.entity.shape.params : undefined;
        const width = Number(params?.['width']);
        const height = Number(params?.['height']);
        if (!(width > 0.2) || !(height > 0.5)) return;
        node.object.matrixWorld.decompose(_pos, _quat, _scl);
        _dir.set(1, 0, 0).applyQuaternion(_quat);
        const len = Math.hypot(_dir.x, _dir.z);
        if (len < 1e-3) return;
        apertures.push({ cx: _pos.x, cy: _pos.y + height / 2, cz: _pos.z, tx: _dir.x / len, tz: _dir.z / len, halfWidth: width / 2, halfHeight: height / 2 });
      });
    });
    this.sync.forEachNode((node) => {
      const l = node.light?.light;
      if (!isConfinedLight(l)) return;
      const id = node.entity.arch?.room;
      const r = id ? this.sync.node(id) : undefined;
      room.makeEmpty();
      if (r) for (const b of r.bindings) room.expandByObject(b.mesh);
      if (room.isEmpty()) {
        l.setClip(null);
        l.setPortals([]);
        return;
      }
      l.getWorldPosition(_pos);
      // The room's footprint runs along the wall centrelines: the clip's short fade there ends inside each wall, so a
      // lamp lights its own wall faces and none of the next room's (a wider box lit a stripe of the neighbour's walls
      // along every corner). From just under its floor (the slab's top) to just above its ceiling: the ceiling below
      // and the floor above (0.22 m beyond) stay dark, where the old box lit a bright line along the ceiling below.
      const floorY = room.max.y;
      room.min.x -= ROOM_LAMP_MARGIN;
      room.min.z -= ROOM_LAMP_MARGIN;
      room.max.x += ROOM_LAMP_MARGIN;
      room.max.z += ROOM_LAMP_MARGIN;
      room.min.y = floorY - 0.05;
      const ceil = id ? ceilingTop.get(id) : undefined;
      room.max.y = Math.max(floorY + 0.5, ceil !== undefined ? ceil + ROOM_LAMP_CEILING : _pos.y + 0.6);
      l.setClip(room);
      // The apertures in this room's walls (their centres on the footprint's edge, between its floor and ceiling), nearest first.
      const mine = roomApertures(apertures, room, _pos);
      l.setPortals(mine);
    });
  }

  /** Footprints under the building's furniture and fixtures, on its floors (room slab tops). */
  private placeContactShadows(parts: readonly VolumePart[]): void {
    const floors: number[] = [];
    const boxes: Box3[] = [];
    for (const p of parts) {
      if (p.role === 'room') {
        const b = new Box3();
        for (const m of p.meshes) b.expandByObject(m.mesh);
        if (!b.isEmpty()) floors.push(b.max.y);
      } else if (p.role === 'furniture' || p.role === 'fixture') {
        boxes.push(new Box3().setFromObject(p.object));
      }
    }
    // Screen-space AO already darkens contacts on the high tiers: the footprints stay lighter there.
    this.contact.set(planContactShadows(boxes, floors), this.activeEffects.ao ? 0.6 : 1);
  }

  /**
   * A wall the architectural view has sectioned (`shape.params.cut`: cutaway, lowered, cut open) as it was built, for the
   * light bake: its full height with its window holes. The meshes are throw-away trace geometry, never drawn. Null for a wall
   * that is whole, or when the generator refuses the params.
   */
  private asBuiltWall(node: Readonly<EntityNode>): VolumePart | null {
    const shape = node.entity.shape;
    if (shape.kind !== 'procedural' || shape.generator !== 'arch-wall' || typeof shape.params['cut'] !== 'number') return null;
    try {
      const params: Record<string, Json> = { ...shape.params };
      delete params['cut'];
      const out = buildStructure('arch-wall', params);
      const meshes: Array<{ mesh: Mesh; seeThrough: boolean; doubleSided: boolean }> = [];
      // Fallback albedo: the mean of the lit parts the view's wall carries (the section cap is a dark poche, not a finish).
      const mean = new Color(0, 0, 0);
      let n = 0;
      const a: [number, number, number] = [0.5, 0.5, 0.5];
      for (const b of node.bindings) {
        materialAlbedo(b.mesh.material, a);
        if (0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2] < 0.04) continue;
        mean.r += a[0];
        mean.g += a[1];
        mean.b += a[2];
        n++;
      }
      if (n > 0) mean.multiplyScalar(1 / n);
      else mean.setRGB(0.5, 0.5, 0.5);
      const two = node.bindings[0]?.doubleSided ?? false;
      node.object.updateWorldMatrix(true, false);
      for (const part of out.parts) {
        if (part.indices.length < 3) continue;
        const g = new BufferGeometry();
        g.setAttribute('position', new BufferAttribute(part.positions, 3));
        // Normals and a lit material too: a publish bakes the lightmap of the wall as built from these (the viewer draws it whole).
        if (part.normals.length === part.positions.length) g.setAttribute('normal', new BufferAttribute(part.normals, 3));
        g.setIndex(new BufferAttribute(part.indices, 1));
        const spec = part.material as { color?: string };
        const c = spec.color ? new Color(spec.color) : mean;
        const mesh = new ThreeMesh(g, new MeshStandardMaterial({ color: c }));
        (mesh.material as Material).userData['aetherAlbedo'] = [c.r, c.g, c.b];
        mesh.matrixWorld.copy(node.object.matrixWorld);
        meshes.push({ mesh, seeThrough: false, doubleSided: two });
      }
      return meshes.length > 0 ? { role: 'wall', object: node.object, meshes, drawn: node.bindings.map((b) => ({ mesh: b.mesh, seeThrough: b.seeThrough, doubleSided: b.doubleSided })) } : null;
    } catch (e) {
      log.warn(`wall light trace falls back to the sectioned wall: ${errorMessage(e)}`);
      return null;
    }
  }

  /** What a light-volume bake needs: the building parts, the light of the environment and the ground height. */
  private gatherLightVolume(): { parts: VolumePart[]; lighting: VolumeLighting; groundY: number } | null {
    if (!this.archView.active) return null;
    const parts: VolumePart[] = [];
    const lamps: VolumeLamp[] = [];
    this.clipLampsToRooms();
    let groundY = Number.POSITIVE_INFINITY;
    this.grow.withFullScale(() => {
      this.scene.updateMatrixWorld();
      this.sync.forEachNode((node) => {
        const e = node.entity;
        if (e.template || e.visible === false) return;
        const l = node.light?.light;
        const kind = l as (Light & { isPointLight?: boolean; isSpotLight?: boolean; distance?: number }) | undefined;
        // Lamps at full strength: an architectural lamp's daylight dimming (and the look's lamp strength) weight the lamps' baked
        // part live, so a lamp switched off by the hour is still in the bake.
        const full = node.entity.light && e.arch?.role === 'light' ? lightIntensity(node.entity.light, 1) : (l?.intensity ?? 0);
        if (l && kind && (l.visible || l.userData['cut'] === true) && full > 0 && (kind.isPointLight || kind.isSpotLight)) {
          l.getWorldPosition(_pos);
          // A spot (downlight) lights about half of what the same point light would, all of it below.
          const k = kind.isSpotLight ? SPOT_SHARE * full : full;
          const range = kind.distance;
          const c = isConfinedLight(l) && !l.clip.isEmpty() ? l.clip : null;
          lamps.push({ position: [_pos.x, _pos.y, _pos.z], color: [l.color.r * k, l.color.g * k, l.color.b * k], range: range && range > 0 ? range : 20, ...(c ? { room: [c.min.x, c.min.y, c.min.z, c.max.x, c.max.y, c.max.z] as const } : {}) });
        }
        const a = e.arch;
        if (!a) return;
        if (a.role === 'building') {
          node.object.getWorldPosition(_pos);
          groundY = Math.min(groundY, _pos.y);
          return;
        }
        // A wall the view has sectioned (cutaway, lowered, cut open) is traced as built: the light of a room must not
        // depend on where the camera stands or which walls the view has lowered.
        const asBuilt = a.role === 'wall' ? this.asBuiltWall(node) : null;
        if (asBuilt) {
          parts.push(asBuilt);
          return;
        }
        const movable = e.behaviors.length > 0 || (e.physics !== undefined && e.physics.body !== 'static');
        parts.push({ role: a.role, ...(a.kind ? { kind: a.kind } : {}), object: node.object, movable, meshes: node.bindings.map((b) => ({ mesh: b.mesh, seeThrough: b.seeThrough, doubleSided: b.doubleSided })) });
      });
    });
    this.placeContactShadows(parts);
    if (parts.length === 0) return null;
    return {
      parts,
      groundY: Number.isFinite(groundY) ? groundY : 0,
      lighting: { groundAlbedo: [0.2, 0.23, 0.16], lamps, live: this.liveLighting() },
    };
  }

  /**
   * The light the baked parts are weighted with now (`environment/relight.ts`): the sun (or moon) as the shadow map has it, the
   * ambient of the sky hemisphere and the image light as a two-tone hemisphere, and the architectural lamps' daylight scale.
   * Also refreshes the outdoor reference of the eye's adaptation.
   */
  private liveLighting(): RelightLighting {
    const sun = this.env.sun;
    // The sky state's direction, not the light's position: the shadow fit moves the light only at the next frame, and a drag
    // re-weights the bake before that frame.
    const ld = this.env.skyState.lightDirection;
    _dir.set(ld[0], ld[1], ld[2]);
    const sunOn = sun.visible && sun.intensity > 0 && _dir.lengthSq() > 1e-8 && _dir.normalize().y > 0.02;
    const hemi = this.env.hemi;
    const hs = hemi.color;
    const hg = hemi.groundColor;
    const hi = this.env.bakeHemiIntensity;
    // The image light as a two-tone hemisphere: mean radiance of the sky map's upper and lower halves.
    const map = this.env.environmentMap as (Parameters<typeof skyHalves>[0] & { version?: number }) | null;
    const memo = this.skyHalvesMemo;
    const sky = memo && memo.map === map && memo.version === (map?.version ?? 0) ? memo.v : skyHalves(map);
    this.skyHalvesMemo = { map, version: map?.version ?? 0, v: sky };
    const envI = this.env.skyState.envIntensity * Math.PI;
    const a: [number, number, number] = [0, 0, 0];
    const b: [number, number, number] = [0, 0, 0];
    const sc = [hs.r, hs.g, hs.b];
    const gc = [hg.r, hg.g, hg.b];
    for (let c = 0; c < 3; c++) {
      const up = (sc[c] as number) * hi + (sky.up[c] as number) * envI;
      const down = (gc[c] as number) * hi + (sky.down[c] as number) * envI;
      a[c] = (up + down) / 2;
      b[c] = (up - down) / 2;
    }
    const sunIrr: [number, number, number] = [sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity];
    this.volumeOutdoor = { ambient: 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2], sun: sunOn ? 0.2126 * sunIrr[0] + 0.7152 * sunIrr[1] + 0.0722 * sunIrr[2] : 0 };
    const scale = this.sync.lampScale;
    return {
      sun: sunOn ? { direction: [_dir.x, _dir.y, _dir.z], irradiance: sunIrr } : null,
      ambient: { a, b },
      lampScale: (scale >= LAMP_CUTOFF ? scale : 0) * (this.docLook?.lampStrength ?? 1),
    };
  }

  /**
   * The light changed: the baked parts are weighted again (uniforms for the lightmap, a CPU combine and a re-upload of the bounce
   * for the volume). Nothing bakes. During a live drag the volume follows at most every {@link RELIGHT_LIVE_MS}.
   */
  private relightBaked(live = false): void {
    if (this.disposed) return;
    const l = this.liveLighting();
    this.lightVolume.light.relight(l);
    const t = now();
    if (this.relightTimer !== null) clearTimeout(this.relightTimer);
    this.relightTimer = null;
    if (!live || t - this.relightAt >= RELIGHT_LIVE_MS) {
      this.relightAt = t;
      this.lightVolume.relight(l);
      // The rooms' light changed as a rebake would have changed it: the eye measures the rooms again and re-adapts.
      if (this.lightVolume.ready) {
        this.roomLights = null;
        this.roomScanAt = -1e9;
        this.roomRetries = 0;
        this.eyeClock = 1;
      }
    } else {
      // The last value of a drag still reaches the volume.
      this.relightTimer = setTimeout(() => {
        this.relightTimer = null;
        this.relightBaked();
        this.needsDraw = true;
      }, RELIGHT_LIVE_MS);
    }
  }

  /** Wrap the scene content in a clipping group (section cuts). Loaded lazily: it lives in the node renderer module. */
  private async ensureClipGroup(): Promise<void> {
    if (this.clipGroup || this.clipLoading || this.disposed) return;
    this.clipLoading = true;
    try {
      const { ClippingGroup } = await import('three/webgpu');
      if (this.disposed) return;
      const group = new ClippingGroup() as unknown as Group & { enabled: boolean; clippingPlanes: Plane[] };
      group.name = 'section';
      group.clippingPlanes = [this.sectionPlane];
      group.enabled = false;
      this.scene.remove(this.sync.root);
      group.add(this.sync.root);
      this.scene.add(group);
      this.clipGroup = group;
      this.needsDraw = true;
    } catch (e) {
      log.warn(`section cut unavailable: ${errorMessage(e)}`);
    } finally {
      this.clipLoading = false;
    }
  }

  /** True while an automatic camera flight (framing, focus) is in progress. */
  get cameraFlying(): boolean {
    return this.rig.focusing;
  }

  /** World bounds of the room the world is modelled as (its `interior` entity), else null. */
  private roomBox(): Box3 | null {
    let box: Box3 | null = null;
    this.sync.forEachNode((node) => {
      if (!box && node.object.visible && node.entity.tags.includes('interior')) box = new Box3().setFromObject(node.content);
    });
    return box;
  }

  /** True while a fly-through tour plays (see {@link startTour}). */
  get touring(): boolean {
    return this.rig.touring;
  }

  /**
   * Fly-through: a cinematic loop around the meaningful content (low passes
   * past focus objects, high reveals), starting and ending at the current
   * view. A large scene (content radius {@link DRONE_TOUR_RADIUS} m or more,
   * two or more sections) gets a drone tour instead: a reveal, then each
   * section glided into and orbited close up, with high transits between,
   * paced by distance (its length follows the scene unless `seconds` is given). Pointer or wheel input on the canvas, or any camera command, stops
   * it. Returns false when there is nothing to tour.
   */
  startTour(seconds?: number): boolean {
    if (this.boundsDirty) this.refresh();
    const f = this.framing;
    if (!f) return false;
    const items = collectFramingItems(this.sync);
    const cam = this.perspective.position;
    // Inside a room modelled as one piece the tour stays between its walls.
    const room = this.roomBox();
    if (room && room.containsPoint(cam)) {
      const reach = (a: Vec3, b: Vec3): boolean => {
        const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        const hit = this.raycastWorld(a, [b[0] - a[0], b[1] - a[1], b[2] - a[2]], d + 0.35);
        return !hit || Math.hypot(hit.point[0] - a[0], hit.point[1] - a[1], hit.point[2] - a[2]) > d + 0.35;
      };
      const keys = roomTourKeys({ pos: [cam.x, cam.y, cam.z], target: this.orbitTarget() }, room.min.toArray() as Vec3, room.max.toArray() as Vec3, reach);
      this.rig.startTour(new CameraTour(keys, seconds ?? TOUR_SECONDS));
      this.needsDraw = true;
      return true;
    }
    // A large scene gets the drone tour: each section revealed, orbited close up and left by a high transit.
    if (f.radius >= DRONE_TOUR_RADIUS) {
      const sections = tourSections(items, f.radius);
      if (sections.length >= 2) {
        const probe = {
          ground: (x: number, z: number): number => this.raycastWorld([x, f.center[1] + f.radius * 3 + 500, z], [0, -1, 0], f.radius * 6 + 2000)?.point[1] ?? this.rig.floorY,
          clear: (a: Vec3, b: Vec3): boolean => {
            const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
            const hit = this.raycastWorld(a, [b[0] - a[0], b[1] - a[1], b[2] - a[2]], d);
            return !hit || Math.hypot(hit.point[0] - b[0], hit.point[1] - b[1], hit.point[2] - b[2]) < d * 0.25;
          },
        };
        const plan = droneTourKeys({ pos: [cam.x, cam.y, cam.z], target: this.orbitTarget() }, sections, f.center, f.radius, probe);
        plan.keys = this.keysOffRim(plan.keys);
        this.rig.startTour(new CameraTour(plan.keys, seconds ?? TOUR_SECONDS, seconds === undefined ? plan.times : undefined));
        this.needsDraw = true;
        return true;
      }
    }
    const focus: Vec3[] = [];
    for (const item of items) {
      if (focus.length >= 6) break;
      if (item.focus || (item.weight === undefined && (item.max[1] - item.min[1]) > f.radius * 0.08)) focus.push([(item.min[0] + item.max[0]) / 2, item.min[1] + (item.max[1] - item.min[1]) * 0.45, (item.min[2] + item.max[2]) / 2]);
    }
    const target = this.orbitTarget();
    // A view is clear when nothing solid stands between the camera and most of the way to what it looks at.
    const clear = (a: Vec3, b: Vec3): boolean => {
      const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      const hit = this.raycastWorld(a, [b[0] - a[0], b[1] - a[1], b[2] - a[2]], d);
      return !hit || Math.hypot(hit.point[0] - b[0], hit.point[1] - b[1], hit.point[2] - b[2]) < d * 0.25;
    };
    const keys = this.keysOffRim(tourKeys({ pos: [cam.x, cam.y, cam.z], target }, f.center, f.radius, focus, Math.max(0.5, this.rig.floorY), clear));
    this.rig.startTour(new CameraTour(keys, seconds ?? TOUR_SECONDS));
    this.needsDraw = true;
    return true;
  }

  /** The far-hills skirt round the terrain's rim (see `environment/terrain-skirt.ts`) and the sheet it was built for. */
  private terrainSkirt: { mesh: Mesh; key: string } | null = null;

  /** Build (or rebuild, when the terrain changed) the skirt that hides the terrain's rim from high views; returns the sheet. */
  private ensureSkirt(): GroundSheet | null {
    const sheet = groundSheet(this.sync);
    const key = sheet ? [sheet.minX, sheet.maxX, sheet.minZ, sheet.maxZ, sheet.minY, sheet.maxY, sheet.color ?? ''].map((v) => (typeof v === 'number' ? v.toFixed(1) : v)).join('|') : '';
    if (this.terrainSkirt && this.terrainSkirt.key !== key) {
      this.scene.remove(this.terrainSkirt.mesh);
      disposeSkirt(this.terrainSkirt.mesh);
      this.terrainSkirt = null;
    }
    if (sheet && !this.terrainSkirt) {
      const rim = rimHeights(sheet, terrainRimVertices(this.sync, sheet));
      const mesh = buildTerrainSkirt(sheet, rim, sheet.color ?? '#6f9a4a');
      this.scene.add(mesh);
      this.terrainSkirt = { mesh, key };
      this.needsDraw = true;
    }
    return sheet;
  }

  /** The framed view with the skirt in place and a camera that hangs far past the rim nudged back; null when unchanged. */
  private keepOffRim(pos: Vec3, target: Vec3): { pos: Vec3; target: Vec3 } | null {
    const sheet = this.ensureSkirt();
    if (!sheet) return null;
    const out = edgeNudge(pos, target, sheet);
    return out.pos === pos ? null : out;
  }

  /**
   * A tour's keys as game-title shots: the terrain's skirt in place, the camera inside the rim's margin, the look between
   * 30 degrees down and 6 up (the horizon or sky stays in frame), and no key looking into a near prop (a ray that ends within
   * a few metres, or well short of the subject, backs the camera off and up). The first and last key (the camera as it is) stay.
   */
  private keysOffRim(keys: TourKey[]): TourKey[] {
    const sheet = this.ensureSkirt();
    // The horizon stays in the top of the frame: the look is at most half the field of view down, less a few degrees.
    const down = Math.min(TITLE_PITCH_DOWN, Math.max((10 * Math.PI) / 180, (this.perspective.fov / 2 - 3) * (Math.PI / 180)));
    return keys.map((k, i) => {
      if (i === 0 || i === keys.length - 1) return k;
      let key = sheet ? ((o) => ({ pos: o.pos, target: o.target }))(edgeNudge(k.pos, k.target, sheet)) : k;
      key = composeKey(key, down, TITLE_PITCH_UP);
      for (let tries = 0; tries < 3; tries++) {
        const d: Vec3 = [key.target[0] - key.pos[0], key.target[1] - key.pos[1], key.target[2] - key.pos[2]];
        const len = Math.hypot(d[0], d[1], d[2]);
        if (len < 1) break;
        const hit = this.raycastWorld(key.pos, d, len);
        if (!hit) break;
        const reach = Math.hypot(hit.point[0] - key.pos[0], hit.point[1] - key.pos[1], hit.point[2] - key.pos[2]);
        if (reach > Math.max(30, len * 0.45)) break;
        // Too close to something in front of the lens: back off along the view and rise, keeping the same subject.
        const back = Math.max(18, len * 0.45);
        key = composeKey({ pos: [key.pos[0] - (d[0] / len) * back, key.pos[1] - (d[1] / len) * back + back * 0.25, key.pos[2] - (d[2] / len) * back], target: key.target }, down, TITLE_PITCH_UP);
      }
      return key;
    });
  }

  /** Stop a running tour (the camera stays where it is). */
  stopTour(): void {
    this.rig.stopTour();
  }

  /**
   * Turn the orbit camera where it stands (a look-around, not an orbit): the target swings round the eye at its own
   * distance, so the wheel still zooms toward what is in front. Yaw as in {@link setCameraPose} (positive turns left),
   * pitch positive looks up, from 69° down to 20° up. Ends a fly-through. {@link endLookAround} restores the orbit's limit.
   */
  lookAround(dYaw: number, dPitch: number): void {
    const c = this.orbit;
    if (!c || this.disposed || !Number.isFinite(dYaw) || !Number.isFinite(dPitch)) return;
    if (this.rig.touring) this.rig.stopTour();
    const eye = this.perspective.position;
    const off = _look.copy(c.target).sub(eye);
    const dist = off.length();
    if (dist < 1e-4) return;
    const yaw = Math.atan2(-off.x, -off.z) + dYaw;
    // The orbit's own limit would lift the camera to keep it from looking up: widen it while looking around.
    c.maxPolarAngle = Math.PI / 2 + LOOK_MAX_PITCH + 0.01;
    const pitch = Math.max(-1.2, Math.min(LOOK_MAX_PITCH, Math.asin(Math.max(-1, Math.min(1, off.y / dist))) + dPitch));
    const h = Math.cos(pitch) * dist;
    c.target.set(eye.x - Math.sin(yaw) * h, eye.y + Math.sin(pitch) * dist, eye.z - Math.cos(yaw) * h);
    this.perspective.lookAt(c.target);
    c.update();
    this.needsDraw = true;
  }

  /** Back to orbiting (a drag above street level): the orbit keeps above its target's level again. */
  endLookAround(): void {
    const c = this.orbit;
    if (c && c.maxPolarAngle !== undefined && c.maxPolarAngle !== ORBIT_MAX_POLAR) c.maxPolarAngle = ORBIT_MAX_POLAR;
  }

  /** Height of the camera above the ground (or whatever is under it) within 60 m; Infinity when nothing is. */
  cameraHeightAboveGround(): number {
    const e = this.perspective.position;
    const hit = this.raycastWorld([e.x, e.y, e.z], [0, -1, 0], 60);
    return hit ? e.y - hit.point[1] : Infinity;
  }

  /** The main perspective camera. */
  get camera(): PerspectiveCamera {
    return this.perspective;
  }

  /** Incrementally synchronize to `world`; resolves when procedural generation finished. */
  async setWorld(world: WorldDoc): Promise<void> {
    if (this.disposed) return;
    const prev = this.sync.world;
    this.watchdog.begin(now(), this.framesDrawn);
    if (!prev || (prev.environment !== world.environment && !deepEqual(prev.environment, world.environment))) this.applyEnvironment(world, prev !== null);
    this.avatar.setLook(world.player.character);
    // A first world, or a big replacement: nothing is drawn until its models are in and its programs linked
    // (see warmShaders), so the page never freezes on one program at a time while the world appears.
    // Counted on the document: the new entities have no scene nodes before `sync.setWorld` (counting nodes, a replacement never held).
    const hold = this.gpu.tier !== 'software' && (prev === null || addedEntities(prev, world, BULK_HOLD_ENTITIES) >= BULK_HOLD_ENTITIES);
    if (hold) this.warming = true;
    // Build what is seen first first: around the camera after an edit; for a new world around its opening view, else the
    // player's start.
    const first = world.opening?.position ?? world.player?.spawn;
    const cam = this.perspective.position;
    this.sync.setGenerationFocus(prev && this.framed ? [cam.x, cam.y, cam.z] : first ? [first[0], first[1], first[2]] : null);
    // A first world's weight on the document (its entities; triangles are known only once generated): a heavy world starts
    // lower before anything is built, so the program pre-warm links the tier the load will draw with, not the boot guess
    // (Lisbon Hills, cooked: 93 links of the medium set during generation, then the world settled on low).
    if (hold && prev === null) this.startForWeight(Object.keys(world.entities).length);
    performance.mark('aether:sync-start');
    const done = this.sync.setWorld(world);
    this.fx.setWorld(world);
    this.trackWaterBodies(world);
    this.archView.invalidate();
    this.invalidateCeilings();
    this.syncInteriorLight();
    const change = prev ? archChangeKind(prev, world) : 'geometry';
    if (change) {
      this.lightVolume.invalidate();
      this.lightmap.invalidate(change);
      this.syncing++;
      void done.finally(() => {
        this.syncing = Math.max(0, this.syncing - 1);
        this.lightVolume.invalidate();
        this.lightmap.invalidate(change);
      });
    }
    // New entities stay hidden while their geometry streams in, then grow in together.
    const added = this.growEnabled ? this.addedContent(prev, world) : [];
    for (const target of added) this.grow.hide(target);
    this.boundsDirty = true;
    this.debugDirty = true;
    this.needsDraw = true;
    // Only the first world reports: the host clears the load text when it has framed that world, and nothing clears it after a later one.
    const say = prev === null ? this.onProgress : null;
    say?.('Building the world…');
    try {
      await done;
      performance.mark('aether:sync-done');
      this.uploadStreamer?.invalidate();
      // Ceilings measured while their geometry was still streaming in are stale.
      this.invalidateCeilings();
      if (this.disposed) return;
      // Emitters follow the scene objects, which exist only now.
      if (this.sync.world === world) this.fx.syncEmitters(world);
      // The first world of a session just materialises; later builds show their plan marks first.
      if (added.length > 0) this.startGrow(added, prev !== null);
      // The plan the world loads with comes first (a heavy world starts lower), then its programs link on the driver's
      // threads while the opening view is chosen on this one (raycasts, picking trees): the two used to run one after the
      // other, 2-3 s each on an integrated GPU.
      if (hold) this.startForWeight();
      // A discrete GPU's motion chain depends on the world's weight (see applyQuality): plan again once it is known.
      if (this.gpu.tier === 'discrete' && (this.sync.entityCount >= HEAVY_WORLD.entities) !== this.heavyPlanned) {
        this.heavyPlanned = this.sync.entityCount >= HEAVY_WORLD.entities;
        this.applyQuality(this.qualityPlan.quality);
      }
      const warm = hold ? this.warmShaders(say).catch((e: unknown) => log.warn(`shader warm-up failed: ${errorMessage(e)}`)) : null;
      if (!this.framed) {
        say?.('Preparing camera…');
        await warmRaycastTrees(this.sync.root, FIRST_FRAME_BVH_MS);
        if (this.disposed || this.sync.world !== world) return;
        // Open close in, on the opening view: what is near the eye is what loads and is prepared first.
        this.framed = this.frameOpening({ duration: 0 });
        performance.mark('aether:framed');
      }
      this.syncSmallCasters();
      if (warm) await warm;
    } finally {
      if (hold) {
        this.warming = false;
        this.needsDraw = true;
      }
    }
  }

  /**
   * Link the shader programs of what the first frame shows before it is drawn. Linking is asynchronous (and runs
   * on the driver's own threads) here, whereas the first draw of every new material variant would otherwise link
   * it synchronously on the main thread, one program at a time, with the page frozen. Bounded: a slow driver
   * does not hold the load screen longer than {@link SHADER_WARMUP_MS}.
   */
  private async warmShaders(say: ((msg: string) => void) | null): Promise<void> {
    if (this.disposed || this.lost) return;
    const started = performance.now();
    // The environment map first: a map that arrives later re-keys (and recompiles) every material.
    say?.('Loading the sky…');
    performance.mark('aether:sky-start');
    await this.env.hdri.settled(HDRI_WAIT_MS);
    if (this.disposed || this.lost) return;
    performance.mark('aether:warm-start');
    say?.('Preparing shaders…');
    await this.prepareAndCompile();
    // The leaf cards fill in a task each while the programs link; bare trees must not be the first thing shown.
    await this.until(() => !this.materials.foliage.pending, FOLIAGE_WAIT_MS);
    this.shaderWarmupMs = performance.now() - started;
    performance.mark('aether:warm-end');
    // Models and people are still arriving: their programs link in rounds, not one by one inside a draw.
    void this.lateWarm();
  }

  /**
   * What the first draws would create (static batches, scatter fields, virtual-geometry stand-ins, the post chain)
   * exists before the programs are linked, so they are linked too.
   */
  private async prepareAndCompile(boundMs = SHADER_WARMUP_MS): Promise<void> {
    this.prepareBatches();
    await this.sync.waitForBatches();
    if (this.disposed || this.lost) return;
    this.sync.updateView(this.perspective, Math.max(1, Math.round(this.cssHeight * this.renderer.getPixelRatio())), 0);
    this.syncPost();
    performance.mark('aether:post-wait-start');
    await this.until(() => !this.postPending, POST_WAIT_MS);
    performance.mark('aether:compile-start');
    if (this.disposed || this.lost) return;
    await this.compileScene(boundMs);
    performance.mark('aether:compile-end');
  }

  /**
   * After the first frame: every {@link LATE_ROUND_MS} (or when the last model is in) one parallel link of whatever arrived
   * since. The draws are not held: frames keep coming, and while programs link the view keeps its last complete picture
   * (a round used to hold the draws, which kept the first picture off the screen for its whole length).
   */
  private async lateWarm(): Promise<void> {
    for (let round = 0; round < LATE_ROUNDS && !this.disposed && !this.lost; round++) {
      await this.bounded(this.sync.whenIdle(), LATE_ROUND_MS);
      if (this.disposed || this.lost || this.warming) return;
      try {
        await this.prepareAndCompile(LATE_COMPILE_MS);
      } finally {
        this.needsDraw = true;
      }
      this.syncSmallCasters();
      if (this.sync.idle) return;
    }
  }

  /**
   * Run a compile walk (its synchronous part) against the scene pass's target when a post chain draws: the render objects
   * and programs it prepares are then the ones the chain draws, not a canvas set that is never used (190 objects on a small
   * outpost, a third of a hillside town's preparation).
   */
  private compileInScenePass<T>(compile: () => T): T {
    const target = this.post?.compileTarget ?? null;
    if (!target || (globalThis as { __AETHER_COMPILE_TARGET?: boolean }).__AETHER_COMPILE_TARGET === false) return compile();
    const r = this.renderer as unknown as { getRenderTarget(): RenderTarget | null; setRenderTarget(t: RenderTarget | null): void; getMRT(): unknown; setMRT(m: unknown): void };
    const target0 = r.getRenderTarget(), mrt0 = r.getMRT();
    r.setRenderTarget(target);
    r.setMRT(null);
    try {
      return compile();
    } finally {
      r.setRenderTarget(target0);
      r.setMRT(mrt0);
    }
  }

  /**
   * Put meshes this renderer left undrawn for distance (far room contents, specks) back on the drawn layer for the
   * duration of a compile gather, so their programs link with the rest instead of on the frame they come back into view
   * (fifteen synchronous links, a 3-second frame on an integrated GPU). Returns the restore.
   */
  private uncullForCompile(): () => void {
    const moved: Array<{ m: Object3D; mask: number }> = [];
    // One mesh per program is enough to link it: bringing back every far room put all of a street's furnished interiors
    // (2,900 meshes, 1,300 geometries) on the GPU at load (+1.3 GB on an integrated GPU, the page out of memory).
    const seen = new Set<string>();
    for (const set of [this.farInteriors, this.smallHidden] as Iterable<Object3D>[]) {
      for (const m of set) {
        const mask = m.layers.mask;
        if (mask === 1 << FAR_INTERIOR_LAYER || mask === 1 << SMALL_MESH_LAYER) {
          const key = programKey(m);
          if (seen.has(key)) continue;
          seen.add(key);
          moved.push({ m, mask });
          m.layers.set(0);
        }
      }
    }
    return () => {
      for (const { m, mask } of moved) if (m.layers.mask === 1) m.layers.mask = mask;
    };
  }

  /** Link the programs of a new quality plan before drawing with it (see applyQuality). One at a time; never throws. */
  private async rewarm(): Promise<void> {
    if (this.disposed || this.lost) return;
    // Rapid toggles: the walk under way links the previous plan's programs; the newest plan gets its own walk after it.
    if (this.rewarming) {
      this.rewarmAgain = true;
      return;
    }
    this.rewarming = true;
    this.rewarmAgain = false;
    // Let the plan's own changes (post chain, lights, shadow maps) settle into the scene for a frame first.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (this.disposed || this.lost || this.warming) {
      this.rewarming = false;
      this.rewarmAgain = false;
      return;
    }
    // No hold on the draws (`warming`): frames keep coming with what is linked, the rebuild shows the last complete
    // picture meanwhile (see rebuildSince), and the compile walk yields so input and the frame loop stay responsive.
    try {
      await this.prepareAndCompile(REWARM_MS);
    } catch (e) {
      log.warn(`re-warm after a plan change failed: ${errorMessage(e)}`);
    } finally {
      this.rewarming = false;
      this.needsDraw = true;
      if (this.rewarmAgain && !this.disposed && !this.lost) {
        this.rewarmAgain = false;
        void this.rewarm();
      } else this.rewarmAgain = false;
    }
  }

  private rewarming = false;
  private programKey = '';

  /** Meshes that stopped casting into the sun's shadow map because they are small (mesh and its own flag before). */
  private readonly smallCasters = new Map<Mesh, boolean>();

  /**
   * On the low tier the sun's shadow pass draws what is big enough to leave a shadow worth seeing: a bird, a fish or a
   * butterfly is a dozen draw calls there for a few pixels of shadow, a flock is hundreds, and scattered fields are
   * thousands of triangles. Buildings, terrain and large props keep theirs. Restores the flags when the tier rises again.
   */
  private syncSmallCasters(): void {
    const on = this.qualityPlan.tier === 'low' && this.qualityPlan.quality === 'realtime';
    if (!on) {
      for (const [m, was] of this.smallCasters) m.castShadow = was;
      this.smallCasters.clear();
      return;
    }
    const world = this.sync.world;
    if (!world) return;
    for (const [id, e] of Object.entries(world.entities)) {
      if (e.template || e.castShadow === false) continue;
      const node = this.sync.node(id);
      if (!node) continue;
      let small = false;
      if (e.shape.kind === 'asset') {
        _bounds.setFromObject(node.content);
        small = !_bounds.isEmpty() && Math.max(_bounds.max.x - _bounds.min.x, _bounds.max.y - _bounds.min.y, _bounds.max.z - _bounds.min.z) < SMALL_CASTER_METRES;
      }
      node.content.traverse((o) => {
        const m = o as Mesh;
        if (m.isMesh !== true) return;
        // Scattered fields (trees, shrubs, grass) are thousands of triangles each in the shadow pass.
        const drop = small || (m as { isInstancedMesh?: boolean }).isInstancedMesh === true;
        if (drop && m.castShadow) {
          this.smallCasters.set(m, true);
          m.castShadow = false;
        } else if (!drop && this.smallCasters.has(m)) {
          m.castShadow = this.smallCasters.get(m) as boolean;
          this.smallCasters.delete(m);
        }
      });
    }
  }

  /** Meshes of room contents this renderer moved to {@link FAR_INTERIOR_LAYER}. */
  private readonly farInteriors = new Set<Mesh>();
  /** Room-content entities of the world last scanned (ids), and that world. */
  private interiorIds: string[] = [];
  private interiorWorld: unknown = null;
  private interiorFrame = 0;

  /**
   * On the cheaper tiers room contents (furniture, drawers, lamps, fittings) farther than `interiorDrawDistance` from the eye are
   * not drawn, in the view or the sun's shadow map: a few dim pixels behind glass from the street, and a draw call each in both
   * passes. Only meshes that draw themselves move (merged and batched members stay with their merge); every few frames, and
   * everything comes back when the eye comes near or the tier rises.
   */
  private cullFarInteriors(): void {
    const reach = interiorDrawDistance(this.qualityPlan.tier, this.qualityPlan.quality !== 'realtime', this.gpu.tier);
    if (!Number.isFinite(reach)) {
      if (this.farInteriors.size > 0) {
        for (const m of this.farInteriors) if (m.layers.mask === 1 << FAR_INTERIOR_LAYER) m.layers.set(0);
        this.farInteriors.clear();
        this.frameInvalidation.change();
        // Room contents far from the eye: a soft refresh (their sun shadows fall inside the rooms).
        this.sunMapView = true;
      }
      return;
    }
    if (++this.interiorFrame % 10 !== 1) return;
    const world = this.sync.world;
    if (!world) return;
    if (world !== this.interiorWorld) {
      this.interiorWorld = world;
      // Meshes of rebuilt or removed entities are no longer in the scene.
      for (const m of this.farInteriors) if (m.parent === null) this.farInteriors.delete(m);
      this.interiorIds = [];
      for (const [id, e] of Object.entries(world.entities)) if (!e.template && interiorContent(e.arch)) this.interiorIds.push(id);
    }
    const eye = this.perspective.position;
    const r2 = reach * reach;
    let changed = false;
    for (let i = 0; i < this.interiorIds.length; i++) {
      const node = this.sync.node(this.interiorIds[i] as string);
      if (!node) continue;
      const m = node.object.matrixWorld.elements;
      const dx = (m[12] as number) - eye.x;
      const dy = (m[13] as number) - eye.y;
      const dz = (m[14] as number) - eye.z;
      const far = dx * dx + dy * dy + dz * dz > r2;
      for (let j = 0; j < node.bindings.length; j++) {
        const mesh = (node.bindings[j] as { mesh: Mesh }).mesh;
        if (far) {
          if (mesh.layers.mask === 1) {
            mesh.layers.set(FAR_INTERIOR_LAYER);
            this.farInteriors.add(mesh);
            changed = true;
          }
        } else if (this.farInteriors.delete(mesh)) {
          // A merge may have taken the mesh meanwhile: only the layer this renderer set is given back.
          if (mesh.layers.mask === 1 << FAR_INTERIOR_LAYER) {
            mesh.layers.set(0);
            changed = true;
          }
        }
      }
    }
    // Merged room contents (a storey's furniture per material) go by the distance to their bounds.
    for (const mesh of this.sync.mergedInteriors()) {
      const g = mesh.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      const bs = g.boundingSphere;
      // A merge built in the background starts empty: measure it again once it has geometry.
      if (!bs || !(bs.radius > 0)) { g.boundingSphere = null; continue; }
      _center.copy(bs.center).applyMatrix4(mesh.matrixWorld);
      const far = _center.distanceTo(eye) - bs.radius > reach;
      if (far) {
        if (mesh.layers.mask === 1) {
          mesh.layers.set(FAR_INTERIOR_LAYER);
          this.farInteriors.add(mesh);
          changed = true;
        }
      } else if (this.farInteriors.delete(mesh) && mesh.layers.mask === 1 << FAR_INTERIOR_LAYER) {
        mesh.layers.set(0);
        changed = true;
      }
    }
    // A new frame; the sun's map catches up at its next redraw (a far room's furniture shadow is not worth one).
    if (changed) this.frameInvalidation.change();
  }

  private readonly smallHidden = new Set<Mesh>();
  private smallFrame = 0;
  private smallWorld: unknown = null;
  private smallIds: string[] = [];

  /**
   * On integrated and unrecognised GPUs, in the realtime view, meshes whose bounding sphere covers under
   * {@link SMALL_MESH_PX} pixels of the picture are not drawn (nor cast into the sun map). A town seen whole is
   * thousands of such specks; each costs a draw call and its triangles. Every few frames; they come back as the eye nears.
   * Instanced and skinned meshes are left alone (their bounds are not one object's).
   */
  private cullSmallMeshes(): void {
    const on = this.qualityPlan.quality === 'realtime' && (this.gpu.tier === 'integrated' || this.gpu.tier === 'unknown');
    if (!on) {
      if (this.smallHidden.size > 0) {
        for (const m of this.smallHidden) if (m.layers.mask === 1 << SMALL_MESH_LAYER) m.layers.set(0);
        this.smallHidden.clear();
        this.frameInvalidation.change();
      }
      return;
    }
    if (++this.smallFrame % 10 !== 3) return;
    const world = this.sync.world;
    if (!world) return;
    if (world !== this.smallWorld) {
      this.smallWorld = world;
      for (const m of this.smallHidden) if (m.parent === null) this.smallHidden.delete(m);
      this.smallIds = [];
      for (const [id, e] of Object.entries(world.entities)) if (!e.template) this.smallIds.push(id);
    }
    const cam = this.perspective;
    const eye = cam.position;
    // Pixels per metre at one metre: half the drawn height over tan(half the vertical field of view).
    const k = (this.domElement.height / 2) / Math.tan((cam.fov * Math.PI) / 360);
    const minR = SMALL_MESH_PX / k;
    let changed = false;
    for (let i = 0; i < this.smallIds.length; i++) {
      const node = this.sync.node(this.smallIds[i] as string);
      if (!node) continue;
      for (let j = 0; j < node.bindings.length; j++) {
        const mesh = (node.bindings[j] as { mesh: Mesh }).mesh;
        if ((mesh as { isInstancedMesh?: boolean }).isInstancedMesh || (mesh as { isSkinnedMesh?: boolean }).isSkinnedMesh) continue;
        const g = mesh.geometry;
        if (!g) continue;
        if (!g.boundingSphere) g.computeBoundingSphere();
        const bs = g.boundingSphere;
        if (!bs) continue;
        const e = mesh.matrixWorld.elements;
        const sx = Math.hypot(e[0] as number, e[1] as number, e[2] as number), sy = Math.hypot(e[4] as number, e[5] as number, e[6] as number), sz = Math.hypot(e[8] as number, e[9] as number, e[10] as number);
        const radius = bs.radius * Math.max(sx, sy, sz);
        const cx = (e[0] as number) * bs.center.x + (e[4] as number) * bs.center.y + (e[8] as number) * bs.center.z + (e[12] as number);
        const cy = (e[1] as number) * bs.center.x + (e[5] as number) * bs.center.y + (e[9] as number) * bs.center.z + (e[13] as number);
        const cz = (e[2] as number) * bs.center.x + (e[6] as number) * bs.center.y + (e[10] as number) * bs.center.z + (e[14] as number);
        const d = Math.max(0.001, Math.hypot(cx - eye.x, cy - eye.y, cz - eye.z) - radius);
        const small = radius < minR * d;
        if (small) {
          if (mesh.layers.mask === 1) {
            mesh.layers.set(SMALL_MESH_LAYER);
            this.smallHidden.add(mesh);
            changed = true;
          }
        } else if (this.smallHidden.delete(mesh)) {
          if (mesh.layers.mask === 1 << SMALL_MESH_LAYER) {
            mesh.layers.set(0);
            changed = true;
          }
        }
      }
    }
    if (changed) this.frameInvalidation.change();
  }

  /** Skinned assets (animals) this renderer hid for being far away on the low tier. */
  private readonly hiddenFar = new Set<Object3D>();
  private readonly skinnedAsset = new AssetSkinCache();
  private farCullFrame = 0;

  /**
   * On the low tier a skinned asset (a bird, a fish, a deer) farther than {@link FAR_ANIMAL_METRES} from the eye is not
   * drawn: each of its parts is a draw call and a skinning pass on a CPU that has none to spare, for a speck in the
   * fog. Every few frames; they come back when the eye comes near or the tier rises.
   */
  private cullFarAnimals(): void {
    const on = this.qualityPlan.tier === 'low' && this.qualityPlan.quality === 'realtime';
    if (!on) {
      if (this.hiddenFar.size > 0) {
        for (const o of this.hiddenFar) o.visible = true;
        this.hiddenFar.clear();
      }
      return;
    }
    if (++this.farCullFrame % 12 !== 1) return;
    const world = this.sync.world;
    if (!world) return;
    const eye = this.perspective.position;
    let changed = false;
    for (const [id, e] of Object.entries(world.entities)) {
      if (e.template || e.shape.kind !== 'asset') continue;
      const node = this.sync.node(id);
      if (!node) continue;
      if (!this.skinnedAsset.hasSkin(node)) {
        // A rebuilt asset may no longer contain skin; release only visibility we own.
        if (this.hiddenFar.delete(node.content)) {
          node.content.visible = node.characterBody === null;
          changed = true;
        }
        continue;
      }
      const m = node.object.matrixWorld.elements;
      const dx = (m[12] as number) - eye.x;
      const dz = (m[14] as number) - eye.z;
      const far = dx * dx + dz * dz > FAR_ANIMAL_METRES * FAR_ANIMAL_METRES;
      if (far && node.content.visible) {
        node.content.visible = false;
        this.hiddenFar.add(node.content);
        changed = true;
      } else if (!far && this.hiddenFar.has(node.content)) {
        node.content.visible = true;
        this.hiddenFar.delete(node.content);
        changed = true;
      }
    }
    if (changed) this.needsDraw = true;
  }

  /**
   * Link every program the scene needs, bounded by {@link SHADER_WARMUP_MS}. Never throws.
   *
   * three's `compileAsync` walks every render item and yields to the browser after each one, so a world of a thousand
   * meshes spends seconds on bookkeeping while only a few dozen distinct programs exist. One representative per
   * (material, geometry layout, object kind) is compiled; the others are hidden for the instant the list is gathered
   * (it is gathered synchronously, before the first await). Objects out of view count as well: the camera moves on.
   */
  private async compileScene(boundMs = SHADER_WARMUP_MS): Promise<void> {
    // From here the world asks for its own programs: the rest of the pre-warmed set would only queue in front of them.
    this.programCache?.worldCompiling();
    // The lamp slots first: the first draw moves the entity lamps behind them, and a walk that saw the lamps themselves
    // built every lit material for another light set (Kestrel Outpost: 25 lit programs linked during the load and thrown
    // away at its first draw).
    this.syncLampSlots();
    const webgpu = (this.renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend === true;
    const restoreEffects = this.fx.vfx.prepareForCompile();
    const changed: Array<{ o: Object3D; visible: boolean; culled: boolean }> = [];
    const seen = new Set<string>();
    this.scene.traverseVisible((o) => {
      const m = o as Mesh;
      if (m.isMesh !== true && (o as { isPoints?: boolean }).isPoints !== true && (o as { isLine?: boolean }).isLine !== true) return;
      const mat = m.material as Material | Material[];
      const mats = Array.isArray(mat) ? mat : [mat];
      const geo = m.geometry;
      const attrs = geo ? Object.keys(geo.attributes).join(',') + (geo.index ? '|i' : '') : '';
      const kind = `${(o as { isInstancedMesh?: boolean }).isInstancedMesh ? 'I' : ''}${(o as { isSkinnedMesh?: boolean }).isSkinnedMesh ? `S${(o as { skeleton?: { bones: unknown[] } }).skeleton?.bones.length ?? 0}` : ''}${o.receiveShadow ? 'r' : ''}${o.castShadow ? 'c' : ''}${o.layers.mask}`;
      const key = `${mats.map((x) => x.uuid).join('+')}|${attrs}|${kind}`;
      if (!FULL_WARMUP && seen.has(key)) {
        changed.push({ o, visible: true, culled: false });
        o.visible = false;
        return;
      }
      seen.add(key);
      // WebGL links on the frame, so objects out of view are compiled now too (the camera moves on). WebGPU builds
      // pipelines off the frame: what is out of view prepares when it comes in, without a freeze, and preparing a whole
      // furnished street up front took a fully loaded WebGPU page past 5 GB.
      if (o.frustumCulled && !webgpu) {
        o.frustumCulled = false;
        changed.push({ o, visible: false, culled: true });
      }
    });
    // The footprints of a building are hidden until there are some, and their program is one of the heaviest small ones.
    const prints = this.contact.mesh;
    const showPrints = !prints.visible && this.archView.active;
    if (showPrints) prints.visible = true;
    const restore = (): void => {
      for (const c of changed) {
        if (c.culled) c.o.frustumCulled = true;
        else c.o.visible = c.visible;
      }
      if (showPrints) prints.visible = false;
      restoreEffects();
    };
    const recull = this.uncullForCompile();
    try {
      const done = this.compileInScenePass(() => this.renderer.compileAsync(this.scene, this.perspective, this.scene));
      recull();
      restore();
      await this.bounded(done, boundMs);
    } catch (e) {
      recull();
      restore();
      log.warn(`shader warm-up failed: ${errorMessage(e)}`);
    }
  }

  /** Resolves when `done()` holds (polled), or after `ms`. */
  private until(done: () => boolean, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const end = performance.now() + ms;
      const poll = (): void => {
        if (done() || performance.now() >= end || this.disposed) resolve();
        else setTimeout(poll, 25);
      };
      poll();
    });
  }

  /** `p`, or give up waiting for it after `ms`. */
  private async bounded(p: Promise<unknown>, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([p, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Content groups of renderable entities that `world` adds to `prev` (all of them for a first world). */
  private addedContent(prev: WorldDoc | null, world: WorldDoc): Object3D[] {
    const out: Object3D[] = [];
    for (const [id, entity] of Object.entries(world.entities)) {
      if (entity.template || entity.shape.kind === 'none' || (prev && Object.hasOwn(prev.entities, id))) continue;
      const node = this.sync.node(id);
      if (node && !node.transient) out.push(node.content);
    }
    return out;
  }

  /** Start the grow-in ripple of `targets`, staggered by distance from the content center. */
  private startGrow(targets: readonly Object3D[], marks = true): void {
    const plan = this.grow.withFullScale(() => {
      const framing = contentFraming(collectFramingItems(this.sync));
      const cx = framing?.center[0] ?? 0;
      const cz = framing?.center[2] ?? 0;
      return targets.map((target) => {
        if (!target.parent) return { target, delay: 0, overshoot: false };
        target.getWorldPosition(_pos);
        _one.setFromObject(target);
        const radius = _one.isEmpty() ? 0 : _one.getSize(_corner).length() / 2;
        return { target, delay: growDelay(Math.hypot(_pos.x - cx, _pos.z - cz)), overshoot: radius <= GROW_OVERSHOOT_MAX_RADIUS };
      });
    });
    // The plan first: corner brackets where each object will stand, then it grows into them.
    const lead = this.blueprintEnabled && marks ? this.showBlueprint(targets) : 0;
    for (const p of plan) this.grow.start(p.target, p.delay + lead, p.overshoot);
    this.needsDraw = true;
  }

  /** Bracket the largest of `targets` (full-scale bounds); returns the grow lead time (s). */
  private showBlueprint(targets: readonly Object3D[]): number {
    const boxes = this.grow.withFullScale(() => {
      const out: Array<{ box: MarkBox; size: number }> = [];
      for (const target of targets) {
        if (!target.parent) continue;
        _one.setFromObject(target);
        if (_one.isEmpty()) continue;
        const size = _one.getSize(_corner).lengthSq();
        if (!Number.isFinite(size) || size > 400 * 400) continue; // terrain-sized backdrops are not "objects"
        out.push({ box: markBoxOf(_one), size });
      }
      return out;
    });
    if (boxes.length === 0) return 0;
    boxes.sort((a, b) => b.size - a.size);
    this.blueprint.show(boxes.slice(0, MAX_BLUEPRINT_BOXES).map((b) => b.box));
    return BLUEPRINT_LEAD_SECONDS;
  }

  /**
   * Replay a verification run's motion trace: ghost copies of the bodies
   * that moved re-enact it over the edited world, leaving fading trails.
   * Resolves true once it plays (false when there is nothing to show).
   */
  async playProof(trace: ProofTrace, opts: ProofReplayOptions = {}): Promise<boolean> {
    const world = this.sync.world;
    if (this.disposed || !world) return false;
    // Bring the motion close enough to read; the replay waits for the camera to arrive.
    this.reveal(trace.ids, FRAME_DURATION, PROOF_MIN_SHARE);
    const ok = await this.proof.start(world, trace, opts);
    this.needsDraw = true;
    return ok;
  }

  /**
   * Export the world's meshes (current pose) as binary glTF: the same
   * flattened pipeline as {@link exportGltf}, so grow-in is finished first
   * and batched / merged meshes export as drawn.
   */
  async exportGlb(): Promise<ArrayBuffer> {
    const r = await this.exportGltf({ binary: true });
    if (typeof r.data === 'string') throw new Error('the exporter returned no binary data');
    return r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength) as ArrayBuffer;
  }

  /** Remove the plan marks (corner brackets) of the last build. */
  clearBlueprint(): void {
    if (!this.blueprint.active) return;
    this.blueprint.clear();
    this.needsDraw = true;
  }

  /**
   * Replay a playtest run: a ghost player walks the recorded path over the
   * rendered world. Time is controlled with {@link seekGhost}, {@link pauseGhost},
   * {@link playGhost} and {@link setGhostSpeed}. Returns false for a malformed trace.
   */
  startGhost(trace: GhostTrace, opts: { speed?: number; autoplay?: boolean; onEnd?: () => void } = {}): boolean {
    if (this.disposed) return false;
    const ok = this.ghostRun.start(trace, opts);
    this.needsDraw = true;
    return ok;
  }

  /** Show the ghost at a live position while the bot is still playing (null removes it). */
  ghostLive(pos: Vec3 | null): void {
    if (this.disposed) return;
    if (pos) this.ghostRun.live(pos[0], pos[1], pos[2]);
    else this.ghostRun.stopLive();
    this.needsDraw = true;
  }

  /** Remove the ghost player. */
  stopGhost(): void {
    if (!this.ghostRun.active) return;
    this.ghostRun.stop();
    this.needsDraw = true;
  }

  /** Jump the ghost to a time in seconds. */
  seekGhost(t: number): void {
    this.ghostRun.seek(t);
    this.needsDraw = true;
  }

  /** Resume the ghost (from the start if it had finished). */
  playGhost(): void {
    this.ghostRun.play();
    this.needsDraw = true;
  }

  /** Pause the ghost. */
  pauseGhost(): void {
    this.ghostRun.pause();
  }

  /** Playback speed of the ghost (0.1–16). */
  setGhostSpeed(v: number): void {
    this.ghostRun.setSpeed(v);
  }

  /** State of the ghost for a player UI. */
  get ghostState(): { active: boolean; playing: boolean; time: number; length: number; speed: number } {
    const g = this.ghostRun;
    return { active: g.active, playing: g.playing, time: g.time, length: g.length, speed: g.rate };
  }

  /** The ghost's world position (feet), or null when there is none. */
  ghostPosition(): [number, number, number] | null {
    return this.ghostRun.active ? this.ghostRun.position() : null;
  }

  /** Stop a running proof replay. */
  stopProof(): void {
    if (!this.proof.active) return;
    this.proof.stop();
    this.needsDraw = true;
  }

  /** True while a proof replay runs. */
  get proofActive(): boolean {
    return this.proof.active;
  }

  private applyEnvironment(world: WorldDoc, asked = false): void {
    const env = world.environment;
    this.endLiveEnvironment();
    this.shaftsUnavailable = false;
    this.env.apply(env, this.scene);
    this.applyWind(env.wind);
    this.docGrade = env.grade ?? null;
    this.docLook = env.look ?? null;
    this.docExposure = env.exposure ?? 1;
    setFoliageTint(env.look?.foliageTint ?? null);
    // Applies to materials created afterwards (the entities of this world are built after its environment).
    this.materials.shaderBudget = env.look?.shaderBudget === 'hero' ? 'hero' : 'normal';
    this.applyLightBake(env.lightBake, asked);
    this.syncInteriorLight();
    this.applyLampScale();
    // The baked light is re-lightable: a new hour, sky or sun re-weights it, never bakes it again.
    this.relightBaked();
    this.applyLook();
    this.fx.setLighting(this.env.sun, this.env.hemi);
    this.lightRooms(env);
    this.rig.floorY = env.ground && this.env.skyState.showGround ? MIN_ORBIT_HEIGHT : Number.NEGATIVE_INFINITY;
    this.boundsDirty = true;
    this.needsDraw = true;
  }

  /** Set the wind of the world (grass and tree sway, wave heading and steepness) and re-tune the water shaders. */
  private applyWind(wind: { speed: number; direction: number } | undefined): void {
    const changed = wind ? setWind(wind.speed, wind.direction) : setWind(2.5, 20);
    if (changed) this.materials.retuneWater();
  }

  /** Water per frame: the clock, rings from bodies in the water, the planar reflection's height and the eye under the surface. */
  private stepWater(dt: number, animate: boolean): void {
    const surfaces = this.water.all;
    if (surfaces.length === 0) {
      if (this.env.isUnderwater) this.env.setUnderwater(null);
      reflectionOn.value = 0;
      // A river or fall drawn by a generator is no primitive water body, but its shader still runs on the water clock.
      if (animate && this.materials.hasMovingWater) {
        advanceWater(dt);
        this.frameInvalidation.animate();
      }
      return;
    }
    if (animate) {
      advanceWater(dt);
      this.water.update(dt);
      // Waves animate the frame, not the sun's shadow map (water casts nothing): no redraw of every caster for them.
      this.frameInvalidation.animate();
    }
    const sky = this.env.skyState;
    if (sky !== this.waterSky) {
      this.waterSky = sky;
      setSkyColours(sky.hemiSky, sky.zenith);
    }
    const dominant = this.water.dominant;
    if (dominant) reflectionY.value = dominant.y;
    else reflectionOn.value = 0;
    const under = this.water.underwater(this.perspective);
    this.env.setUnderwater(under);
  }

  /** What the water is doing now (tier, planar mirror size and readiness, live rings, surfaces): diagnostics and benchmarks. */
  waterDebug(): { tier: string; surfaces: number; mirrorUsed: boolean; backdrop: { used: boolean; draws: number; size: [number, number] }; mirrorReady: boolean; mirrorSize: [number, number]; captureMirrorSize: [number, number] | null; rings: number; underwater: boolean } {
    const m = this.materials.mirror.mirror;
    return { tier: this.materials.waterTier ?? 'off', surfaces: this.water.all.length, mirrorUsed: this.materials.mirror.used, backdrop: { used: this.materials.backdrop.used, draws: this.materials.backdrop.draws, size: [this.materials.backdrop.target.width, this.materials.backdrop.target.height] }, mirrorReady: m.ready, mirrorSize: [m.target.width, m.target.height], captureMirrorSize: m.peak, rings: RippleField.live(), underwater: this.env.isUnderwater };
  }

  /** Start a ring on the water at world (x, z), strength 0..1 (a footstep 0.2, a splash 1). The surface answers wherever there is water. */
  emitRipple(x: number, z: number, strength = 0.6): void {
    if (RippleField.emit(x, z, strength) >= 0) this.needsDraw = true;
  }

  /** The scene without the water, drawn before the frame for the water's depth and refraction (WebGPU, standard and high tiers). */
  private renderBackdrop(waterVisible: boolean): void {
    const backdrop = this.materials.backdrop;
    if (!waterVisible || !backdrop.used || this.water.all.length === 0) return;
    backdrop.render(this.renderer, this.scene, this.perspective, this.materials.waterMaterials());
  }

  /** The planar water reflection, drawn before the frame (high tier, camera above the dominant surface). */
  private renderMirror(waterVisible: boolean): void {
    const mirror = this.materials.mirror;
    const dominant = this.water.dominant;
    if (!waterVisible || !mirror.used || !dominant || this.water.all.length === 0) {
      reflectionOn.value = 0;
      return;
    }
    const hide = this.materials.waterMaterials();
    const drawn = mirror.mirror.render(this.renderer, this.scene, this.perspective, dominant.y, hide);
    if (this.captureActive) this.captureMirrorSize = [mirror.mirror.target.width, mirror.mirror.target.height];
    reflectionOn.value = drawn ? 1 : 0;
  }

  /** Watch the moving bodies of `world` so water answers when they enter it. */
  private trackWaterBodies(world: WorldDoc): void {
    this.water.clearMovers();
    this.water.setWorld(world);
    if (this.water.all.length === 0) return;
    for (const [id, e] of Object.entries(world.entities)) {
      if (e.template || !e.visible || e.shape.kind === 'none') continue;
      const moves = e.physics?.body === 'dynamic' || e.physics?.body === 'kinematic' || e.npc !== undefined || e.character !== undefined || e.behaviors.length > 0;
      if (!moves || e.material?.preset === 'water') continue;
      const s = e.shape;
      const below = s.kind === 'primitive' ? ((s.size[1] ?? 0) * Math.abs(e.transform.scale[1] ?? 1)) / 2 : 0;
      this.water.track(id, (out) => {
        const node = this.sync.node(id);
        if (!node) return false;
        node.object.getWorldPosition(out);
        out.y -= below;
        return true;
      });
    }
    this.water.track('avatar', (out) => {
      if (!this.avatar.isPlaced || this.avatar.group.visible === false) return false;
      out.copy(this.avatar.group.position);
      return true;
    });
  }

  private waterSky: unknown = null;
  private captureMirrorSize: [number, number] | null = null;

  /**
   * Switch the low-memory budget at runtime: the pixel ratio, shadow map,
   * post pass and generator cache follow immediately (GPU targets are
   * released); MSAA and the instance budget only change with a new renderer.
   */
  setLowMemory(on: boolean): void {
    this.lowMemory = on;
    this.adaptiveTier.reset();
    this.budget = this.budgetFor(on);
    this.applyQuality(this.qualityPlan.quality);
    this.generatorCache?.setByteLimit(this.budget.generatorCacheBytes);
    this.resize(this.cssWidth, this.cssHeight);
    this.boundsDirty = true;
    this.needsDraw = true;
  }

  /**
   * `sharp` (default): the resolution stays high and stable, frames may run at 30-45 fps on a weak GPU; `smooth`: the
   * resolution falls aggressively to hold 60 fps (soft in motion).
   */
  setMotionProfile(profile: MotionProfile): void {
    if (profile === this.motionProfile || !MOTION_PROFILES[profile]) return;
    this.motionProfile = profile;
    this.motionScale = 1;
    this.adaptive.configure(motionOptions(profile, this.gpu.tier));
    this.resize(this.cssWidth, this.cssHeight);
  }

  get motionProfileNow(): MotionProfile {
    return this.motionProfile;
  }

  /** Turn adaptive resolution on or off (off restores the full budget resolution at once). */
  setAdaptiveResolution(on: boolean): void {
    this.adaptiveWanted = on;
    if (on && !this.qualityPlan.adaptiveResolution) return;
    this.adaptive.enabled = on;
    if (!on && this.adaptive.scale !== 1) {
      this.adaptive.reset();
      this.resize(this.cssWidth, this.cssHeight);
    }
  }

  /** @deprecated alias of {@link setLowMemory}. */
  setLowPower(on: boolean): void {
    this.setLowMemory(on);
  }

  /** True while the low-memory budget is active. */
  get lowMemoryMode(): boolean {
    return this.lowMemory;
  }

  /** Ask for a frame on the next on-demand {@link render} (e.g. after an external camera change). */
  requestRender(): void {
    this.needsDraw = true;
  }

  /** Ask for a frame because the view moved (camera controls): the sun's cached shadow map stays. */
  requestViewFrame(): void {
    this.frameInvalidation.change();
  }

  /** GPU resources becoming ready do not mean the user moved the view again. */
  /**
   * Ask for a frame because something finished preparing. `casters`: the preparation queue drained, so everything the
   * sun's map skipped while it prepared is ready and the map is drawn again; otherwise (programs linked, a merge published,
   * a frame shown or skipped while objects still prepare, a post chain built) it refreshes softly, every few frames: these
   * come many times a second while a world streams in, and drawing every caster again each time doubled the cost of a
   * preparation lasting seconds on an integrated GPU.
   */
  private requestPreparedFrame(casters = true): void {
    this.frameInvalidation.prepared();
    // Newly prepared objects join the sun map on the view-refresh cadence: while the camera moves, objects coming into
    // view finish preparing many times a second, and each used to redraw every caster.
    if (casters) this.sunMapView = true;
    else this.sunMapSoft = true;
  }

  /**
   * The renderer's KTX2 loader for block-compressed textures (self-tested), or null when this browser or GPU
   * cannot transcode them; callers then load the original images.
   */
  compressedTextureLoader(): Promise<KTX2Loader | null> {
    return this.compression.loader();
  }

  /**
   * Re-mount entities that show the given asset ids (user imports registered
   * after the world loaded); the environment HDRI is re-requested too.
   */
  refreshAssets(assetIds?: ReadonlySet<string>): void {
    if (this.sync.refreshAssets(assetIds) > 0) this.needsDraw = true;
    // Photographed finish maps from the library (once the catalog is in).
    if (!assetIds && getCatalog()) {
      this.materials.finishes.usePhotos(photoFinishResolver());
      // The library is in: set up the KTX2 transcoder ahead of the first model, but only after the first frame and a pause:
      // its 224 kB of WebAssembly would otherwise share a slow link with the textures the first picture is waiting for
      // (a model that asks sooner starts it itself).
      void this.waitForFrames(1, 120_000).then(() => {
        if (typeof setTimeout !== 'function') return;
        setTimeout(() => {
          if (!this.disposed && !this.lost) void this.compression.loader();
        }, KTX2_SETUP_DELAY_MS);
      });
    }
    const env = this.sync.world?.environment;
    if (env?.hdri && (!assetIds || assetIds.has(env.hdri))) this.env.hdri.reload();
  }

  /** Current locomotion gait of an animated asset entity (idle / walk / run), or null. */
  gaitOf(id: EntityId): 'idle' | 'walk' | 'run' | null {
    return this.sync.gaitOf(id);
  }

  /** Number of animated asset entities. */
  get animatedCount(): number {
    return this.sync.animatedCount;
  }

  /**
   * Trimesh colliders of a loaded `model` entity, in its own frame (physics asks for them when the entity's collider is
   * `trimesh`); undefined until the model is in.
   */
  modelColliders(id: EntityId): ColliderDesc[] | undefined {
    const obj = this.sync.object(id);
    if (!obj) return undefined;
    const descs = modelColliderDescs(obj);
    return descs.length > 0 ? descs : undefined;
  }

  /** Generator output of an entity (procedural colliders for physics). */
  getGeneratorOutput(id: EntityId): GeneratorOutput | undefined {
    return this.sync.getOutput(id);
  }

  /**
   * Seed the generator cache with an output computed elsewhere (e.g. in a
   * worker), so the next build of this exact shape is a cache hit instead of
   * a main-thread generation. Built-in generators only.
   */
  primeGeneratorOutput(shape: ProceduralShape, output: GeneratorOutput): void {
    if (!this.generatorCache || Object.hasOwn(this.sync.world?.generators ?? {}, shape.generator)) return;
    this.generatorCache.set(proceduralOutputKey(shape, { generators: {} }), output);
  }

  /** Apply packed physics poses (`PhysicsWorld.writeTransforms`). Zero allocations. */
  applyTransforms(packed: Float32Array, order: EntityId[]): void {
    this.sync.applyTransforms(packed, order);
    if (this.characters.size > 0) this.peopleDriven = true;
    // Bodies moved by the simulation are animated casters: the sun map refreshes on the throttled soft path
    // (see sunMapSoftRefreshFrames) instead of every caster being drawn again every frame of play.
    this.frameInvalidation.change();
    this.sunMapSoft = true;
  }

  /** Runtime property override (from logic). Invalid paths/values are ignored. */
  setEntityProperty(id: EntityId, path: string, value: Json): void {
    if (!this.sync.setProperty(id, path, value)) return;
    this.needsDraw = true;
    if (path.startsWith('transform') && this.sync.hasCharacter(id)) this.peopleDriven = true;
    // Only geometry-affecting paths change bounds (material/light tweaks must not trigger refits).
    if (path === 'visible' || path.startsWith('transform') || path.startsWith('shape')) this.boundsDirty = true;
  }

  /** Drop runtime overrides (call on play reset). */
  clearRuntimeOverrides(): void {
    this.sync.clearOverrides();
    // View-mode overrides (sectioned walls) were dropped too: re-apply them.
    this.archView.invalidate();
    this.boundsDirty = true;
    this.needsDraw = true;
  }

  /**
   * Add a runtime-spawned entity. Validated unless `trusted` (only for entities
   * cloned from an already validated document, e.g. logic template spawns).
   */
  addTransient(entity: Entity, opts: { trusted?: boolean } = {}): void {
    let valid: Entity = entity;
    if (opts.trusted !== true) {
      const parsed = Entity.safeParse(entity);
      if (!parsed.success) {
        log.warn(`addTransient rejected: ${parsed.error.issues[0]?.message ?? 'invalid entity'}`);
        return;
      }
      valid = parsed.data;
    }
    this.needsDraw = true;
    const p = this.sync.addTransient(valid);
    if (p === false) log.warn(`addTransient: id "${valid.id}" already exists`);
    else {
      if (valid.vfx) void p.then(() => this.fx.vfx.setEmitter(valid.id, valid.vfx ?? null, this.sync.object(valid.id) ?? null), () => undefined);
      p.catch((e: unknown) => log.warn(`transient ${valid.id}: ${errorMessage(e)}`));
    }
  }

  /** Remove a runtime-spawned entity. */
  removeTransient(id: EntityId): void {
    this.fx.vfx.setEmitter(id, null, null);
    if (this.sync.removeTransient(id)) this.needsDraw = true;
  }

  /** Switch camera behavior. `target` follows an entity; without it follow/firstPerson track the player avatar. */
  setCameraMode(mode: CameraMode, target?: EntityId): void {
    let source: FollowSource | null = null;
    if (mode !== 'orbit') {
      if (target) {
        const sync = this.sync;
        source = (out) => {
          const o = sync.object(target);
          if (!o) return Number.NaN;
          o.getWorldPosition(out);
          const e = o.matrixWorld.elements;
          return Math.atan2(e[8] as number, e[10] as number);
        };
      } else {
        const avatar = this.avatar;
        source = (out) => {
          if (!avatar.isPlaced) return Number.NaN;
          out.copy(avatar.group.position);
          return avatar.yaw;
        };
      }
    }
    this.followId = mode !== 'orbit' && target ? target : null;
    // Walking eye-level in a room: a wider lens than the orbit camera's, so a room reads at its true size instead of a corridor.
    // Behind the player in a baked room too: the lens left by a viewpoint (36 to 58 degrees) made the person fill the room.
    if (mode === 'firstPerson' || (mode === 'follow' && this.bakedRoom)) {
      if (this.savedLensFov === null) this.savedLensFov = this.perspective.fov;
      this.perspective.fov = WALK_FOV;
      this.perspective.updateProjectionMatrix();
    } else if (this.savedLensFov !== null) {
      this.perspective.fov = this.savedLensFov;
      this.savedLensFov = null;
      this.perspective.updateProjectionMatrix();
    }
    this.avatar.setHidden(mode === 'firstPerson' && !target);
    this.rig.setMode(mode, source);
    this.needsDraw = true;
  }

  /** Baked rooms and the player in them. A world without sun and ambient light is lit by its bakes alone. */
  private lightRooms(env: { sky: string; weather: string; timeOfDay?: number | null | undefined; sunIntensity: number; ambientIntensity: number }): void {
    lightBakedRooms(env);
    this.bakedRoom = env.sunIntensity === 0 && env.ambientIntensity === 0;
    if (this.bakedRoom) lightBakedRoomPeople(this.env.hemi);
    this.avatar.height = this.bakedRoom ? ROOM_PERSON_HEIGHT : null;
  }

  private bakedRoom = false;

  private savedLensFov: number | null = null;
  private voxelZenithHex = '';
  private readonly voxelZenith = new Color();

  /** Tell the terrain the colour of the sky overhead (reflections, water); changes only when the sky does. */
  private syncVoxelSky(vox: VoxelLayer): void {
    const hex = this.env.skyState.zenith;
    if (hex === this.voxelZenithHex) return;
    this.voxelZenithHex = hex;
    this.voxelZenith.set(hex);
    vox.setSkyZenith(this.voxelZenith);
  }

  /**
   * Load the player's person now (a world that opens into play, before play starts): its programs then link and are first
   * drawn in the first-use pass behind the load screen ({@link prepareFirstUse}), not in the first frames of play.
   */
  preloadPlayer(): void {
    if (!this.disposed) this.avatar.preload();
  }

  /** Show or hide the player avatar (e.g. the voxel game's first/third-person switch). */
  setAvatarVisible(on: boolean): void {
    this.avatar.setHidden(!on);
    this.needsDraw = true;
  }

  /**
   * Place the player avatar (feet position, yaw in degrees; yaw 0 faces −Z).
   * `state` is what the controller knows (grounded, vertical speed, crouch, sprint) so the body can jump and land.
   */
  setPlayerAvatar(position: Vec3, yawDeg: number, state?: AvatarState): void {
    this.avatar.set(position[0], position[1], position[2], yawDeg, state);
    // The player is one animated caster: a soft sun-map refresh, not a redraw of the whole world's casters each frame.
    this.frameInvalidation.change();
    this.sunMapSoft = true;
  }

  /** Take the player avatar out of the world (play ended), its shadow included. */
  clearPlayerAvatar(): void {
    this.avatar.clear();
    this.sunMapSoft = true;
    this.needsDraw = true;
  }

  /** Choose the player's look (`world.player.character`). */
  setPlayerLook(spec: Parameters<Avatar['setLook']>[0]): void {
    this.avatar.setLook(spec);
  }

  /** The animated person of an entity (NPC feed, tests), or null while it loads or when the entity has no character. */
  characterRig(id: EntityId): CharacterRig | null {
    return this.sync.characterRig(id);
  }

  /** The player's animated body, or null (not placed yet, still loading, or no character files). */
  playerRig(): CharacterRig | null {
    return this.avatar.character;
  }

  /**
   * What the ground under a world point is made of, as a footstep class: the
   * material of the entity just below, else the environment's ground. Used by
   * the studio to pick a footstep sound.
   */
  surfaceAt(x: number, y: number, z: number): SurfaceClass {
    const world = this.sync.world;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      this.footRay.set(_footOrigin.set(x, y + 0.45, z), _down);
      this.footRay.near = 0;
      this.footRay.far = 1.4;
      _hits.length = 0;
      this.footRay.intersectObject(this.sync.root, true, _hits);
      for (const hit of _hits) {
        const id = this.sync.idOf(hit.object);
        if (id && this.sync.hasCharacter(id)) continue;
        const preset = id ? world?.entities[id]?.material?.preset : undefined;
        _hits.length = 0;
        if (preset) return surfaceOfPreset(preset);
        const finish = id ? world?.entities[id]?.material?.finish : undefined;
        if (finish) return surfaceOfFinish(finish);
        break;
      }
      _hits.length = 0;
    }
    return surfaceOfPreset(world?.environment.ground?.material.preset ?? 'grass');
  }

  /** Receive footstep events (body id, foot, speed m/s, world position); the studio plays the surface sound. */
  onFootstep(handler: ((id: string, foot: Foot, speed: number, position: Vec3) => void) | null): void {
    this.footstepHandler = handler;
  }

  /** Number of animated people in the scene (NPCs and the player). */
  get characterCount(): number {
    return this.characters.size;
  }

  /** A person's entity was moved from code since the last frame: people animate even in an idle editor. */
  private peopleDriven = false;
  /** Until when (ms, `now()`) people keep animating after the last move (they settle into idle instead of freezing mid-step). */
  private peopleDrivenUntil = 0;

  /** The last {@link stepAnimations} moved something that casts into the sun map (an animated asset, a shown person in range). */
  private animatedCasters = false;

  /** Advance people and animated assets; true when a redraw is needed (see {@link animatedCasters} for the sun map). */
  private stepAnimations(dt: number): boolean {
    this.characters.setCamera(this.perspective);
    this.characters.setViewHeight(this.cssHeight);
    // Toon bodies band their cel shading by the sun (direction toward it, and its hue).
    const ld = this.env.skyState.lightDirection;
    const sun = this.env.sun;
    this.characters.setToonLight(sun.visible && sun.intensity > 0 ? _toonSun.set(ld[0], ld[1], ld[2]) : null, sun.color);
    let animated = this.sync.updateAnimations(dt, this.perspective.position);
    this.animatedCasters = animated;
    if (this.characters.update(dt)) animated = true;
    if (this.characters.castersMoved) this.animatedCasters = true;
    if (this.avatar.isPlaced && this.avatar.character) {
      this.avatar.headPosition(_avatarHead);
      this.avatar.setCameraDistance(this.perspective.position.distanceTo(_avatarHead));
    }
    return animated;
  }

  /**
   * The block-terrain layer, created (and its module loaded) on first use
   * and added to the scene. Voxel worlds only: other worlds never load it.
   */
  voxel(): Promise<VoxelLayer> {
    if (this.voxelLayer) return Promise.resolve(this.voxelLayer);
    this.voxelLoading ??= import('./voxel/voxel-layer').then(({ VoxelLayer: Layer }) => {
      if (this.disposed) throw new Error('renderer disposed');
      const layer = new Layer();
      layer.setQuality(this.qualityPlan.programTier);
      layer.setCharacters(this.characters);
      // Terrain shaders compile asynchronously (no multi-hundred-ms first frame).
      layer.setCompiler((object) => (this.disposed ? Promise.resolve() : this.renderer.compileAsync(object, this.perspective, this.scene)));
      this.scene.add(layer.group);
      this.voxelLayer = layer;
      this.needsDraw = true;
      return layer;
    });
    const loading = this.voxelLoading;
    loading.catch(() => {
      if (this.voxelLoading === loading) this.voxelLoading = null;
    });
    return loading;
  }

  /** Largest block-terrain view distance this device's budget allows (chunks; lower in low-memory mode). */
  get voxelViewDistanceCap(): number {
    return this.budget.voxelViewDistance;
  }

  /** The voxel layer if it exists (no loading). */
  get voxelIfLoaded(): VoxelLayer | null {
    return this.voxelLayer;
  }

  /** Remove the voxel layer and free its GPU resources (world without terrain). */
  releaseVoxel(): void {
    this.voxelLoading = null;
    this.voxelLayer?.dispose();
    this.voxelLayer = null;
    this.env.setFogDistance(null);
    this.needsDraw = true;
  }

  /** Fog that fades everything out at `metres` (voxel view distance); null restores the environment's fog. */
  setFogDistance(metres: number | null): void {
    this.env.setFogDistance(metres);
    this.needsDraw = true;
  }

  /**
   * Apply an environment that is not the document's (e.g. the voxel game's
   * day/night clock). The document environment comes back on the next
   * {@link setWorld} that changes it, or with {@link restoreEnvironment}.
   */
  setEnvironmentOverride(env: Environment, opts: { live?: boolean } = {}): void {
    if (this.disposed) return;
    const live = opts.live === true;
    if (live) {
      if (this.liveEnvTimer !== null) clearTimeout(this.liveEnvTimer);
      this.liveEnv = env;
      // Bakes and background workers wait for the drag to settle (@aether/core worker-scheduler).
      workerScheduler().holdPause('time-of-day-drag', LIVE_ENVIRONMENT_SETTLE_MS, MOTION_PAUSED);
      this.liveEnvTimer = setTimeout(() => {
        this.liveEnvTimer = null;
        const last = this.liveEnv;
        this.liveEnv = null;
        if (last && !this.disposed) this.setEnvironmentOverride(last);
      }, LIVE_ENVIRONMENT_SETTLE_MS);
      this.env.apply(env, this.scene, true);
      this.applyLampScale();
      this.lightRooms(env);
      // The baked light follows the drag by re-weighting its parts: no bake, no program change.
      this.relightBaked(true);
      this.applyLook();
      this.needsDraw = true;
      return;
    }
    this.endLiveEnvironment();
    this.env.apply(env, this.scene);
    this.syncInteriorLight();
    this.applyLampScale();
    this.lightRooms(env);
    this.relightBaked();
    this.applyLook();
    this.needsDraw = true;
  }

  /** The last live environment, applied in full once {@link liveEnvTimer} fires. */
  private liveEnv: Environment | null = null;
  private liveEnvTimer: ReturnType<typeof setTimeout> | null = null;

  /** Forget a live environment still waiting to settle (a full environment replaces it). */
  private endLiveEnvironment(): void {
    if (this.liveEnvTimer !== null) clearTimeout(this.liveEnvTimer);
    this.liveEnvTimer = null;
    this.liveEnv = null;
  }

  /** True while a time-of-day drag's live environment waits to settle. */
  get liveEnvironment(): boolean {
    return this.liveEnvTimer !== null;
  }

  /**
   * Scale the architectural lamps for the sun's elevation (bright at night, dim in daylight, off under
   * {@link LAMP_CUTOFF}). The intensity is a uniform and follows at once, during a drag too: a lamp switched off keeps
   * its place in the scene's set of lights at zero (see `SceneSync.applyLampScale` and the lamp slots), so dusk and dawn
   * change no program.
   */
  private applyLampScale(): void {
    this.sync.setArchLampScale(daylightLampFactor(this.env.skyState.elevation));
  }

  /** Re-apply the current document's environment (after {@link setEnvironmentOverride}). */
  restoreEnvironment(): void {
    const w = this.sync.world;
    if (w) this.applyEnvironment(w);
  }

  /** First-person eye height above the feet in metres (1.6 standing, about 0.7 sitting); clamped 0.3..2.2. */
  setEyeHeight(h: number): void {
    if (Number.isFinite(h)) this.rig.eyeHeight = Math.min(2.2, Math.max(0.3, h));
  }

  /** How far the player's camera sinks below its standing height (m, 0 standing): the crouch. Every chase mode and first person. */
  setCrouchDrop(m: number): void {
    this.rig.crouchDrop = Number.isFinite(m) ? Math.min(1.2, Math.max(0, m)) : 0;
  }

  /** First-person look pitch in radians (negative looks down); the rig clamps it. Ignored in other camera modes. */
  setLookPitch(pitch: number): number {
    if (Number.isFinite(pitch)) this.rig.pitch = this.rig.clampPitch(pitch);
    return this.rig.pitch;
  }

  /**
   * Pose the camera directly (`manual` camera mode, switched on by this
   * call): eye position, yaw (radians, 0 looks along −Z) and pitch.
   */
  setCameraPose(x: number, y: number, z: number, yaw: number, pitch: number): void {
    if (this.rig.mode !== 'manual') this.setCameraMode('manual');
    this.rig.setPose(x, y, z, yaw, pitch);
  }

  /**
   * Frame a sphere. With `direction` (camera offset from the center; only
   * its direction matters) the view angle is fixed, otherwise the current
   * viewing direction is kept. `duration` 0 jumps; > 0 flies.
   */
  frameSphere(center: Vec3, radius: number, direction?: Vec3, duration = 0): void {
    if (this.disposed || !center.every(Number.isFinite)) return;
    _center.set(center[0], center[1], center[2]);
    if (direction && direction.every(Number.isFinite) && (direction[0] !== 0 || direction[1] !== 0 || direction[2] !== 0)) {
      this.perspective.position.set(center[0] + direction[0], center[1] + direction[1], center[2] + direction[2]);
    }
    this.rig.focusOn(_center, Math.min(200, Math.max(0.5, radius)), duration);
    this.needsDraw = true;
  }

  /**
   * Look at the framed content (or the current orbit target) from a fixed
   * direction — camera presets such as top, front or a three-quarter view.
   * `direction` points from the target to the camera; only its direction
   * matters. Unlike {@link frameSphere} the elevation is not clamped, so a
   * straight-down top view is possible.
   */
  viewFrom(direction: Vec3, duration = FRAME_DURATION): void {
    if (this.disposed || !direction.every(Number.isFinite)) return;
    const len = Math.hypot(direction[0], direction[1], direction[2]);
    if (len < 1e-6) return;
    const f = this.framing;
    if (f) _target.set(f.center[0], f.center[1], f.center[2]);
    else this.rig.getTarget(_target);
    const radius = f ? f.radius : 10;
    const cam = this.perspective;
    const vHalf = (cam.fov * Math.PI) / 360;
    const half = Math.min(vHalf, Math.atan(Math.tan(vHalf) * (cam.aspect > 0 ? cam.aspect : 1)));
    const dist = Math.min(2000, (radius / Math.sin(half)) * 1.05);
    _pos.set(direction[0] / len, direction[1] / len, direction[2] / len).multiplyScalar(dist).add(_target);
    this.rig.flyTo(_pos, _target, duration);
    this.needsDraw = true;
  }

  /** The point the editor camera orbits around (written into `out`). */
  orbitTarget(out: Vec3 = [0, 0, 0]): Vec3 {
    this.rig.getTarget(_target);
    out[0] = _target.x;
    out[1] = _target.y;
    out[2] = _target.z;
    return out;
  }

  /** Prepare sight-test acceleration before asynchronous hosts frame newly arrived content. */
  async prepareFraming(): Promise<void> {
    // The first world was framed (and its trees warmed) while it synced: a second wait would only repeat that one.
    if (!this.disposed) await warmRaycastTrees(this.sync.root, this.framed ? 0 : FIRST_FRAME_BVH_MS);
  }

  /**
   * Frame the meaningful content of the world (see `collectFramingItems`)
   * from an elevated three-quarter view that fits the viewport, never below
   * the ground. Returns false when there is nothing to frame.
   */
  frameContent(opts: FrameContentOptions = {}): boolean {
    if (this.disposed) return false;
    const items = this.grow.withFullScale(() => collectFramingItems(this.sync, new Set(opts.focus ?? []), { buildingsOnly: opts.buildingsOnly === true }));
    for (const p of opts.focusPoints ?? []) {
      if (p.every(Number.isFinite)) items.push({ min: [p[0] - 1.5, p[1], p[2] - 1.5], max: [p[0] + 1.5, p[1] + 2, p[2] + 1.5], focus: true });
    }
    const framing = contentFraming(items);
    if (!framing) return false;
    const groundY = this.env.groundMesh ? 0 : null;
    const cam = this.perspective;
    // Buildings read best from higher up and closer (their bounding sphere is loose around a flat box).
    const arch = this.archView.active ? ARCH_FRAMING : null;
    const front = arch ? this.archFrontAzimuth() : null;
    const base: FramingPoseOptions = { fovDeg: cam.fov, aspect: cam.aspect, groundY, ...(arch ?? {}) };
    // Of a few nearby directions and heights, the one with the clearest line of sight to the content: a tree
    // trunk or crown in the foreground (generated woods) makes a poor first picture. A building is seen from its
    // garden side, swung aside for a three-quarter view.
    const elevation = arch ? { elevationDeg: arch.elevationDeg } : {};
    const candidates = front !== null ? viewCandidates(front - 28, { swings: [0, 28, -28, 55, -55, 80, -80], ...elevation }) : viewCandidates(DEFAULT_FRAMING_AZIMUTH, elevation);
    const view = this.grow.withFullScale(() => {
      this.sync.root.updateMatrixWorld(true);
      return pickClearView(framing, base, candidates, sceneSightTest(this.sync, this.framingSubjects(opts.focus ?? [])));
    });
    const pose = view?.pose ?? framingPose(framing, base);
    const azimuthDeg = view?.candidate.azimuthDeg ?? DEFAULT_FRAMING_AZIMUTH;
    // An aerial overview of a terrain must not show the rim of the sheet (a title card's backdrop): tilted down, walked in.
    const shy = arch ? null : this.keepOffRim(pose.position, pose.target);
    _pos.set(...(shy?.pos ?? pose.position));
    _target.set(...(shy?.target ?? pose.target));
    const duration = opts.duration ?? FRAME_DURATION;
    if (opts.flyIn) {
      const wide = framingPose(framing, { fovDeg: cam.fov, aspect: cam.aspect, groundY, margin: 1.7, elevationDeg: 46, azimuthDeg });
      _center.set(wide.position[0], wide.position[1], wide.position[2]);
      this.rig.flyTo(_center, _target, 0);
      this.rig.flyTo(_pos, _target, Math.max(duration, FLY_IN_DURATION));
    } else {
      this.rig.flyTo(_pos, _target, duration);
    }
    this.needsDraw = true;
    return true;
  }

  /**
   * Show the view the world opens on (see {@link openingPose}); without one (nothing to stand on) the content is
   * framed from above as by {@link frameContent}. Returns false when there is nothing to frame.
   */
  frameOpening(opts: { duration?: number } = {}): boolean {
    if (this.disposed) return false;
    const pose = this.openingPose();
    if (!pose) return this.frameContent(opts.duration !== undefined ? { duration: opts.duration } : {});
    this.flyToPose(pose.position, pose.target, opts.duration ?? FRAME_DURATION, pose.fov);
    return true;
  }

  /**
   * The programs this page used, per tier, for a cook made in the browser (the editor's publish): each tier's pairs of
   * vertex and fragment source in first-use order, and how many of them the load used before its first picture. Empty
   * without the program cache (WebGPU, or the cache off).
   */
  sessionPrograms(): Array<{ tier: RenderTier; boot: number; pairs: Array<[string, string]> }> {
    const pc = this.programCache;
    return pc ? pc.sessionTiers().map((tier) => ({ tier, boot: pc.sessionBoot(tier), pairs: pc.sessionPairs(tier) })) : [];
  }

  /**
   * Generate into the geometry cache every output of the world on screen whose cache key is in `missing` (the editor's
   * publish: outputs the lanes did not keep, the cheap ones, and those never drawn, such as spawn templates), so the cooked
   * package covers the whole world. The lanes keep every output while this runs; built-ins run in the lanes, custom
   * generators in the sandbox. The cache writes land shortly after each job: the caller waits for them.
   */
  async storeOutputsForCook(missing: ReadonlySet<string>, opts: { signal?: AbortSignal; onProgress?(done: number, total: number): void } = {}): Promise<{ generated: number; failed: number }> {
    const world = this.sync.world;
    const pool = this.genPool;
    if (!world || !pool || missing.size === 0) return { generated: 0, failed: 0 };
    await loadCatalog().catch(() => undefined);
    const todo = new Map<string, ProceduralShape>();
    for (const { shape } of worldOutputShapes(world, assetGeneratorShape)) {
      const hex = await sha256Hex(`gen\u0000${DDC_CODE_VERSION}\u0000${proceduralOutputKey(shape, world)}`);
      if (missing.has(hex) && !todo.has(hex)) todo.set(hex, shape);
    }
    const sandbox = this.cookSandbox;
    // Behind the editor's own work (lower runs first).
    const gen: GenerateOptions = {
      priority: 1e9,
      builtin: (g, p, seed, job) => pool.builtin(g, p, seed, job),
      ...(sandbox ? { sandbox, custom: (def, p, seed, job) => pool.custom(sandbox, def, p, seed, job) } : {}),
    };
    const release = pool.holdKeepAll();
    const shapes = [...todo.values()];
    let next = 0, generated = 0, failed = 0;
    try {
      // A few at a time: each output comes back to this page before it is dropped.
      const worker = async (): Promise<void> => {
        while (next < shapes.length) {
          if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException('aborted', 'AbortError');
          const shape = shapes[next++]!;
          try {
            await generate(shape, world, gen);
            generated++;
          } catch {
            failed++;
          }
          opts.onProgress?.(generated + failed, shapes.length);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, shapes.length) }, worker));
    } finally {
      release();
    }
    return { generated, failed };
  }

  /**
   * The view the editor opens the world on: the world's own `opening` when it has one, else a computed one, a camera
   * at eye height or a little above on open ground near the content's middle, facing the landmark (see
   * `view/opening-view.ts`). Null when there is nothing to frame or nowhere to stand.
   */
  openingPose(): { position: Vec3; target: Vec3; fov?: number; authored: boolean } | null {
    if (this.disposed) return null;
    const own = this.sync.world?.opening;
    if (own && own.position.every(Number.isFinite) && own.target.every(Number.isFinite)) {
      return { position: [...own.position], target: [...own.target], ...(own.fov !== undefined ? { fov: own.fov } : {}), authored: true };
    }
    // Deterministic per world: computed once per document (the scene tests take a second or two on a big world). A view
    // chosen while content was still being built (the load opens close in before the walls are generated) is chosen
    // again once the scene is complete: made without its walls, it stood inside Casa del Patio.
    // Nor is a view kept that was chosen before builds that settled since: the sync can be idle between two rounds of
    // generation (a building's walls standing, its windows and the garden's grass not yet built), and a view chosen then
    // showed Casa del Patio's back wall.
    const doc = this.sync.world;
    const builds = this.sync.buildsSettled;
    const stale = this.openingCache !== null && this.sync.idle && (this.openingCache.partial || this.openingCache.builds !== builds);
    if (!this.openingCache || this.openingCache.world !== doc || stale) {
      const partial = !this.sync.idle;
      const view = this.rankOpening(1)[0];
      this.openingCache = { world: doc, partial, builds, pose: view ? { position: view.position, target: view.target } : null };
    }
    const pose = this.openingCache.pose;
    return pose ? { position: [...pose.position], target: [...pose.target], authored: false } : null;
  }

  /** The computed opening view of the last world asked about. */
  private openingCache: { world: WorldDoc | null; partial: boolean; builds: number; pose: { position: Vec3; target: Vec3 } | null } | null = null;

  /**
   * The best `limit` computed opening views of the content, best first (see `view/opening-view.ts`); `stats` counts
   * why spots were turned down. Ignores the world's own `opening`.
   */
  rankOpening(limit = 1, stats?: OpeningStats): OpeningPose[] {
    if (this.disposed) return [];
    const items = this.grow.withFullScale(() => collectFramingItems(this.sync));
    const framing = contentFraming(items);
    if (!framing) return [];
    const cam = this.perspective;
    const arch = this.archView.active;
    const front = arch ? this.archFrontAzimuth() : null;
    return this.grow.withFullScale(() => {
      this.sync.root.updateMatrixWorld(true);
      const reach = framing.radius * 2 + 100;
      const probe = sceneOpeningProbe(this.sync, this.env.groundMesh, framing.center[1] + reach, framing.center[1] - reach);
      const building = arch ? this.archBuilding() : null;
      const sun = this.openingSun();
      return rankOpeningViews({ framing, items, fovDeg: this.openingFov(arch), aspect: cam.aspect, arch, azimuthDeg: front ?? DEFAULT_FRAMING_AZIMUTH, ...(building ? { building } : {}), ...(sun ? { sun } : {}) }, probe, limit, stats);
    });
  }

  /**
   * The lens an opening view is composed for: a building's hero view is seen with the walk lens (the player tours a
   * building at {@link WALK_FOV}), so its frame edges are judged at that width whatever lens the camera has while the search
   * runs (the orbit lens during the load: the view chosen then showed cypresses at the edges of the wider walk frame).
   */
  private openingFov(arch: boolean): number {
    return arch ? WALK_FOV : this.perspective.fov;
  }

  /** The sun at the world's time of day for the opening search: none at night, under the moon or below the horizon. */
  private openingSun(): OpeningSun | null {
    const sky = this.env.skyState;
    if (sky.moon) return null;
    const strength = Math.max(0, Math.min(1, (sky.elevation + 2) / 6));
    return strength > 0 ? { direction: [...sky.lightDirection], strength } : null;
  }

  /**
   * Tour stops of the content when the world has none of its own (see `view/view-stops.ts`): the opening view first, then
   * one stop per room at eye height for a building, else the best viewpoint of each section of a large scene and the next
   * best views. At most `limit` (default 8), ordered as a walk. Empty before there is content. Runs the whole search at
   * once (the cook); a viewer uses {@link viewStopsAsync}.
   */
  viewStops(limit = MAX_STOPS): ViewStopPose[] {
    if (this.disposed) return [];
    const steps = this.viewStopsSteps(limit);
    return this.grow.withFullScale(() => {
      this.sync.root.updateMatrixWorld(true);
      return drainSteps(steps);
    });
  }

  /**
   * Tour stops for a viewer, spread over tasks of about `sliceMs` each so the page keeps drawing: a building's rooms as
   * {@link viewStops}; a scene's viewpoints from a few rays per section instead of the opening-view search (which takes up
   * to a minute on a large live world; the cook runs it and stores the result). `street`: viewpoints at eye height in the
   * street where they can be had (a city). Resolves to [] when the renderer is disposed meanwhile.
   */
  async viewStopsAsync(limit = MAX_STOPS, opts: { street?: boolean; sliceMs?: number } = {}): Promise<ViewStopPose[]> {
    const sliceMs = opts.sliceMs ?? 12;
    const steps = this.viewStopsSteps(limit, { quick: true, street: opts.street === true });
    for (;;) {
      if (this.disposed) return [];
      const t0 = performance.now();
      const r = this.grow.withFullScale(() => {
        this.sync.root.updateMatrixWorld(true);
        let x = steps.next();
        while (!x.done && performance.now() - t0 < sliceMs) x = steps.next();
        return x;
      });
      if (r.done) return r.value;
      await new Promise<void>((done) => setTimeout(done, 0));
    }
  }

  /** The search of {@link viewStops} in steps; each step runs with the content at full scale and current matrices. */
  private *viewStopsSteps(limit: number, mode: { quick?: boolean; street?: boolean } = {}): Generator<void, ViewStopPose[], void> {
    const items = collectFramingItems(this.sync);
    const framing = contentFraming(items);
    if (!framing) return [];
    const open = this.openingPose();
    const first: ViewStopPose | null = open ? { position: open.position, target: open.target, ...(open.fov !== undefined ? { fov: open.fov } : {}) } : null;
    const cam = this.perspective;
    const reach = framing.radius * 2 + 100;
    const probe = sceneOpeningProbe(this.sync, this.env.groundMesh, framing.center[1] + reach, framing.center[1] - reach);
    const rooms: RoomArea[] = [];
    const box = new Box3();
    this.sync.forEachNode((node) => {
      const e = node.entity;
      if (e.template || e.arch?.role !== 'room' || rooms.length >= 64) return;
      this.sync.entityBounds(node.id, box);
      if (box.isEmpty()) return;
      rooms.push({ id: node.id, name: cleanStopName(e.arch.name ?? e.name) ?? 'Room', min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z], floorY: box.max.y });
    });
    const front = this.archView.active ? this.archFrontAzimuth() : null;
    const building = this.archView.active ? this.archBuilding() : null;
    const sun = this.openingSun();
    const input = { framing, items, fovDeg: this.openingFov(this.archView.active), aspect: cam.aspect, arch: this.archView.active, azimuthDeg: front ?? DEFAULT_FRAMING_AZIMUTH, ...(building ? { building } : {}), ...(sun ? { sun } : {}) };
    if (rooms.length > 0) {
      const inRoom = (r: RoomArea, x: number, z: number): boolean => {
        const hit = this.raycastWorld([x, r.floorY + 1, z], [0, -1, 0], 1.6, undefined, r.id);
        return !!hit && Math.abs(hit.point[1] - r.floorY) < 0.3;
      };
      const extra = rooms.length < 3 ? (yield* rankOpeningViewsSteps(input, probe, 4)).map((v) => ({ position: v.position, target: v.target })) : [];
      // Indoors the coarse scatter boxes (a garden's shrubs) say nothing: the solid meshes only, which is also faster.
      const sight = probe.near ?? probe.sight;
      return yield* archStopsSteps(rooms, { sight, near: sight, inRoom }, WALK_FOV, cam.aspect, { first, extra, limit });
    }
    // A landmark names one stop only (two views of the same temple: the second is a plain viewpoint).
    const used = new Set<string>();
    const nameAt = (at: Vec3, eye?: Vec3): string | null => {
      const n = this.viewpointLabel(at, eye);
      if (!n || used.has(n)) return null;
      used.add(n);
      return n;
    };
    const name = (p: { landmark: Vec3; position: Vec3 }): string | null => nameAt(p.landmark, p.position);
    if (mode.quick) {
      const sections = tourSections(items, framing.radius, 7);
      const parts = sections.length > 0 ? sections : [{ center: framing.center, size: Math.max(6, framing.radius * 0.5) }];
      return yield* quickSceneStopsSteps(parts, framing.center, this.quickStopProbe(framing), { first, limit, name: nameAt, ...(mode.street ? { street: true } : {}) });
    }
    const all = yield* sceneStopsSteps(input, probe, { first, limit: MAX_STOPS, name });
    // The opening search takes a wide set-piece (a temple 40 m long) for landscape: a viewpoint must not stand on its roof.
    return all.filter((s, i) => i === 0 || !this.standsOnStructure(s.position)).slice(0, limit);
  }

  /** The few rays of the viewer's quick viewpoints (see `quickSceneStopsSteps`). */
  private quickStopProbe(f: { center: Vec3; radius: number }): QuickStopProbe {
    const water = this.sync.world ? findWaterBodies(this.sync.world) : [];
    const top = f.center[1] + f.radius * 3 + 500;
    // Trees and shrubs count here: a street spot behind a cypress trunk is no viewpoint.
    const near = sceneSightTest(this.sync);
    const cam = this.perspective;
    return {
      ground: (x, z) => {
        const hit = this.raycastWorld([x, top, z], [0, -1, 0], top - f.center[1] + f.radius * 3 + 500);
        if (!hit) return Number.isFinite(this.rig.floorY) ? { y: 0, water: waterAt(water, x, z, 0) !== null } : null;
        const e = this.sync.node(hit.id)?.entity;
        const w = waterAt(water, x, z, hit.point[1]);
        return { y: hit.point[1], water: (!!e && (isWaterEntity(e) || e.arch?.role === 'pool')) || (!!w && w.y > hit.point[1] + 0.05) };
      },
      clear: (a, b) => {
        const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        const hit = this.raycastWorld(a, [b[0] - a[0], b[1] - a[1], b[2] - a[2]], d);
        return !hit || Math.hypot(hit.point[0] - b[0], hit.point[1] - b[1], hit.point[2] - b[2]) < d * 0.25;
      },
      near: (eye, target) => nearestInView(near, eye, target, cam.fov, cam.aspect),
    };
  }

  /** The eye at `eye` stands on top of a tall built piece (a roof, a temple), not on the ground or a terrace. */
  private standsOnStructure(eye: Vec3): boolean {
    const hit = this.raycastWorld(eye, [0, -1, 0], 30);
    if (!hit) return false;
    const box = new Box3();
    this.sync.entityBounds(hit.id, box);
    if (box.isEmpty()) return false;
    const height = box.max.y - box.min.y;
    const wide = Math.max(box.max.x - box.min.x, box.max.z - box.min.z);
    const node = this.sync.node(hit.id);
    const groundish = !!node && node.entity.tags.some((t) => t === 'terrain' || t === 'ground' || t === 'land' || t === 'hill');
    return !groundish && wide < 150 && height > 6 && hit.point[1] > box.min.y + 4;
  }

  /**
   * A viewpoint's label (see `viewpointName`): what it looks at (the landmark at `at`, never a tree) and where it stands
   * (`eye`: on steps, a terrace, a quay; high over the subject: a lookout).
   */
  private viewpointLabel(at: Vec3, eye?: Vec3): string | null {
    const subject = this.landmarkName(at);
    if (!subject) return null;
    if (!eye) return viewpointName(subject);
    const hit = this.raycastWorld(eye, [0, -1, 0], 40);
    const e = hit ? this.sync.node(hit.id)?.entity : undefined;
    const standsOn = e ? [...e.tags, e.name ?? ''].join(' ') : null;
    const water = this.sync.world ? findWaterBodies(this.sync.world) : [];
    let nearWater = false;
    for (const [dx, dz] of [[6, 0], [-6, 0], [0, 6], [0, -6]] as const) if (waterAt(water, eye[0] + dx, eye[2] + dz, eye[1] - 3) !== null) nearWater = true;
    const ground = hit ? hit.point[1] : eye[1] - 1.7;
    return viewpointName(subject, { standsOn, raised: ground > at[1] + 4 || eye[1] - ground > 6, nearWater });
  }

  /** Name of the smallest named entity whose box holds `p` (a viewpoint's landmark), cleaned for a label; null when none reads well. */
  private landmarkName(p: Vec3): string | null {
    const box = new Box3();
    const size = new Vector3();
    const at = new Vector3(p[0], p[1], p[2]);
    let best: { name: string; volume: number } | null = null;
    this.sync.forEachNode((node) => {
      const e = node.entity;
      if (e.template || node.transient) return;
      const name = cleanStopName(e.name);
      // Planting is never a viewpoint's subject (it named Lisbon's "East slope cypress south").
      if (!name || VEGETATION_NAME.test(name) || e.tags.some((t) => VEGETATION_TAGS.has(t)) || (e.shape.kind === 'procedural' && /tree|plant|foliage|bush|hedge|grass|flower/i.test(e.shape.generator))) return;
      this.sync.entityBounds(node.id, box);
      if (box.isEmpty() || !box.expandByScalar(0.5).containsPoint(at)) return;
      box.getSize(size);
      // Landscape (a hillside, the terrain) holds every point: not a landmark.
      if (Math.max(size.x, size.z) > 120) return;
      const volume = size.x * size.y * size.z;
      if (!best || volume < best.volume) best = { name, volume };
    });
    return (best as { name: string } | null)?.name ?? null;
  }

  /**
   * How a candidate opening view sits in the scene: the nearest content in its frame's centre and bottom band (m, up
   * to 3; see `nearestInView`) and whether the eye is below a water surface. Null before there is content.
   */
  /** The sun now: the direction toward it and its elevation (degrees); null under the moon. */
  sunState(): { direction: Vec3; elevation: number } | null {
    if (this.disposed) return null;
    const sky = this.env.skyState;
    return sky.moon ? null : { direction: [...sky.lightDirection], elevation: sky.elevation };
  }

  checkOpeningView(pose: { position: Vec3; target: Vec3; fov?: number }): { near: number; underWater: boolean } | null {
    if (this.disposed || !pose.position.every(Number.isFinite) || !pose.target.every(Number.isFinite)) return null;
    const items = this.grow.withFullScale(() => collectFramingItems(this.sync));
    const framing = contentFraming(items);
    if (!framing) return null;
    const cam = this.perspective;
    return this.grow.withFullScale(() => {
      this.sync.root.updateMatrixWorld(true);
      const reach = framing.radius * 2 + 100;
      const probe = sceneOpeningProbe(this.sync, this.env.groundMesh, framing.center[1] + reach, framing.center[1] - reach);
      const near = nearZone(probe.sight, pose.position, pose.target, pose.fov ?? cam.fov, cam.aspect);
      return { near, underWater: probe.underWater?.(pose.position) ?? false };
    });
  }

  /** Fly the editor camera to `pos` looking at `target` (0 jumps), optionally with a field of view. */
  flyToPose(pos: Vec3, target: Vec3, duration = FRAME_DURATION, fov?: number): void {
    if (this.disposed || !pos.every(Number.isFinite) || !target.every(Number.isFinite)) return;
    _pos.set(pos[0], pos[1], pos[2]);
    _target.set(target[0], target[1], target[2]);
    this.rig.flyTo(_pos, _target, Math.max(0, duration));
    if (fov !== undefined && Number.isFinite(fov) && Math.abs(fov - this.perspective.fov) > 1e-6) {
      this.perspective.fov = Math.min(120, Math.max(5, fov));
      this.perspective.updateProjectionMatrix();
    }
    this.needsDraw = true;
  }

  /** Objects a framing shot is of (buildings and focused entities): they never hide themselves from its camera. */
  private framingSubjects(focus: readonly EntityId[]): Set<Object3D> {
    const out = new Set<Object3D>();
    this.sync.forEachNode((node) => {
      if (!node.entity.template && (node.entity.arch?.role === 'building' || node.entity.tags.includes(FOCUS_TAG))) out.add(node.object);
    });
    for (const id of focus.slice(0, 256)) {
      const o = this.sync.object(id);
      if (o) out.add(o);
    }
    return out;
  }

  /**
   * The largest building's facts for its hero view (see `view/arch-hero.ts`): the box and outline of its outside walls and
   * roof, its doors and windows in those walls with their outward normals, and the paths and roads near it. Null when the
   * world has no built walls yet. The caller keeps the content at full scale with current matrices.
   */
  private archBuilding(): ArchBuilding | null {
    const world = this.sync.world;
    if (!world) return null;
    const ownerOf = (id: EntityId): EntityId | null => {
      for (let e = world.entities[id], hops = 0; e && hops < 12; e = e.parent ? world.entities[e.parent] : undefined, hops++) if (e.arch?.role === 'building') return e.id;
      return null;
    };
    type Shell = { box: Box3; outline: Vec3[]; walls: Set<EntityId> };
    const shells = new Map<EntityId, Shell>();
    const piece = new Box3();
    const exterior = (e: { arch?: { role: string; kind?: string | undefined } | undefined; tags: readonly string[] }): boolean => e.arch?.role === 'wall' && (e.arch.kind === 'exterior' || e.tags.includes('exterior'));
    const anyExterior = Object.values(world.entities).some((e) => exterior(e));
    this.sync.forEachNode((node) => {
      const e = node.entity;
      const role = e.arch?.role;
      if (e.template || (role !== 'wall' && role !== 'roof')) return;
      if (role === 'wall' && anyExterior && !exterior(e)) return;
      const owner = ownerOf(node.id);
      if (!owner) return;
      piece.setFromObject(node.object);
      if (piece.isEmpty()) return;
      let sh = shells.get(owner);
      if (!sh) shells.set(owner, (sh = { box: new Box3(), outline: [], walls: new Set() }));
      sh.box.union(piece);
      if (role === 'wall') {
        sh.walls.add(node.id);
        for (const y of [piece.min.y, piece.max.y]) for (const [x, z] of [[piece.min.x, piece.min.z], [piece.max.x, piece.min.z], [piece.min.x, piece.max.z], [piece.max.x, piece.max.z]] as const) sh.outline.push([x, y, z]);
      } else for (const [x, z] of [[piece.min.x, piece.min.z], [piece.max.x, piece.max.z]] as const) sh.outline.push([x, piece.max.y, z]);
    });
    let shell: Shell | null = null;
    let size = 0;
    for (const sh of shells.values()) {
      const v = (sh.box.max.x - sh.box.min.x) * (sh.box.max.z - sh.box.min.z);
      if (sh.walls.size > 0 && v > size) {
        size = v;
        shell = sh;
      }
    }
    if (!shell) return null;
    const walls = shell.walls;
    const box = shell.box;
    const c = box.getCenter(new Vector3());
    // Rooms (their boxes): which side of an outside door is indoors.
    const rooms: Box3[] = [];
    this.sync.forEachNode((node) => {
      if (node.entity.template || node.entity.arch?.role !== 'room' || rooms.length >= 64) return;
      const b = new Box3();
      this.sync.entityBounds(node.id, b);
      if (!b.isEmpty()) rooms.push(b.expandByScalar(0.05));
    });
    const indoors = (x: number, y: number, z: number): number => rooms.reduce((n, r) => n + (x >= r.min.x && x <= r.max.x && z >= r.min.z && z <= r.max.z && y >= r.min.y - 0.5 && y <= r.max.y + 3 ? 1 : 0), 0);
    const openings: ArchOpening[] = [];
    const fwd = new Vector3();
    const at = new Vector3();
    const dims = new Vector3();
    this.sync.forEachNode((node) => {
      const e = node.entity;
      const role = e.arch?.role;
      if (e.template || (role !== 'window' && role !== 'opening') || !e.arch?.wall || !walls.has(e.arch.wall) || openings.length >= 160) return;
      piece.setFromObject(node.object);
      if (piece.isEmpty()) return;
      piece.getCenter(at);
      piece.getSize(dims);
      node.object.getWorldDirection(fwd);
      const len = Math.hypot(fwd.x, fwd.z);
      if (!(len > 1e-3)) return;
      let nx = fwd.x / len;
      let nz = fwd.z / len;
      const params = e.shape.kind === 'procedural' ? (e.shape.params as Record<string, unknown>) : {};
      let out: number;
      // A window says which side is indoors (`b` = its +Z); a door is outward on the side with fewer rooms.
      if (role === 'window' && (params['interior'] === 'a' || params['interior'] === 'b')) out = params['interior'] === 'b' ? -1 : 1;
      else {
        const y = piece.min.y + 1;
        const a = indoors(at.x + nx * 0.8, y, at.z + nz * 0.8);
        const b = indoors(at.x - nx * 0.8, y, at.z - nz * 0.8);
        out = a < b ? 1 : a > b ? -1 : (at.x - c.x) * nx + (at.z - c.z) * nz >= 0 ? 1 : -1;
      }
      nx *= out;
      nz *= out;
      openings.push({ center: [at.x, at.y, at.z], normal: [nx, nz], area: Math.max(dims.x, dims.z) * dims.y, kind: e.tags.includes('entrance') ? 'entrance' : role === 'opening' ? 'door' : 'window' });
    });
    // The approach: paths, roads and drives within reach of the house (their nearest point to it).
    const approach: Array<[number, number]> = [];
    const reach = Math.max(box.max.x - box.min.x, box.max.z - box.min.z) / 2 + 40;
    this.sync.forEachNode((node) => {
      const e = node.entity;
      if (e.template || e.arch || approach.length >= 32 || !e.tags.some((t) => t === 'path' || t === 'road' || t === 'street' || t === 'driveway' || t === 'drive')) return;
      this.sync.entityBounds(node.id, piece);
      if (piece.isEmpty()) return;
      const x = Math.min(piece.max.x, Math.max(piece.min.x, c.x));
      const z = Math.min(piece.max.z, Math.max(piece.min.z, c.z));
      if (Math.hypot(x - c.x, z - c.z) <= reach) approach.push([x, z]);
    });
    return { min: [box.min.x, box.min.y, box.min.z], max: [box.max.x, box.max.y, box.max.z], outline: shell.outline, openings, ...(approach.length > 0 ? { approach } : {}) };
  }

  /**
   * Azimuth that shows the garden side of the first building: toward its terrace (pool, deck), else toward its
   * entrance, three-quarter. Null when it has neither or the world is not built yet.
   */
  private archFrontAzimuth(): number | null {
    const house = new Box3();
    const terrace = new Box3();
    const door = new Box3();
    const piece = new Box3();
    this.grow.withFullScale(() => {
      this.sync.forEachNode((node) => {
        const arch = node.entity.arch;
        if (!arch || node.entity.template) return;
        const target = arch.role === 'wall' ? house : arch.role === 'site' && arch.kind === 'terrace' ? terrace : node.entity.tags.includes('entrance') && arch.role === 'opening' ? door : null;
        if (!target) return;
        piece.setFromObject(node.object);
        if (!piece.isEmpty()) target.union(piece);
      });
    });
    if (house.isEmpty()) return null;
    const c = house.getCenter(new Vector3());
    for (const side of [terrace, door]) {
      if (side.isEmpty()) continue;
      const s = side.getCenter(new Vector3());
      const az = frontAzimuthDeg(s.x - c.x, s.z - c.z);
      if (az !== null) return az;
    }
    return null;
  }

  /**
   * Make sure `ids` are visible: when any of them is outside the view (or too
   * small to read), re-frame the content with them as focus. Returns true when
   * the camera moves.
   */
  reveal(ids: readonly EntityId[], duration = FRAME_DURATION, minShare = MIN_VISIBLE_SHARE): boolean {
    if (this.disposed || ids.length === 0) return false;
    _bounds.makeEmpty();
    this.grow.withFullScale(() => {
      for (const id of ids.slice(0, 256)) {
        this.sync.entityBounds(id, _one);
        if (!_one.isEmpty()) _bounds.union(_one);
      }
    });
    if (_bounds.isEmpty()) return false;
    const cam = this.perspective;
    cam.updateMatrixWorld();
    _viewProj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_viewProj);
    let inside = true;
    for (let i = 0; i < 8 && inside; i++) {
      _corner.set(i & 1 ? _bounds.max.x : _bounds.min.x, i & 2 ? _bounds.max.y : _bounds.min.y, i & 4 ? _bounds.max.z : _bounds.min.z);
      inside = _frustum.containsPoint(_corner);
    }
    if (inside) {
      _bounds.getCenter(_center);
      const radius = _bounds.getSize(_corner).length() / 2;
      const distance = Math.max(0.01, cam.position.distanceTo(_center));
      const share = radius / (distance * Math.tan((cam.fov * Math.PI) / 360));
      if (share >= minShare) return false;
    }
    return this.frameContent({ focus: ids, duration });
  }

  /** Smoothly fly the camera to an entity. */
  focus(id: EntityId): void {
    this.needsDraw = true;
    this.grow.withFullScale(() => this.sync.entityBounds(id, _bounds));
    if (_bounds.isEmpty()) {
      const o = this.sync.object(id);
      if (!o) return;
      o.getWorldPosition(_center);
      this.rig.focusOn(_center, 1);
      return;
    }
    _bounds.getCenter(_center);
    const r = Math.max(_bounds.max.x - _bounds.min.x, _bounds.max.y - _bounds.min.y, _bounds.max.z - _bounds.min.z) / 2;
    this.rig.focusOn(_center, r);
  }

  /**
   * Show the move / rotate / scale gizmo on one or more entities (empty ids
   * or a null mode hide it). `onCommit` receives every moved entity's new
   * local transform after each drag (one undoable edit); `onLive` is told
   * which entities moved during a drag. The gizmo follows the rendered
   * objects; call again after entities are rebuilt.
   */
  async setGizmo(ids: readonly EntityId[] | null, mode: GizmoMode | null, onCommit?: (commit: GizmoCommit) => void, opts: GizmoOptions = {}, onLive?: (ids: readonly EntityId[]) => void): Promise<void> {
    if (this.disposed) return;
    this.componentHandle?.removeFromParent();
    this.componentHandle = null;
    const targets: GizmoTarget[] = [];
    for (const id of ids ?? []) {
      const object = this.sync.object(id);
      if (object && !this.sync.node(id)?.transient) targets.push({ id, object });
    }
    if (targets.length === 0 || !mode || !onCommit) {
      this.gizmo?.detach();
      return;
    }
    this.gizmo ??= new SelectionGizmo(
      () => createSelectionControls(this.perspective, this.domElement),
      (o) => this.scene.add(o),
      this.orbit,
      () => this.requestRender(),
      (exclude) => this.snapUnderPointer(exclude),
    );
    await this.gizmo.attach(targets, mode, opts, onCommit, onLive);
  }

  /** Change gizmo options live (e.g. a held modifier toggles snapping during a drag). */
  setGizmoOptions(opts: GizmoOptions): void {
    this.gizmo?.setOptions(opts);
  }

  /** True while a gizmo handle is hovered or dragged (clicks then must not change the selection). */
  get gizmoBusy(): boolean {
    return this.gizmo?.busy ?? false;
  }

  /** True while a gizmo handle is being dragged. */
  get gizmoDragging(): boolean {
    return this.gizmo?.dragging ?? false;
  }

  /** Surface / vertex under the pointer, ignoring `exclude` (gizmo snapping). Reuses scratch objects. */
  private snapUnderPointer(exclude: readonly Object3D[]): SnapHit | null {
    this.raycaster.setFromCamera(this.pointerNdc, this.perspective);
    _snapHits.length = 0;
    this.raycaster.intersectObject(this.sync.root, true, _snapHits);
    let result: SnapHit | null = null;
    for (const hit of _snapHits) {
      if (!hit.object.visible || exclude.some((o) => isDescendant(hit.object, o))) continue;
      _snapPoint.copy(hit.point);
      let vertex: Vector3 | null = null;
      const pos = (hit.object as Partial<Mesh>).geometry?.getAttribute('position');
      if (hit.face && pos) {
        let best = Number.POSITIVE_INFINITY;
        for (const vi of [hit.face.a, hit.face.b, hit.face.c]) {
          _snapTmp.fromBufferAttribute(pos, vi).applyMatrix4(hit.object.matrixWorld);
          const d = _snapTmp.distanceToSquared(hit.point);
          if (d < best) {
            best = d;
            _snapVertex.copy(_snapTmp);
            vertex = _snapVertex;
          }
        }
      }
      result = { point: _snapPoint, vertex };
      break;
    }
    _snapHits.length = 0;
    return result;
  }

  /**
   * Raycast document entities at normalized device coordinates. `only`
   * restricts the test to one entity (brushes), `exclude` skips entities.
   * Scatter instances are not hit. Returns world and local hit data.
   */
  raycastEntity(ndcX: number, ndcY: number, opts: { only?: EntityId; exclude?: ReadonlySet<EntityId> } = {}): EntityHit | null {
    if (this.disposed || !Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
    this.raycaster.setFromCamera(_ndc.set(ndcX, ndcY), this.perspective);
    _hits.length = 0;
    const root = opts.only ? this.sync.object(opts.only) : this.sync.root;
    if (!root) return null;
    this.raycaster.intersectObject(root, true, _hits);
    let out: EntityHit | null = null;
    for (const hit of _hits) {
      if (!hit.object.visible || (hit.object as Partial<Mesh>).isMesh !== true) continue;
      const id = this.sync.idOf(hit.object);
      if (!id || (opts.only && id !== opts.only) || opts.exclude?.has(id)) continue;
      const entityObject = this.sync.object(id);
      if (!entityObject) continue;
      entityObject.updateWorldMatrix(true, false);
      _inv4.copy(entityObject.matrixWorld).invert();
      const local = _pos.copy(hit.point).applyMatrix4(_inv4);
      const localPoint: Vec3 = [local.x, local.y, local.z];
      let localNormal: Vec3 = [0, 1, 0];
      let normal: Vec3 = [0, 1, 0];
      if (hit.face) {
        // Face normal: object space → entity space (through the mesh's own matrix) and world.
        const n = _target.copy(hit.face.normal).transformDirection(hit.object.matrixWorld);
        normal = [n.x, n.y, n.z];
        const ln = n.transformDirection(_inv4);
        localNormal = [ln.x, ln.y, ln.z];
      }
      const tris = hit.object.userData[MESH_TRIANGLES_KEY] as Uint32Array | undefined;
      const triangle = tris && typeof hit.faceIndex === 'number' && hit.faceIndex < tris.length ? (tris[hit.faceIndex] as number) : null;
      out = { id, point: [hit.point.x, hit.point.y, hit.point.z], normal, localPoint, localNormal, triangle, distance: hit.distance };
      break;
    }
    _hits.length = 0;
    return out;
  }

  /** World-space ray through normalized device coordinates (origin = camera position). */
  cursorRay(ndcX: number, ndcY: number): { origin: Vec3; direction: Vec3 } {
    this.raycaster.setFromCamera(_ndc.set(Number.isFinite(ndcX) ? ndcX : 0, Number.isFinite(ndcY) ? ndcY : 0), this.perspective);
    const { origin: o, direction: d } = this.raycaster.ray;
    return { origin: [o.x, o.y, o.z], direction: [d.x, d.y, d.z] };
  }

  /**
   * First visible document surface along a world-space ray (scatter
   * instances and `exclude` entities are skipped): the scatter brush uses it
   * to drop instances onto whatever is below. Returns the point, unit normal
   * and entity id, or null.
   */
  raycastWorld(origin: Vec3, direction: Vec3, maxDistance = 1e4, exclude?: ReadonlySet<EntityId>, only?: EntityId): { id: EntityId; point: Vec3; normal: Vec3 } | null {
    if (this.disposed || !origin.every(Number.isFinite) || !direction.every(Number.isFinite)) return null;
    _occDir.set(direction[0], direction[1], direction[2]);
    if (_occDir.lengthSq() < 1e-12) return null;
    _occDir.normalize();
    const ray = this.occlusionRay;
    ray.set(_pos.set(origin[0], origin[1], origin[2]), _occDir);
    ray.near = 0;
    ray.far = Math.max(0, maxDistance);
    _occHits.length = 0;
    const root = only ? this.sync.object(only) : this.sync.root;
    if (!root) return null;
    if (exclude && exclude.size > 0) {
      // Excluded entities are not tested at all: a ray that merely points at a skinned person (the guide skips herself)
      // tested every triangle of her body on the CPU, 90 ms five times a second on an integrated-GPU laptop.
      this.intersectExcept(ray, root, exclude, false, _occHits);
      _occHits.sort((a, b) => a.distance - b.distance);
    } else ray.intersectObject(root, true, _occHits);
    let out: { id: EntityId; point: Vec3; normal: Vec3 } | null = null;
    for (const hit of _occHits) {
      if (!isOpaqueVisible(hit.object) || hit.object.name === 'edit:components') continue;
      const id = this.sync.idOf(hit.object);
      if (!id || exclude?.has(id)) continue;
      const n = hit.face ? _target.copy(hit.face.normal).transformDirection(hit.object.matrixWorld) : _target.set(0, 1, 0);
      out = { id, point: [hit.point.x, hit.point.y, hit.point.z], normal: [n.x, n.y, n.z] };
      break;
    }
    _occHits.length = 0;
    return out;
  }

  /**
   * Raycaster.intersectObject(o, true) leaving out the subtrees of the `exclude` entities (`skipping`: inside one; an
   * entity nested in it that is not excluded is tested again).
   */
  private intersectExcept(ray: Raycaster, o: Object3D, exclude: ReadonlySet<EntityId>, skipping: boolean, out: Intersection[]): void {
    const id: unknown = o.userData[ENTITY_ID_KEY];
    if (typeof id === 'string' && this.sync.object(id) === o) skipping = exclude.has(id);
    let propagate = true;
    if (!skipping && o.layers.test(ray.layers)) propagate = (o.raycast(ray, out) as unknown) !== false;
    if (propagate) for (const c of o.children) this.intersectExcept(ray, c, exclude, skipping, out);
  }

  /**
   * Entities whose on-screen bounds touch the rectangle (normalized device
   * coordinates, any corner order): marquee selection. Transient spawns,
   * templates and `skip` ids are excluded; at most 2000 ids.
   */
  entitiesInRect(x0: number, y0: number, x1: number, y1: number, skip?: (id: EntityId) => boolean): EntityId[] {
    if (this.disposed) return [];
    const minX = Math.min(x0, x1);
    const maxX = Math.max(x0, x1);
    const minY = Math.min(y0, y1);
    const maxY = Math.max(y0, y1);
    const cam = this.perspective;
    cam.updateMatrixWorld();
    const out: EntityId[] = [];
    this.grow.withFullScale(() => {
      this.sync.forEachNode((node) => {
        if (out.length >= 2000 || node.transient || !node.object.visible || node.content.children.length === 0 || (skip && skip(node.id))) return;
        _one.setFromObject(node.content);
        if (_one.isEmpty()) return;
        let sx0 = Infinity;
        let sy0 = Infinity;
        let sx1 = -Infinity;
        let sy1 = -Infinity;
        let behind = 0;
        for (let i = 0; i < 8; i++) {
          _rectCorner.set(i & 1 ? _one.max.x : _one.min.x, i & 2 ? _one.max.y : _one.min.y, i & 4 ? _one.max.z : _one.min.z).project(cam);
          if (_rectCorner.z > 1) behind++;
          sx0 = Math.min(sx0, _rectCorner.x);
          sy0 = Math.min(sy0, _rectCorner.y);
          sx1 = Math.max(sx1, _rectCorner.x);
          sy1 = Math.max(sy1, _rectCorner.y);
        }
        if (behind === 8) return;
        if (rectsOverlap(sx0, sy0, sx1, sy1, minX, minY, maxX, maxY)) out.push(node.id);
      });
    });
    return out;
  }

  /**
   * Rebuild one entity's content from the current document (drops a live
   * preview that was not committed, e.g. a cancelled stroke).
   */
  rebuildEntity(id: EntityId): void {
    if (this.sync.refresh(id)) this.needsDraw = true;
  }

  /** Mounted geometry of a mesh entity (editor), or null. */
  meshBundle(id: EntityId): MeshGeometryBundle | null {
    return this.sync.meshBundle(id);
  }

  /** Live (uncommitted) preview of a mesh entity's positions and/or colours; see `SceneSync.previewMesh`. */
  previewMesh(id: EntityId, positions: Float32Array | null, colors: Float32Array | null): boolean {
    const ok = this.sync.previewMesh(id, positions, colors);
    if (ok) {
      if (positions) this.editOverlay.refreshMarkers();
      this.needsDraw = true;
      this.boundsDirty = true;
    }
    return ok;
  }

  /**
   * Show the components of a mesh entity for editing (null hides them).
   * `edges` are vertex pairs; the selections index the mounted mesh.
   */
  showMeshComponents(view: { id: EntityId; mode: ComponentMode; edges: Uint32Array; selectedVertices: ArrayLike<number>; selectedEdges: ArrayLike<number>; selectedFaces: ArrayLike<number>; markerVertices?: ArrayLike<number> } | null): boolean {
    this.needsDraw = true;
    if (!view) {
      this.editOverlay.setComponents(null);
      return true;
    }
    const target = this.sync.object(view.id);
    const bundle = this.sync.meshBundle(view.id);
    if (!target || !bundle) {
      this.editOverlay.setComponents(null);
      return false;
    }
    this.editOverlay.setComponents({ target, bundle, mode: view.mode, edges: view.edges, selectedVertices: view.selectedVertices, selectedEdges: view.selectedEdges, selectedFaces: view.selectedFaces, ...(view.markerVertices ? { markerVertices: view.markerVertices } : {}) });
    return true;
  }

  /** Brush ring for sculpting / painting (world space); null hides it. */
  showBrush(brush: { point: Vec3; normal: Vec3; radius: number; erase?: boolean } | null): void {
    this.editOverlay.setBrush(brush);
    this.needsDraw = true;
  }

  /** Joint of an entity (anchor, axis, link to target) in world space; null hides it. */
  showJoint(id: EntityId | null): void {
    this.needsDraw = true;
    const node = id ? this.sync.node(id) : undefined;
    const joint = node?.entity.joint;
    if (!node || !joint) {
      this.editOverlay.setJoint(null);
      return;
    }
    node.object.updateWorldMatrix(true, false);
    const anchor = _pos.set(joint.anchor[0], joint.anchor[1], joint.anchor[2]).applyMatrix4(node.object.matrixWorld);
    const a: Vec3 = [anchor.x, anchor.y, anchor.z];
    const ax = _target.set(joint.axis[0], joint.axis[1], joint.axis[2]).transformDirection(node.object.matrixWorld);
    const axis: Vec3 = [ax.x, ax.y, ax.z];
    let target: Vec3 | null = null;
    if (joint.target === 'world') target = [joint.targetAnchor[0], joint.targetAnchor[1], joint.targetAnchor[2]];
    else {
      const t = this.sync.object(joint.target);
      if (t) {
        t.updateWorldMatrix(true, false);
        const p = _center.set(joint.targetAnchor[0], joint.targetAnchor[1], joint.targetAnchor[2]).applyMatrix4(t.matrixWorld);
        target = [p.x, p.y, p.z];
      }
    }
    this.editOverlay.setJoint({ anchor: a, axis, target, type: joint.type });
  }

  /** World-space bounds of an entity at full scale (null when it has no content yet). */
  entityBounds(id: EntityId): { min: Vec3; max: Vec3 } | null {
    if (this.disposed) return null;
    this.grow.withFullScale(() => this.sync.entityBounds(id, _bounds));
    if (_bounds.isEmpty()) return null;
    return { min: _bounds.min.toArray() as Vec3, max: _bounds.max.toArray() as Vec3 };
  }

  /**
   * Free distance from `from` toward `to` before a visible, opaque document
   * mesh, written to `out[0]` (Infinity when clear). Scatter instances are not raycast one by
   * one; tall ones (a scattered forest) block through their coarse
   * occluder boxes (`SceneSync.scatterOcclusion`), so the chase camera
   * pulls in instead of entering a crown. See-through materials never block
   * the view. Reuses one hit list; three allocates hit records only when
   * something is hit.
   */
  private freeDistance(from: Vector3, to: Vector3, out: Float64Array): void {
    out[0] = Number.POSITIVE_INFINITY;
    _occDir.subVectors(to, from);
    const length = _occDir.length();
    if (!(length > 1e-4)) return;
    _occDir.multiplyScalar(1 / length);
    const ray = this.occlusionRay;
    ray.set(from, _occDir);
    ray.near = OCCLUSION_NEAR;
    ray.far = length;
    _occHits.length = 0;
    ray.intersectObject(this.sync.root, true, _occHits);
    let free = Number.POSITIVE_INFINITY;
    const followed = this.followId ? this.sync.object(this.followId) : undefined;
    for (const hit of _occHits) {
      if (!isOpaqueVisible(hit.object) || (followed && isDescendant(hit.object, followed))) continue;
      free = hit.distance;
      break;
    }
    _occHits.length = 0;
    out[0] = free;
    this.sync.scatterOcclusionInto(from, to, _occT);
    const d = _occT[0]! * length;
    if (d >= OCCLUSION_NEAR && d < out[0]!) out[0] = d;
  }

  /**
   * Entity under normalized device coordinates (−1..1), or null. `skip`
   * makes entities transparent to picking (e.g. locked ones): the next hit
   * behind them is returned.
   */
  pick(ndcX: number, ndcY: number, skip?: (id: EntityId) => boolean): EntityId | null {
    if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
    this.raycaster.setFromCamera(_ndc.set(ndcX, ndcY), this.perspective);
    _hits.length = 0;
    this.raycaster.intersectObject(this.sync.root, true, _hits);
    let id: EntityId | null = null;
    for (const hit of _hits) {
      if (!hit.object.visible || hit.object.name === 'edit:components') continue;
      const hitId = this.sync.idOf(hit.object);
      if (hitId && !(skip && skip(hitId))) {
        id = hitId;
        break;
      }
    }
    _hits.length = 0;
    // Scatter instances are not raycast individually (O(instances × triangles));
    // when no solid mesh was hit, a scatter layer is picked by its bounds.
    if (id) return id;
    const scatter = this.sync.pickScatter(this.raycaster.ray)?.id ?? null;
    return scatter && !(skip && skip(scatter)) ? scatter : null;
  }

  /**
   * Whether a left-button drag (one-finger drag on touch) navigates the
   * camera. Tools that draw with the left button (marquee, brushes) turn it
   * off; right-drag pans and the wheel zooms either way.
   */
  setLeftDragNavigation(on: boolean): void {
    const c = this.orbit;
    if (!c?.mouseButtons) return;
    // three's MOUSE.ROTATE = 0, TOUCH.ROTATE = 0.
    c.mouseButtons.LEFT = on ? 0 : null;
    if (c.touches) c.touches.ONE = on ? 0 : null;
  }

  /**
   * Gizmo on a selection of mesh components: an invisible handle at
   * `localCenter` (entity space) is dragged; `onLive` / `onCommit` receive
   * the handle's transform change as a column-major 4×4 matrix in the
   * entity's local space (apply it to the component vertices).
   */
  async setComponentGizmo(id: EntityId | null, localCenter: Vec3, mode: GizmoMode | null, opts: GizmoOptions, onLive?: (matrix: Float32Array) => void, onCommit?: (matrix: Float32Array) => void): Promise<void> {
    if (this.disposed) return;
    this.componentHandle?.removeFromParent();
    this.componentHandle = null;
    const owner = id ? this.sync.object(id) : undefined;
    if (!owner || !mode || !onCommit) {
      this.gizmo?.detach();
      return;
    }
    const handle = new Group();
    handle.name = 'edit:component-handle';
    handle.position.set(localCenter[0], localCenter[1], localCenter[2]);
    handle.updateMatrix();
    owner.add(handle);
    handle.updateMatrixWorld(true);
    this.componentHandle = handle;
    const start = handle.matrix.clone();
    const startInv = start.clone().invert();
    const out = new Float32Array(16);
    const delta = new Matrix4();
    const read = (): Float32Array => {
      handle.updateMatrix();
      delta.multiplyMatrices(handle.matrix, startInv);
      out.set(delta.elements);
      return out;
    };
    this.gizmo ??= new SelectionGizmo(
      () => createSelectionControls(this.perspective, this.domElement),
      (o) => this.scene.add(o),
      this.orbit,
      () => this.requestRender(),
      (exclude) => this.snapUnderPointer(exclude),
    );
    await this.gizmo.attach(
      [{ id: id as EntityId, object: handle }],
      mode,
      { ...opts, pivot: 'origin', surfaceSnap: false, vertexSnap: false },
      () => {
        const m = read();
        // The next drag starts from the moved handle.
        start.copy(handle.matrix);
        startInv.copy(start).invert();
        onCommit(m);
      },
      () => onLive?.(read()),
    );
  }

  /** Selection outline for `ids` (empty clears). */
  highlight(ids: EntityId[]): void {
    this.highlighter.set(Array.isArray(ids) ? ids : [], (id) => this.sync.object(id));
    // Selected entities cast as live meshes while selected (an edit then never waits for a batch rebuild).
    this.sync.pinCellShadows(Array.isArray(ids) ? ids : []);
    this.needsDraw = true;
  }

  /** Translucent preview of a proposed world (only what differs from the current one). Null hides it. */
  showGhost(world: WorldDoc | null): void {
    this.needsDraw = true;
    if (!world) {
      this.ghost.clear();
      return;
    }
    this.ghost.setWorld(ghostWorld(this.sync.world, world)).catch((e: unknown) => log.warn(`ghost preview failed: ${errorMessage(e)}`));
  }

  /** Collider wireframes, bounds and diagnostic markers. */
  showDebug(opts: { colliders?: boolean; bounds?: boolean; diagnostics?: RenderDiagnostic[] }): void {
    this.grow.withFullScale(() => this.debug.show(opts ?? {}, this.sync));
    this.debugDirty = false;
    this.needsDraw = true;
  }

  /**
   * Render one frame. Call every animation frame with the elapsed seconds.
   *
   * With `onDemand` (edit mode), the GPU frame is skipped when nothing visible
   * changed: no camera motion or flight, no content/override/selection change,
   * no animated weather. `animate: false` (an idle editor) freezes the
   * self-animating environment so it no longer forces frames. Returns true
   * when a frame was drawn.
   */
  render(dt: number, opts: { onDemand?: boolean; animate?: boolean } = {}): boolean {
    if (this.disposed || this.lost || this.captureActive || this.tracing) return false;
    // A person moved from code (a cinematic in an idle editor) keeps walking: their animation runs this frame.
    const t0 = now();
    if (this.peopleDriven) {
      this.peopleDrivenUntil = t0 + PEOPLE_DRIVEN_GRACE_MS;
      this.peopleDriven = false;
    }
    if (opts.animate === false && t0 < this.peopleDrivenUntil) opts = { ...opts, animate: true };
    this.trackTransition();
    // Only a walk made inside this frame counts as fresh (prepareBatches also runs outside the frame loop).
    this.matricesFresh = false;
    // Objects prepared since the last frame start linking now, whether or not this frame draws.
    this.preparation.link();
    // Render-only geometry uploaded by the last frame gives its CPU arrays back (gpu/cpu-release.ts).
    sweepUploads(this.renderer.backend);
    if (this.watchdogOn && !this.xrPresenting) this.watch(false);
    this.cullFarAnimals();
    this.cullFarInteriors();
    this.cullSmallMeshes();
    // Light library models whose full file may load now start it (nearest first); the swap redraws.
    this.sync.updateUpgrades(this.perspective);
    const step = Number.isFinite(dt) ? Math.min(Math.max(dt, 0), 0.1) : 0;
    // In immersive VR the headset moves the view every frame (three's XR manager poses the camera inside render()).
    const cameraMoved = this.xrPresenting || this.rig.update(step);
    // The view or the content was asked to change from outside (camera, edits, resizes), as against content that merely animates.
    const motion = cameraMoved || this.frameInvalidation.motion;
    this.frameBudget.beginFrame(motion);
    // While the view moves, bakes and background workers park (the cores go to the frame and the GPU process). Not behind
    // the load screen: the load waits for the light volume's bake, and content mounting there counts as motion.
    if (motion && !this.loadingScreen) workerScheduler().holdPause('view-moving', MOTION_HOLD_MS, MOTION_PAUSED);
    // Hit-stop slows the game's own motion (people, particles) to a crawl; the camera and the world around keep time.
    // An idle editor (`animate: false`) freezes the effects like the weather, so it stops drawing.
    const gameStep = step * this.fx.frame(opts.animate !== false ? step : 0, this.perspective, this.avatar.group);
    this.adaptEye(step);
    // A field or virtual mesh was just mounted / moved: draw (draw() re-plans the view).
    // The re-plan is throttled, so the view stays dirty while the camera moves: that asks for a frame, not for a new sun map
    // (re-plans that change what is drawn mark the map for a soft refresh themselves).
    if (this.sync.viewNeedsUpdate) {
      this.frameInvalidation.prepared();
      this.uploadStreamer?.invalidate();
    }
    const vox = this.voxelLayer;
    if (vox) {
      const tf = this.env.terrainFog;
      vox.setFog(tf.color, tf.near, tf.far, tf.density);
      this.syncVoxelSky(vox);
      vox.flushPrebuild();
    }
    if (vox && vox.version !== this.voxelVersion) {
      this.voxelVersion = vox.version;
      this.needsDraw = true;
    }
    const growing = this.grow.active && this.grow.update(step);
    if (growing) this.needsDraw = true;
    if (this.blueprint.active && this.blueprint.update(step)) this.needsDraw = true;
    if (this.proof.active && !this.cameraFlying && this.proof.update(step)) this.needsDraw = true;
    if (this.ghostRun.active && this.ghostRun.update(step)) this.needsDraw = true;
    // Characters and animals animate while the world runs or the user works (not in an idle editor). The cached sun map
    // refreshes only for what moved and casts into it: animated assets, and people shown within shadow range (not the
    // player's person loaded ahead and hidden until play).
    if (opts.animate !== false && this.stepAnimations(gameStep)) {
      this.frameInvalidation.animate();
      if (this.animatedCasters) this.sunMapSoft = true;
    }
    // Particles cast no shadow (vfx/system.ts) and the camera director moves only the camera: a new frame, the same sun
    // map. Kestrel Outpost's ambient particles redrew every caster every second to fourth frame at rest and on the title
    // tour, the frames that went over 50 ms of GPU time on an Intel UHD 770.
    if (opts.animate !== false && this.fx.animating) this.frameInvalidation.animate();
    this.stepWater(step, opts.animate !== false);
    // Grow-in rescales content groups: re-apply the architectural view once it settles,
    // and merge building geometry only once nothing animates any more.
    if (this.wasGrowing && !this.grow.active) this.archView.invalidate();
    this.sync.setMergesSuspended(this.grow.active);
    this.wasGrowing = this.grow.active;
    if (this.archView.update(this.perspective, step)) {
      this.needsDraw = true;
      this.boundsDirty = true;
    }
    // Footprints lie on the floors as built: the exploded, solo and x-ray views move or hide the floors.
    const av = this.archView.value;
    const showContact = this.contact.mesh.count > 0 && av.levels === 'stacked' && !av.xray;
    if (this.contact.mesh.visible !== showContact) {
      this.contact.mesh.visible = showContact;
      this.needsDraw = true;
    }
    const sectionY = this.archView.sectionY;
    if (this.clipGroup) {
      const on = sectionY !== null;
      if (this.clipGroup.enabled !== on) {
        this.clipGroup.enabled = on;
        this.needsDraw = true;
      }
      if (on && this.sectionPlane.constant !== sectionY) {
        this.sectionPlane.constant = sectionY;
        this.needsDraw = true;
      }
    }
    const animate = opts.animate !== false;
    this.env.update(animate ? step : 0, this.perspective);
    // Sun shafts thin out as the eye climbs out of the ground view (see PostPipeline.setShaftScale).
    this.post?.setShaftScale(1 - SHAFT_ALTITUDE_CUT * shaftHeightShare(this.perspective.position.y - (this.framing?.center[1] ?? 0), this.framing?.radius ?? 100));
    this.sinceRefit += step;
    if (this.sinceRefit >= REFIT_INTERVAL && (this.boundsDirty || this.debugDirty)) this.refresh();
    // Studio stills keep refining (temporal AA / AO converge) for a while after the view rests.
    // Programs still linking or objects still preparing: show what is ready every so often (bounded wait).
    this.progressive = (this.programs.pending > 0 || this.preparation.pending > 0) && this.progressiveDue(motion);
    const changed = cameraMoved || this.needsDraw || this.progressive || (animate && this.env.animating);
    if (cameraMoved || motion) this.viewMovedAt = now();
    if (changed) this.refinement.restart();
    this.syncRest(motion, !motion && (this.frameInvalidation.motion || this.frameInvalidation.animating || (animate && this.env.animating)));
    const refine = !changed && this.refinement.next();
    // First-use graph/binding setup and program links finish before another viewport draw, up to a bound: a heavy
    // world whose programs take many seconds to link must still show what is ready, then fill in.
    if (this.programs.pending > 0 || this.preparation.pending > 0) {
      if (!this.progressive && !this.rebuildDiscoveryDue()) {
        this.drewLastFrame = false;
        return false;
      }
    } else this.busySince = 0;
    if (this.warming) {
      if (now() - this.warmingSince < WARMING_MAX_MS) {
        this.drewLastFrame = false;
        return false;
      }
      this.warming = false;
    }
    // A still view inside a building: one more frame now and then so the picture can be read back for the room's exposure trim.
    const trimDue = opts.onDemand === true && !changed && !refine && this.trimIdleDue();
    if (opts.onDemand === true && !changed && !refine && !trimDue) {
      // A reduced motion frame must not become the permanent idle editor image. A supersampled tier keeps the scale it earned
      // (never under the display's own resolution): resetting it here jumped to the full supersampled size at every stop,
      // and a GPU that cannot hold it stepped back down, one fresh temporal history at a time, on every move.
      if (this.adaptive.scale < 1 && this.ssApplied <= 1) {
        this.adaptive.reset();
        this.resize(this.cssWidth, this.cssHeight);
        this.needsDraw = true;
      }
      this.drewLastFrame = false;
      return false;
    }
    this.prepareBatches();
    if (this.sync.batchPreparationPending > 0) {
      this.drewLastFrame = false;
      return false;
    }
    this.needsDraw = false;
    this.highlighter.update();
    if (this.materials.surfaces.active) this.materials.surfaces.advance(step);
    this.fx.beforeDraw(this.perspective);
    this.presentation.beginFrame();
    this.heldFrame = false;
    const issued = this.programs.draws.issued, linking = this.programs.draws.linking, deferred = this.preparation.deferred;
    this.gpuCost.begin(this.domElement.width, this.domElement.height, this.post, this.adaptive.scale);
    let timedFrameComplete = false;
    try {
      this.draw();
      timedFrameComplete = this.programs.pending === 0 && this.preparation.pending === 0;
      // A hidden frame of the rest chain went into its history (see syncRest).
      if (this.restReveal > 0 && timedFrameComplete) this.restReveal--;
    } finally {
      this.gpuCost.end(timedFrameComplete);
      this.fx.afterDraw(this.perspective);
    }
    // A discovery frame may submit new async programs. It is not a completed
    // image and must not feed the quality governor or the blank-frame watchdog.
    if (this.presentation.skipped || this.heldFrame || (!this.progressive && (this.programs.pending > 0 || this.preparation.pending > 0))) {
      // Nearly all of a rebuild's picture draws (as many draws as the last complete picture, few waiting): the rest are
      // newcomers, which may fill in as they do while walking.
      if (this.rebuildSince > 0 && !this.heldFrame) {
        const waiting = this.programs.draws.linking - linking + this.preparation.deferred - deferred;
        const drawn = this.programs.draws.issued - issued - (this.programs.draws.linking - linking);
        // Not while the new plan's programs still link off the frame (rewarm): released early, the view met them one area
        // at a time as the camera turned, seconds of frozen frames each on an integrated GPU.
        if (this.rewarming) { /* keep holding */ }
        else if (drawn >= REBUILD_DONE_DRAWS * this.completeDraws && waiting <= REBUILD_DONE_SHARE * (drawn + waiting)) this.rebuildSince = 0;
        // Past the usual hold a mostly complete picture is good enough; a nearly empty one never is (black for seconds).
        else if (now() - this.rebuildSince > REBUILD_HOLD_MS && drawn >= REBUILD_ENOUGH_DRAWS * this.completeDraws) this.rebuildSince = 0;
      }
      this.requestPreparedFrame(false);
      this.drewLastFrame = false;
      return false;
    }
    this.framesDrawn++;
    // A complete picture of the new plan is on screen: the rebuild is over.
    if (timedFrameComplete) {
      if (!this.rewarming) this.rebuildSince = 0;
      this.completeDraws = this.programs.draws.issued - issued;
    }
    if (this.progressive) {
      this.progressiveFrames++;
      this.requestPreparedFrame(false);
    }
    if (!this.atRest) this.motionFrameReady = true;
    if (this.watchdogOn && !this.xrPresenting) this.watch(true);
    this.trimWatch();
    const info = this.renderer.info.render;
    this.lastDrawCalls = info.drawCalls ?? info.frameCalls ?? 0;
    if (this.sunRedrawFrame) {
      if (this.plainFrameDraws > 0) this.sunCasterDraws = Math.max(0, this.lastDrawCalls - this.plainFrameDraws);
    } else this.plainFrameDraws = this.lastDrawCalls;
    this.sunRedrawFrame = false;
    this.lastTriangles = info.triangles ?? 0;
    this.frameStats.record(dt, now() - t0);
    // Only a split studio chain has a lighter chain to fall back to. Under the realtime plan `restAnimating` is true whenever
    // the camera moves, and this used to fire on every slow frame once ten had passed (the count never reset): each firing
    // marked the sun map dirty, so a weak GPU redrew every caster into the shadow map every frame and stayed slow because
    // of it (a 2,300-entity street on an Intel UHD 770: 85 ms frames, 2,300 extra draws each).
    if (this.restAnimating && this.drewLastFrame && this.qualityPlan.moveEffects !== null) {
      this.restSlow = dt > REST_SLOW_DT ? this.restSlow + 1 : 0;
      if (this.restSlow >= REST_SLOW_FRAMES) {
        this.restSlow = 0;
        this.restDeferred = true;
        this.atRest = false;
        this.restAnimating = false;
        // A new frame with the light chain; the casters did not change, so the cached sun map stays.
        this.frameInvalidation.change();
      }
    }
    // A split studio chain refines at rest with its full (slow) chain: those frames say nothing about motion.
    // Not in immersive VR: the headset sets the eye buffers' size, and a tier step would rebuild every lit material mid-session.
    if (!this.xrPresenting && (this.qualityPlan.moveEffects === null || !this.atRest)) {
      // CPU contention from a background bake says nothing about GPU pixel cost, nor does a progressive frame drawn while
      // objects coming into view still prepare (the preparation shares the frame), nor a frame drawn while a plan change's
      // programs link: counted, the links' slow frames made the ladder take the next step at once (medium to low, then the
      // effects 6 s later on an Intel UHD 770), and the step after a climb undid the climb.
      // Exception: a progressive frame in a long run of very slow ones. The preparation takes a slice of a frame (a few ms, up to
      // a load's longer ones), it cannot make six frames in a row slower than 120 ms: those frames are the picture itself, and
      // while they stayed unmeasured (a slow machine prepares for a long time, because every frame is slow) neither the
      // resolution nor the ladder moved, 40 s of 5 fps at full size on an Intel iGPU at 4x CPU slowdown.
      // A run ends only after a few quick frames in a row, so the one lucky frame of a slow machine does not hand the next
      // frames back to the unmeasured ones (each unmeasured frame also breaks the streaks the governors count).
      if (this.drewLastFrame) {
        if (dt > SLOW_RUN_DT) {
          this.slowRun++;
          this.quickRun = 0;
        } else if (dt < SLOW_RUN_END_DT && ++this.quickRun >= SLOW_RUN_END_FRAMES) this.slowRun = 0;
      }
      const measuring = this.drewLastFrame && !this.lightVolumeBaking && (!this.progressive || (this.slowRun >= SLOW_RUN_FRAMES && !this.loadingScreen)) && !this.rewarming && this.rebuildSince === 0;
      this.govFrames++;
      if (measuring) this.govMeasured++;
      if (this.adaptive.record(dt, measuring, this.gpuCost.seconds)) {
        this.qualityMovedAt = now();
        this.resize(this.cssWidth, this.cssHeight);
      }
      const scale = this.adaptive.enabled ? this.adaptive.scale : 0;
      // The ladder waits for adaptive resolution to fall first; a scale held at its floor (0.75 under the sharp motion
      // profile, above the ladder's 0.72) has fallen as far as it will, or a slow frame rate would never give anything else up.
      if (!this.qualityHeld && this.governor.record(dt, measuring, this.adaptive.atFloor ? Math.min(scale, GOVERNOR_DEFAULTS.afterScale) : scale)) {
        this.qualityMovedAt = now();
        this.applyPerformance();
      }
      // No probe above medium on an integrated or unrecognised GPU: high adds the sun cascades, which rebuilds every lit
      // material, and a probe that fails rebuilds them twice (each rebuild froze an Intel UHD 770 for 5-8 s on a
      // 2,300-entity street). The tier stays a choice in the settings.
      const mayProbe = this.tierChoice === 'auto' && this.qualityPlan.quality === 'realtime'
        && this.governor.level === 0 && this.budget.post && this.gpu.tier !== 'software' && this.gpu.tier !== 'integrated' && this.gpu.tier !== 'unknown'
        && !this.lowMemory && !this.safe && !this.watchPostOff && !this.studioFailed
        && (this.hardware.memoryGB === undefined || this.hardware.memoryGB > 2);
      if (!this.qualityHeld && this.adaptiveTier.record(dt, measuring, scale, this.autoTierBase(), mayProbe)) {
        this.applyQuality(this.qualityPlan.quality);
        log.info(`performance: measured automatic tier ${this.autoTierNow()}`);
      }
    }
    this.drewLastFrame = true;
    return true;
  }

  /** First time this wait for programs / render preparation began (0: nothing is pending). */
  private busySince = 0;
  /**
   * When the quality plan last changed while a picture was on screen (0: no rebuild under way). A change of tier or a
   * ladder step rebuilds every lit program and the post chain, so nothing on screen is ready to draw. The moving view's
   * early progressive frames (made for a few newcomers coming into view) then showed the new post chain over an empty
   * scene pass: black, then sky only, for the first second, and partial pictures for seconds after. Until a complete
   * picture of the new plan is drawn (nearly complete, or {@link REBUILD_HOLD_MS} passed) the canvas keeps the last
   * complete picture, while unshown frames find the objects and their programs link.
   */
  private rebuildSince = 0;
  /** The plan (and ladder cuts) the materials were built for; see {@link rebuildSince}. */
  private planKey = '';
  /** The frame drew nothing to the canvas on purpose (the post chain of a rebuild is not built yet). */
  private heldFrame = false;
  private rebuildDiscoveryAt = 0;
  /** Draws issued by the last complete picture. */
  private completeDraws = 0;

  /**
   * Whether a rebuild draws a frame that is not shown, though objects still prepare. The post chain's passes run inside its
   * quads, and the objects of each pass are found only when that pass draws: waiting for one layer to finish linking
   * before drawing the next one found the second half of a world's objects seconds late, after a tier change. Only
   * through the post chain, whose canvas pass is held while anything is pending; a direct draw would reach the canvas.
   */
  private rebuildDiscoveryDue(): boolean {
    if (this.rebuildSince === 0 || this.post === null) return false;
    const t = now();
    if (t - this.rebuildDiscoveryAt < REBUILD_DISCOVERY_MS) return false;
    this.rebuildDiscoveryAt = t;
    return true;
  }
  private progressiveAt = 0;
  /** True while the frame being drawn is a progressive one (shown although programs or preparation are still pending). */
  private progressive = false;
  /** Drawn frames in a row slower than {@link SLOW_RUN_DT}. */
  private slowRun = 0;
  private qualityMovedAt = Number.NEGATIVE_INFINITY;
  private govFrames = 0;
  private govMeasured = 0;
  private quickRun = 0;
  /** Progressive frames shown so far, and why (diagnostics). */
  private progressiveFrames = 0;
  private progressiveNote = '';

  /**
   * Whether a frame may be shown although programs still link or objects still prepare. Preparation of a big generated
   * world can take tens of seconds on an integrated GPU (one program per material and light set); the view must never
   * wait for all of it. After {@link PROGRESSIVE_FIRST_MS} without any image (or {@link PROGRESSIVE_MS} with one) a frame
   * is shown every {@link PROGRESSIVE_EVERY_MS}: objects whose programs are ready draw, the others join as they finish.
   * While the view moves (`moving`) a world already shown waits {@link PROGRESSIVE_MOVING_MS} and then draws every frame.
   */
  private progressiveDue(moving: boolean): boolean {
    const t = now();
    if (this.busySince === 0) this.busySince = t;
    const waited = t - this.busySince;
    // A rebuild keeps the last complete picture up to its own bound: everything prepares again, so an early frame holds
    // next to nothing (and its discovery frames keep something pending throughout, so `waited` never restarts).
    if (this.rebuildSince > 0 && t - this.rebuildSince > REBUILD_HOLD_MAX_MS) this.rebuildSince = 0;
    if (this.rebuildSince > 0) return false;
    const motion = moving && this.framesDrawn > 0;
    if (waited < (this.framesDrawn === 0 ? PROGRESSIVE_FIRST_MS : motion ? PROGRESSIVE_MOVING_MS : PROGRESSIVE_MS)) return false;
    if (!motion && t - this.progressiveAt < PROGRESSIVE_EVERY_MS) return false;
    this.progressiveAt = t;
    const note = `programs ${this.programs.pending}, preparation ${this.preparation.pending}, waited ${(waited / 1000).toFixed(1)} s`;
    if (this.progressiveFrames === 0) log.info(`progressive presentation: ${note}`);
    this.progressiveNote = note;
    return true;
  }

  private refresh(): void {
    this.grow.withFullScale(() => this.refreshBounds());
  }

  /** Last camera pose + projection seen by {@link viewChanged}. */
  private readonly lastView = new Float64Array(33);

  /** Height scale the viewport's level of detail was last planned with. */
  private lodScale = 1;

  /** True when the camera's world matrix or projection changed since the last call (allocation-free). */
  private viewChanged(): boolean {
    const cam = this.perspective;
    cam.updateMatrixWorld();
    const w = cam.matrixWorld.elements;
    const p = cam.projectionMatrix.elements;
    const last = this.lastView;
    let changed = last[32] !== this.cssHeight * this.renderer.getPixelRatio();
    for (let i = 0; i < 16; i++) {
      if (last[i] !== w[i]) changed = true;
      // A capture's sub-pixel jitter (offline supersampling, temporal AA) shifts the projection by a fraction of a pixel: the
      // level-of-detail plan of the scatter fields does not depend on it, and a re-plan per draw costs seconds on a forest.
      if (last[16 + i] !== p[i] && !(this.captureActive && (i === 8 || i === 9))) changed = true;
      last[i] = w[i] as number;
      last[16 + i] = p[i] as number;
    }
    last[32] = this.cssHeight * this.renderer.getPixelRatio();
    return changed;
  }

  private refreshBounds(): void {
    this.sinceRefit = 0;
    this.needsDraw = true;
    if (this.boundsDirty) {
      this.boundsDirty = false;
      this.framing = contentFraming(collectFramingItems(this.sync));
      this.syncSunShadows();
      this.env.sunCascades?.invalidateCasters();
      const f = this.framing;
      if (f) {
        this.env.setContentRadius(f.radius);
        this.env.setFogLayer(f.center[1], f.radius);
        // The orbit reaches as far as the world is authored for: past about three content radii the eye left the
        // plot for the backdrop (the edges of a sea plane, the land ring, the painted ranges seen from above).
        const orbit = this.orbit as unknown as { maxDistance?: number } | null;
        if (orbit && typeof orbit.maxDistance === 'number') orbit.maxDistance = orbitReach(f.radius);
        // Shadows are spent on the meaningful content, not on backdrop mountains.
        const r = f.radius * 1.2;
        _bounds.min.set(f.center[0] - r, Math.min(0, f.center[1] - r), f.center[2] - r);
        _bounds.max.set(f.center[0] + r, f.center[1] + r, f.center[2] + r);
        // Inside a building the sun only matters through its windows: spend the whole map on the building, so
        // sun patches on the floor have crisp window-shaped edges instead of a metre of blur.
        const shell = this.lightVolume.shellBounds;
        if (this.shadowInside && !shell.isEmpty()) _bounds.copy(shell).expandByScalar(1);
        this.env.fitShadows(_bounds);
      } else {
        this.env.fitShadows(this.sync.computeBounds(_bounds));
      }
    }
    if (this.debugDirty) {
      this.debugDirty = false;
      if (this.debug.active) this.debug.rebuild(this.sync);
    }
  }

  /**
   * Choose the sun's shadow technique for the tier and the world (cascades, map sizes, filter): see
   * `environment/sun-shadow-plan.ts`. A change of technique replaces the sun light, so the post chain that holds it
   * (shafts, contact shadows) is rebuilt.
   */
  private syncSunShadows(): void {
    // `globalThis.__SUN_SHADOWS_ON_SOFTWARE = true` (tests): plan as on a hardware GPU, so the cascade and soft-filter
    // shaders can be checked on SwiftShader's WebGPU and WebGL2.
    if (!this.env.sun.castShadow) return;
    const q = this.qualityPlan;
    const plan = planSunShadows({ tier: q.shadowTier, still: q.shadowStill, shadowMapCap: q.shadowMapCap, contentRadius: this.framing?.radius ?? 0, voxel: this.voxelLayer !== null, cascades: this.cuts.cascades, nearestCompare: this.geckoSafe, software: this.gpu.tier === 'software' && (globalThis as { __SUN_SHADOWS_ON_SOFTWARE?: boolean }).__SUN_SHADOWS_ON_SOFTWARE !== true });
    if (!this.env.setSunShadows(plan, this.perspective)) return;
    this.env.sun.shadow.radius = q.shadowRadius;
    if (this.post || this.postPending) {
      this.dropPost();
      this.postPending = false;
    }
    this.shaftWait = 0;
    this.needsDraw = true;
  }

  /** Point the sun's focus cascades at what the eye looks at, and turn the shadow filters' sampling pattern. */
  private aimSunShadows(capture: boolean): void {
    // The cached sun map draws the per-cell shadow batches (cascade cameras keep drawing the casters themselves).
    const sunLayers = this.env.sun.shadow.camera.layers;
    if (this.sync.cellShadowBatches !== null) sunLayers.enable(SHADOW_BATCH_LAYER);
    else sunLayers.disable(SHADOW_BATCH_LAYER);
    // Scatter fields cast through their coarser stand-ins (cascade cameras draw the levels themselves).
    sunLayers.enable(FIELD_SHADOW_LAYER);
    const cascades = this.env.sunCascades;
    // Offline footage keeps the soft shadow filter's sampling pattern FIXED by default (a static dither, never flicker: the same
    // pattern in every frame); `__AETHER_CAPTURE.shadowNoise = true` turns it on every draw, as under temporal AA, to average it away.
    const temporal = this.post?.effects.taa === true || (capture && captureFlags().shadowNoise);
    if (temporal) {
      const k = (this.shadowFrame = (this.shadowFrame + 1) % 64);
      shadowNoiseValue.set((k * 37) % 64, (k * 23) % 64);
    } else if (shadowNoiseValue.x !== 0 || shadowNoiseValue.y !== 0) shadowNoiseValue.set(0, 0);
    if (!cascades) { this.cacheSunMap(capture); return; }
    cascades.setCacheEnabled(!capture);
    if (capture || this.sunMapDirty || this.sunMapSoft) cascades.requestRefresh();
    this.sunMapDirty = false; this.sunMapSoft = false;
    const h = cascades.hints;
    h.target = this.rig.getSubject(_focusTarget) ?? this.probeFocus(capture);
    const f = this.framing;
    h.groundY = f ? Math.min(f.center[1], 0) : 0;
    h.maxDistance = f ? this.perspective.position.distanceTo(_center.set(f.center[0], f.center[1], f.center[2])) + f.radius * 1.5 : 200;
  }

  /**
   * A single content-fitted sun map does not depend on the camera, so a frame that only moved the view (an orbit, a walk
   * through a house with nothing animating) reuses the last map instead of drawing every caster again. The map is drawn
   * again when content changed (anything that asked for a frame besides the camera), the sun or its frustum moved, every
   * few frames while casters animate or scatter fields re-plan with the view, and now and then regardless (a safety net
   * for a change nobody reported). Cascades use exact caster/placed-map snapshots in SunCascades; captures always draw.
   */
  private cacheSunMap(always: boolean): void {
    const sun = this.env.sun;
    const shadow = sun.shadow;
    if (always || !sun.castShadow || !this.renderer.shadowMap.enabled) {
      shadow.autoUpdate = true;
      this.sunMapDirty = true;
      return;
    }
    const sig = this.sunMapSig;
    const cam = shadow.camera;
    const p = sun.position;
    const t = sun.target.position;
    const next = [p.x, p.y, p.z, t.x, t.y, t.z, cam.left, cam.right, cam.top, cam.bottom, cam.near, cam.far, shadow.mapSize.x, shadow.bias];
    let moved = this.sunMapKey !== sun;
    for (let i = 0; i < next.length; i++) {
      if (sig[i] !== next[i]) moved = true;
      sig[i] = next[i] as number;
    }
    this.sunMapKey = sun;
    shadow.autoUpdate = false;
    const age = this.sunMapAge + 1;
    const moving = this.qualityPlan.moveEffects !== null && !this.atRest;
    const net = moving ? SUN_MAP_REFRESH_MOVING : this.qualityPlan.tier === 'low' || this.qualityPlan.tier === 'medium' ? SUN_MAP_REFRESH_CHEAP : SUN_MAP_REFRESH;
    const due = this.sunMapDirty || moved || age >= net || (this.sunMapView && age >= SUN_MAP_VIEW_REFRESH) || (this.sunMapSoft && age >= (moving ? SUN_MAP_SOFT_REFRESH_MOVING : Math.max(SUN_MAP_SOFT_REFRESH, sunMapSoftRefreshFrames(this.frameStats.fps, this.sunCasterDraws))));
    shadow.needsUpdate = due;
    this.sunRedrawFrame = due;
    if (due) {
      const why = this.sunMapDirty ? 'dirty' : moved ? 'moved' : age >= net ? 'net' : this.sunMapView ? 'view' : 'soft';
      this.sunMapReasons[why] = (this.sunMapReasons[why] ?? 0) + 1;
      this.sunMapDraws++;
      this.sunMapAge = 0;
      this.sunMapDirty = false;
      this.sunMapSoft = false;
      this.sunMapView = false;
    } else this.sunMapAge = age;
  }

  /** Times the cached sun map was drawn again (diagnostics and benchmarks). */
  sunMapDraws = 0;
  /** Why the cached sun map was redrawn, counted (diagnostics). */
  readonly sunMapReasons: Record<string, number> = {};
  /** The frame being drawn redraws the sun map (its draw count then includes the casters). */
  private sunRedrawFrame = false;
  /** Draws of the last frame that did not redraw the sun map. */
  private plainFrameDraws = 0;
  /** Draws the last sun-map redraw added to its frame: the shadow pass's caster count. */
  sunCasterDraws = 0;
  private shadowFrame = 0;
  private readonly focusProbe = { point: new Vector3(), valid: false, at: -1e9, pos: new Vector3(Number.NaN, 0, 0), quat: new Quaternion() };

  /**
   * A posed camera has no subject: the surface seen a little below the centre of the view is the focus. Ray cast at most four times a
   * second while the camera moves (and for every capture pose); the last hit is reused in between.
   */
  private probeFocus(capture: boolean): Vector3 | null {
    const p = this.focusProbe;
    const cam = this.perspective;
    const moved = p.pos.distanceToSquared(cam.position) > 0.0025 || Math.abs(p.quat.dot(cam.quaternion)) < 0.99999;
    const t = now();
    if (moved && (capture || t - p.at > 250)) {
      p.at = t;
      p.pos.copy(cam.position);
      p.quat.copy(cam.quaternion);
      // Through the lower part of the frame: a view toward the horizon is about its foreground, not the far hills.
      cam.updateMatrixWorld();
      _focusDir.set(0, -0.4, 0.5).unproject(cam).sub(cam.position).normalize();
      const f = this.framing;
      const reach = f ? cam.position.distanceTo(_center.set(f.center[0], f.center[1], f.center[2])) + f.radius * 1.5 : 400;
      const hit = this.raycastWorld([cam.position.x, cam.position.y, cam.position.z], [_focusDir.x, _focusDir.y, _focusDir.z], reach);
      p.valid = hit !== null;
      if (hit) p.point.set(hit.point[0], hit.point[1], hit.point[2]);
    }
    return p.valid ? p.point : null;
  }

  /** The sun's shadow technique in effect and where its cascades are (diagnostics and tests). */
  get sunShadowInfo(): { cascades: number; filter: string; mapSizes: number[]; focus: [number, number, number] | null; boxes: Array<{ center: [number, number, number]; half: number; size: number; hasMap: boolean }> } {
    const plan = this.env.sunShadowPlan;
    const d = this.env.sunCascades?.describe() ?? null;
    return { cascades: plan.cascades, filter: plan.filter, mapSizes: this.env.shadowMapEdges, focus: d?.focus ?? null, boxes: d?.boxes ?? [] };
  }

  /** Post pass wanted for the current world and budget. */
  private get wantsPost(): boolean {
    return this.wantedEffects() !== null;
  }

  /**
   * The effect set to run now: the quality plan's, with the user's toggles and the effects that failed
   * on this device applied. The low tier keeps the classic bloom-only pass for worlds that ask for
   * bloom. Null: render directly.
   */
  private wantedEffects(): PostEffects | null {
    return this.effectsFor(this.qualityPlan.moveEffects === null || this.restPhase() || this.captureActive);
  }

  /** The split chain draws its rest phase now (see {@link phaseOverride}). */
  private restPhase(): boolean {
    return this.phaseOverride !== null ? this.phaseOverride === 'rest' : this.atRest && !this.sweepMotion;
  }

  /** The effect set of the rest phase (`rest`) or of the motion phase of a split chain (see {@link wantedEffects}). */
  private effectsFor(rest: boolean): PostEffects | null {
    // Immersive VR draws the scene straight into the headset's eye buffers: the post chain's screen passes are not per eye.
    if (!this.budget.post || this.xrPresenting) return null;
    const plan = this.qualityPlan;
    let effects = resolveEffects(!rest && plan.moveEffects !== null ? plan.moveEffects : plan.effects, this.effectOverrides, this.failedEffects);
    // Not on a weak machine: the bloom chain is the one post pass the low tier could still run, and on a machine
    // that cannot spare the frame time (or whose driver draws it black) the direct draw is the safe one. Nor when the
    // performance ladder brought the tier down ("post-off"): the bloom chain is five more passes at half resolution and
    // more, a quarter of the frame on an integrated GPU.
    if (!effects.composite && plan.tier === 'low' && this.effectOverrides.composite !== false && this.env.bloom > 0.001 && !weakHardware(this.hardware) && !this.safe && this.cuts.tierCap !== 'low') effects = { ...effects, composite: true };
    if (!effects.composite || this.postFailed) return null;
    if (this.animeStyle) effects = animeEffects(effects);
    // Sun shafts march through the sun's shadow map: they need a shadow-casting sun with a map in use.
    if (effects.shafts && (!this.env.sun.castShadow || this.shaftsUnavailable)) effects = { ...effects, shafts: false };
    return effects;
  }

  /** Post variant the current quality and world need (null: render directly). */
  private get wantedPostQuality(): PostQuality | null {
    const effects = this.wantedEffects();
    return effects ? postQualityOf(effects) : null;
  }

  /**
   * Switch the render quality. `studio` (stills: the ultra chain with larger soft shadows and
   * progressive refinement while the view rests) and `final` (plus depth of field and a long
   * refinement) need the post pass; returns the quality actually in effect (realtime when stills are
   * unavailable).
   */
  setRenderQuality(quality: RenderQuality): RenderQuality {
    const want: RenderQuality = quality !== 'realtime' && !this.studioFailed ? quality : 'realtime';
    return this.applyQuality(want);
  }

  // ---------------------------------------------------------------------------
  // Black-screen watchdog, safe mode, diagnostics
  // ---------------------------------------------------------------------------

  /** One tick of the watchdog; `drew` when a frame was just drawn (then a read-back of it may be taken). */
  private watch(drew: boolean): void {
    if (this.watchdog.finished) return;
    const t = now();
    // Content that is still growing in or waiting for its programs is not a failure to draw.
    const preparing = this.sync.batchPreparationPending > 0 || this.programs.pending > 0 || this.preparation.pending > 0;
    const settled = !this.warming && !this.grow.active && !preparing;
    let sample: FrameSample | null = null;
    // An idle editor draws nothing, and a watch that has not yet seen an image needs one: ask for a frame now and then.
    if (!drew && settled && this.framesDrawn > 0 && t - this.watchNudge > 1000) {
      this.watchNudge = t;
      this.needsDraw = true;
    }
    if (drew && settled && !this.sampling && this.watchdog.wantsSample(t, this.framesDrawn)) {
      if (typeof createImageBitmap === 'function') this.sampleViewAsync();
      else sample = this.sampleView();
    }
    const action = this.watchdog.tick(t, this.framesDrawn, sample, preparing);
    if (action) this.onWatchdogAction(action);
  }

  /** The room a trim read-back was asked for. */
  private trimRoom: string | null = null;

  /**
   * At rest inside a building, now and then read the finished picture back (a 16 x 16 snapshot, read in a worker) and
   * let the room's exposure trim follow it (see `view/exposure-trim.ts`). Never while the view moves or programs link.
   */
  private trimWatch(): void {
    if ((globalThis as { __NOTRIM?: boolean }).__NOTRIM || this.xrPresenting) return;
    const debug = (globalThis as { __TRIMLOG?: boolean }).__TRIMLOG === true;
    const why = (reason: string): void => {
      if (debug && now() - this.trimDebugAt > 1500) {
        this.trimDebugAt = now();
        console.warn(`[trim] watch blocked: ${reason}`);
      }
    };
    if (this.sampling || this.disposed || this.lost) return why('sampling or lost');
    if (!this.lightVolume.ready) return why('light volume not ready');
    if (!this.roomPick) return why('no room under the eye');
    // The eye has to have stood still for a moment (at rest in the editor, or a walker who stopped): never while it moves.
    const t = now();
    const e = this.perspective.matrixWorld.elements;
    let still = true;
    for (let i = 0; i < 16; i++) {
      if (Math.abs((e[i] as number) - (this.trimPose[i] as number)) > 0.01) {
        still = false;
        this.trimPose[i] = e[i] as number;
      }
    }
    if (!still) {
      this.trimStillAt = t;
      this.trimQuiet = 0;
    }
    // A room not yet learned is read sooner and more often (see trimIdleDue).
    const fresh = !this.roomTrim.has(this.roomPick.id);
    if (t - this.trimStillAt < (fresh ? 200 : 400)) return why('eye moving');
    if (typeof createImageBitmap !== 'function' || this.captureActive) return why('no bitmap or capture running');
    if (this.warming || this.grow.active || this.preparation.pending > 0 || this.programs.pending > 0) return why(`busy: warming ${String(this.warming)} grow ${String(this.grow.active)} prep ${this.preparation.pending} programs ${this.programs.pending}`);
    if (Math.abs(this.trimFor(this.roomPick.id) - this.trimNow) > 0.05) return why('trim still easing');
    // A picture that stopped changing the trim is looked at only now and then (an animated world draws every frame).
    if (t - this.trimAt < (this.trimQuiet >= 3 ? 5000 : fresh ? 350 : 700)) return;
    this.trimAt = t;
    this.trimRoom = this.roomPick.id;
    this.sampleViewAsync(true);
  }

  private trimDebugAt = 0;

  /**
   * An idle view (nothing else asks for a frame) inside a building whose trim is still being learned: it draws one more frame every
   * 0.7 s (0.35 s in a room not yet learned), at most three reads in a row that leave the trim as it was (the counter starts again when the eye moves), so a view
   * that comes to rest reaches its exposure without waiting for something to animate.
   */
  private trimIdleDue(): boolean {
    if ((globalThis as { __NOTRIM?: boolean }).__NOTRIM || this.sampling || !this.lightVolume.ready || !this.roomPick) return false;
    if (this.trimQuiet >= 3 || this.captureActive) return false;
    const t = now();
    // A room seen for the first time is read sooner and more often, so it does not open washed (or crushed) for seconds;
    // a room that has learned its trim keeps the calm pace.
    const fresh = !this.roomTrim.has(this.roomPick.id);
    return t - this.trimStillAt >= (fresh ? 200 : 400) && t - this.trimAt >= (fresh ? 350 : 700);
  }

  /** The author's lighting intent and the exposure they set by eye (a bias): what the trim steers the picture toward. */
  private trimIntent(): TrimIntent {
    const ev = Math.log2(Math.max(0.05, this.docExposure)) + (this.docGrade?.exposureEv ?? 0);
    return { ...(this.docLook?.intent?.key ? { key: this.docLook.intent.key } : {}), biasEv: ev };
  }

  /**
   * A capture from eye height inside a building shows the trim the room has learned. The live view learns it at rest; a
   * pose that was never stood in has none yet, so it is learned here from small drawings of the pose itself (at most
   * three, each moves at most one step) and kept for the room, which is also what the live eye then finds.
   * `draw` aims the camera and renders one frame into the capture target.
   */
  private async settleTrim(draw: () => void, w: number, h: number): Promise<void> {
    if (!this.lightVolume.ready || (globalThis as { __NOTRIM?: boolean }).__NOTRIM) return;
    const debug = (globalThis as { __TRIMLOG?: boolean }).__TRIMLOG === true;
    for (let i = 0; i < 3; i++) {
      const room = this.roomPick?.id;
      if (room === undefined || this.disposed || this.lost) return;
      let s: FrameSample | null = null;
      if (!this.asyncCaptureFailed) {
        try {
          const pixels = await this.grow.withFullScale(() =>
            this.renderToPixels(w, h, () => {
              draw();
              this.prepareBatches(true);
              this.renderer.render(this.scene, this.perspective);
            }, () => undefined),
          );
          s = measurePixels(pixels, w, h);
        } catch (e) {
          this.asyncCaptureFailed = true;
          log.warn(`asynchronous capture unavailable, using canvas readback: ${errorMessage(e)}`);
          if (debug) console.warn(`[trim] async read-back failed: ${errorMessage(e)}`);
        }
      }
      if (!s) {
        // No asynchronous read-back on this backend (WebGL2): draw small into the canvas and read that back.
        s = this.grow.withFullScale(() =>
          this.withTemporarySize(w, h, () => {
            draw();
            this.prepareBatches(true);
            this.renderer.render(this.scene, this.perspective);
            return this.sampleView();
          }),
        );
        if (!s) return;
      }
      const cur = this.trimFor(room);
      const next = nextTrim(cur, { mean: s.mean, high: s.high ?? 0, low: s.low ?? 0 }, this.trimIntent());
      if (debug) console.warn(`[trim] async ${!this.asyncCaptureFailed} room ${room} pass ${i} mean ${s.mean.toFixed(0)} high ${(s.high ?? 0).toFixed(3)} trim ${cur.toFixed(2)} -> ${next.toFixed(2)}`);
      if (next === cur) return;
      this.roomTrim.set(room, next);
    }
  }

  private onTrimSample(s: FrameSample | null): void {
    const room = this.trimRoom;
    this.trimRoom = null;
    if (!s || s.high === undefined || room === null || this.disposed || this.roomPick?.id !== room) return;
    const cur = this.trimFor(room);
    const next = nextTrim(cur, { mean: s.mean, high: s.high, low: s.low ?? 0 }, this.trimIntent());
    if ((globalThis as { __TRIMLOG?: boolean }).__TRIMLOG) console.warn(`[trim] live room ${room} mean ${s.mean.toFixed(0)} high ${s.high.toFixed(3)} trim ${cur.toFixed(2)} -> ${next.toFixed(2)}`);
    if (next === cur) {
      this.trimQuiet++;
      return;
    }
    this.trimQuiet = 0;
    this.roomTrim.set(room, next);
    this.eyeClock = 1;
    this.needsDraw = true;
  }

  /** An asynchronous view sample is in flight. */
  private sampling = false;

  private sampleWorker: Worker | null = null;
  private sampleId = 0;

  /**
   * The same 16×16 read-back without waiting for the GPU on the main thread: `createImageBitmap` takes its snapshot of the
   * canvas in this task (so it is the frame just drawn) and a worker reads it (the synchronous `getImageData` stalls the
   * page for as long as the GPU needs to finish the frame: seconds while the first programs build).
   */
  private sampleViewAsync(forTrim = false): void {
    const src = this.renderer.domElement as HTMLCanvasElement;
    if (!(src.width > 0 && src.height > 0)) return;
    this.sampling = true;
    this.trimSampling = forTrim;
    try {
      if (!this.sampleWorker) {
        const w = gateWorker(new Worker(new URL('./view/frame-sample.worker.ts', import.meta.url), { type: 'module', name: 'aether-frame-sample' }), 'load');
        w.onmessage = (e: MessageEvent): void => {
          const d = e.data as { id?: number; sample?: FrameSample | null };
          if (d.id !== this.sampleId) return;
          this.sampling = false;
          const forTrim = this.trimSampling;
          this.trimSampling = false;
          if (forTrim) {
            this.onTrimSample(d.sample ?? null);
            return;
          }
          if (this.disposed || this.watchdog.finished || !d.sample) return;
          const action = this.watchdog.tick(now(), this.framesDrawn, d.sample, this.sync.batchPreparationPending > 0);
          if (action) this.onWatchdogAction(action);
        };
        w.onerror = (): void => {
          this.sampling = false;
          this.sampleWorker?.terminate();
          this.sampleWorker = null;
        };
        this.sampleWorker = w;
      }
      const id = ++this.sampleId;
      const w = this.sampleWorker;
      createImageBitmap(src)
        .then((bmp) => {
          if (this.disposed || !w) bmp.close();
          else w.postMessage({ id, bitmap: bmp }, [bmp]);
        })
        .catch(() => {
          this.sampling = false;
        });
    } catch {
      this.sampling = false;
    }
  }

  /** The drawn frame as a 16×16 read-back (null where the browser cannot give one). Same task as the draw. */
  private sampleView(): FrameSample | null {
    try {
      const src = this.renderer.domElement as HTMLCanvasElement;
      if (typeof document === 'undefined' || !(src.width > 0 && src.height > 0)) return null;
      if (!this.probe) {
        const c = document.createElement('canvas');
        c.width = 16;
        c.height = 16;
        this.probe = c.getContext('2d', { willReadFrequently: true });
        if (!this.probe) return null;
      }
      this.probe.drawImage(src, 0, 0, 16, 16);
      return measureFrame(this.probe.getImageData(0, 0, 16, 16).data);
    } catch {
      return null;
    }
  }

  private onWatchdogAction(a: WatchdogAction): void {
    this.noteWatch(`${a.reason}: ${a.step} (${a.message})`);
    log.warn(`black-screen watchdog (${a.reason}, step ${a.taken}): ${a.message}`);
    if (a.step !== 'exhausted') {
      // Already on the lowest tier: the first step changes nothing, so the next one is applied with it.
      const alreadyLow = a.step === 'low-tier' && this.renderTier === 'low';
      this.applyWatchdogStep(a.step);
      if (alreadyLow) this.applyWatchdogStep('no-effects');
    }
    this.emitWatch({ kind: a.step === 'exhausted' ? 'exhausted' : 'step', step: a.step, reason: a.reason, message: a.message });
  }

  private noteWatch(text: string): void {
    this.watchLog.push({ at: Math.round(now()), text });
    if (this.watchLog.length > 40) this.watchLog.shift();
  }

  private emitWatch(e: Omit<WatchdogEvent, 'diagnostics' | 'webgpu'>): void {
    try {
      this.onWatchdog?.({ ...e, webgpu: this.backend === 'webgpu', diagnostics: this.diagnostics() });
    } catch (err) {
      log.warn(`watchdog listener failed: ${errorMessage(err)}`);
    }
  }

  /** A shader failed to compile or a program failed to link: say so (the view may be black because of it). */
  private shaderFailed(text: string): void {
    if (this.disposed) return;
    this.noteWatch(`shader failure: ${text.slice(0, 200)}`);
    this.emitWatch({ kind: 'shader-error', step: null, reason: null, message: `A shader failed to build on this GPU (${text.slice(0, 160)}). Parts of the scene may be missing or black.` });
  }

  /** Apply one step of the watchdog's ladder (each includes the ones before). */
  private applyWatchdogStep(step: (typeof WATCHDOG_STEPS)[number]): void {
    if (step === 'low-tier') this.lowestTier();
    else if (step === 'no-effects') this.noEffects();
    else if (step === 'simple-materials') this.plainMaterials(true);
    else this.minimalDraw(true);
  }

  private lowestTier(): void {
    this.setRenderTier('low');
  }

  private noEffects(): void {
    this.lowestTier();
    this.governor.level = PERFORMANCE_STEPS.length;
    this.cuts = cutsAt(PERFORMANCE_STEPS.length);
    this.fx.vfx.emissionScale = this.cuts.effects;
    this.watchPostOff = true;
    this.postFailed = true;
    this.syncInteriorLight();
    this.applyQuality(this.qualityPlan.quality);
  }

  private plainMaterials(on: boolean): void {
    this.noEffects();
    this.simple = on;
    this.scene.overrideMaterial = on ? new MeshBasicNodeMaterial({ color: 0xb4b8c0 }) : null;
    this.needsDraw = true;
  }

  private minimalDraw(on: boolean): void {
    this.plainMaterials(true);
    this.minimal = on;
    this.renderer.shadowMap.enabled = !on && this.env.sun.castShadow;
    this.env.sun.castShadow = !on && this.env.sun.castShadow;
    this.setPixelRatioCap(on ? 0.5 : Number.POSITIVE_INFINITY);
  }

  /**
   * Safe mode: the lowest tier, no post effects, no baked room light, simple sun shadows, particles reduced. A manual
   * switch for a machine that struggles; the watchdog goes further when the view is blank. Turning it off returns to the
   * automatic tier and the full set of effects.
   */
  setSafeMode(on: boolean): void {
    if (on === this.safe && !this.simple && !this.minimal) return;
    this.safe = on;
    if (on) {
      this.noEffects();
      this.noteWatch('safe mode on');
    } else {
      this.simple = false;
      this.minimal = false;
      this.scene.overrideMaterial = null;
      this.renderer.shadowMap.enabled = true;
      this.setPixelRatioCap(Number.POSITIVE_INFINITY);
      this.watchPostOff = false;
      this.postFailed = false;
      this.governor.level = 0;
      this.cuts = cutsAt(0);
      this.fx.vfx.emissionScale = 1;
      this.syncInteriorLight();
      this.setRenderTier('auto');
      this.noteWatch('safe mode off');
    }
    this.needsDraw = true;
  }

  /** Safe mode is on (set by the user or at start). */
  get safeMode(): boolean {
    return this.safe;
  }

  /** What the watchdog has done so far (empty: nothing was wrong). */
  get watchdogSteps(): readonly string[] {
    return this.watchLog.map((l) => l.text);
  }

  /** The last read-back of the viewport the watchdog took (null: none yet). */
  get lastViewSample(): Readonly<FrameSample> | null {
    return this.watchdog.last;
  }

  /**
   * A plain-text report of this renderer for a bug report: backend decision and its events, GPU and its limits,
   * hardware, tier and ladder, frames and timings, what the watchdog did, and the GPU-related console lines.
   */
  diagnostics(): string {
    const out: string[] = [];
    const add = (k: string, v: unknown): void => void out.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    out.push('Aether graphics diagnostics');
    add('time', new Date().toISOString());
    if (typeof navigator !== 'undefined') add('userAgent', navigator.userAgent);
    add('hardware', { ...this.hardware, dpr: typeof window === 'undefined' ? 1 : window.devicePixelRatio });
    add('backend', { active: this.backend, report: this.gpu.report });
    add('gpu', { description: this.gpu.description, tier: this.gpu.tier });
    try {
      const gl = (this.renderer as unknown as { backend?: { gl?: WebGL2RenderingContext } }).backend?.gl;
      if (gl && typeof gl.getParameter === 'function') {
        const ext = gl.getSupportedExtensions() ?? [];
        add('webgl', { version: gl.getParameter(gl.VERSION), maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE), parallelCompile: ext.includes('KHR_parallel_shader_compile'), floatTargets: ext.includes('EXT_color_buffer_float'), halfFloatTargets: ext.includes('EXT_color_buffer_half_float'), anisotropy: ext.includes('EXT_texture_filter_anisotropic'), contextLost: gl.isContextLost() });
      }
    } catch {
      /* the backend object differs by version */
    }
    add('tier', { in_effect: this.renderTier, auto: this.autoRenderTier, ladder: this.governor.level, safeMode: this.safe, plainMaterials: this.simple, minimal: this.minimal, postOffByWatchdog: this.watchPostOff });
    add('canvas', { width: this.domElement.width, height: this.domElement.height, pixelRatio: this.renderer.getPixelRatio(), adaptiveScale: this.adaptive.scale });
    const st = this.stats();
    add('frames', { drawn: this.framesDrawn, fps: st.fps, frameMs: st.frameMs, drawCalls: st.drawCalls, triangles: st.triangles, textures: st.textures, geometries: st.geometries });
    add('presentation', this.progressiveFrames > 0 ? `progressive: ${this.progressiveFrames} frames shown while shaders were still preparing (last: ${this.progressiveNote})` : `complete frames only (programs ${this.programs.pending}, preparation ${this.preparation.pending})`);
    add('load', { shaderWarmupMs: Math.round(this.shaderWarmupMs), warming: this.warming, lost: this.lost });
    add('viewSample', this.watchdog.last ?? 'none taken');
    add('watchdog', { healthy: this.watchdog.healthy, stepsTaken: this.watchdog.stepsTaken });
    if (this.watchLog.length > 0) {
      out.push('watchdog log:');
      for (const l of this.watchLog) out.push(`  +${(l.at / 1000).toFixed(1)}s ${l.text}`);
    }
    const slow = textureWork.slowest;
    if (slow.length > 0) add('slowest texture jobs', slow);
    if (this.gpuLog.lines.length > 0) {
      out.push('GPU console lines:');
      for (const l of this.gpuLog.lines) out.push(`  [${l.level}] ${l.text}`);
    }
    return out.join('\n');
  }

  /**
   * Choose the interactive render tier (`low`, `medium`, `high`, `ultra`) or `'auto'` to follow the
   * GPU budget. Takes effect immediately; stills ignore it (they always run the ultra chain). Returns
   * the tier now in effect.
   */
  setRenderTier(tier: RenderTier | 'auto'): RenderTier {
    const changed = tier !== this.tierChoice;
    this.tierChoice = tier;
    this.governor.enabled = tier === 'auto';
    if (tier !== 'auto' && this.governor.level > 0) {
      // An explicit choice is honoured in full: whatever the ladder gave up comes back.
      this.governor.level = 0;
      this.cuts = cutsAt(0);
      this.fx.vfx.emissionScale = 1;
      this.syncInteriorLight();
    }
    this.governor.reset();
    this.adaptiveTier.reset();
    this.applyQuality(this.qualityPlan.quality);
    // A proper transition: the view keeps its last complete picture while the new tier's programs link (rebuildSince), the
    // baked light gets another look, and the host shows "Applying <tier> quality…" until all of it is done.
    if (changed && this.framesDrawn > 0) {
      this.transition.begin(this.qualityPlan.tier, now());
      log.info(`quality: applying the ${this.qualityPlan.tier} tier (${tier === 'auto' ? 'automatic' : 'chosen'})`);
    }
    return this.qualityPlan.tier;
  }

  /**
   * The tier change under way (null: none): the tier being applied and what is still rebuilding (`programs`: the new tier's
   * shaders and post chain, the view holding its last complete picture; `light`: the baked light being decided). Always ends,
   * at the latest after `TRANSITION_MAX_MS`.
   */
  get qualityTransition(): TransitionState | null {
    return this.disposed || this.lost ? null : this.transition.state;
  }

  /** Why the automatic tier is what it is ("Firefox cautious start", "stepped down: 18 fps"); null when a tier was chosen. */
  get autoTierReason(): string | null {
    if (this.tierChoice !== 'auto') return null;
    const base = this.autoTierBase();
    return autoTierReason({
      gpu: this.gpu.tier,
      tier: this.qualityPlan.tier,
      base: autoTier(this.gpu.tier, this.budget),
      lowMemory: this.lowMemory,
      hardware: this.hardware,
      start: this.ladderStart,
      level: this.governor.level,
      stepFps: this.governor.stepFps,
      probed: this.adaptiveTier.resolve(base) !== base,
    });
  }

  /** Report this frame's rebuild work to the tier transition. */
  private trackTransition(): void {
    if (this.transition.state === null) return;
    const programs = this.rebuildSince > 0 || this.rewarming || this.rewarmAgain;
    // The light volume and the lightmap's decision, not a running lightmap bake (its own pill shows progress and a cancel).
    const light = this.lightVolume.baking || this.lightmap.deciding || this.lightmap.status.state === 'waiting';
    if (this.transition.update({ programs, light }, now()) && this.transition.state === null) {
      log.info(`quality: the ${this.qualityPlan.tier} tier is in effect${this.transition.timedOut > 0 ? ` (${this.transition.timedOut} transition(s) ran into the bound)` : ''}`);
    }
  }

  /** The tier chosen (`auto`: the GPU budget and the governor decide). */
  get renderTierChoice(): RenderTier | 'auto' {
    return this.tierChoice;
  }

  /**
   * A fixed film clock for an offline render (see `view/fixed-clock.ts`): the compositing layer's clock and the node
   * frame's `time` (foliage sway, animated materials) read `seconds` instead of the wall clock, and the node frame's
   * delta is `dt`. Null gives the wall clock back (the node frame's time carries on from the film's).
   */
  setFixedClock(seconds: number | null, dt = 0): void {
    setFilmClock(seconds);
    type Frame = { update: () => void; time: number; deltaTime: number; frameId: number; lastTime?: number };
    const frame = (this.renderer as unknown as { _nodes?: { nodeFrame?: Frame } })._nodes?.nodeFrame;
    if (!frame || typeof frame.update !== 'function') return;
    const own = Object.hasOwn(frame, 'update');
    if (seconds === null) {
      if (own) delete (frame as Partial<Frame>).update;
      frame.lastTime = undefined;
      return;
    }
    const t = seconds;
    frame.update = function (this: Frame): void {
      this.frameId++;
      this.deltaTime = dt;
      this.time = t;
    };
    frame.time = t;
    frame.deltaTime = dt;
  }

  /** The tier in effect (stills report `ultra`). */
  get renderTier(): RenderTier {
    return this.qualityPlan.tier;
  }

  /** The tier the GPU budget picks by itself. */
  get autoRenderTier(): RenderTier {
    return this.autoTierNow();
  }

  /** The GPU budget's tier, lowered for weak hardware and for what the performance ladder has given up. */
  private autoTierNow(): RenderTier {
    return capTier(this.adaptiveTier.resolve(this.autoTierBase()), this.cuts.tierCap);
  }

  /**
   * The tier the automatic choice builds the materials for: the ladder's cap does not lower it (a step links nothing),
   * except on Firefox's cautious start, whose point is the lightest programs.
   */
  private autoProgramTier(): RenderTier {
    return this.ladderStart === 'gecko' ? this.autoTierNow() : this.adaptiveTier.resolve(this.autoTierBase());
  }

  private autoTierBase(): RenderTier {
    return capTier(autoTier(this.gpu.tier, this.budget), hardwareTierCap(this.hardware, this.gpu.tier));
  }

  /** The render budget of the GPU class, with a pixel ratio of 1 on weak hardware. */
  private budgetFor(lowMemory: boolean): RenderBudget {
    const b = renderBudget(this.gpu.tier, lowMemory);
    return weakHardware(this.hardware) && b.pixelRatioCap > WEAK_PIXEL_RATIO ? { ...b, pixelRatioCap: WEAK_PIXEL_RATIO } : b;
  }

  /** Steps the performance ladder has taken so far (0: nothing given up). */
  get performanceLevel(): number {
    return this.governor.level;
  }

  /** Whether giving up `step` now would change anything (a step that would not is skipped, not waited for). */
  private stepUseful(step: (typeof PERFORMANCE_STEPS)[number]): boolean {
    switch (step) {
      case 'light-volume':
        return this.lightVolume.active;
      case 'cascades':
        return this.env.sunCascades !== null;
      case 'post-medium':
        return this.qualityPlan.tier === 'high' || this.qualityPlan.tier === 'ultra';
      case 'post-off':
        return this.qualityPlan.tier !== 'low';
      case 'effects':
        return true;
    }
  }

  /**
   * Firefox on WebGL2 starts on the light end of the ladder (no baked room light, one shadow map, the lowest tier: no
   * bloom chain) and the governor climbs while frames stay comfortably fast. Clears the targets the water samples.
   */
  private startCautiously(): void {
    if (!this.geckoSafe) return;
    primeTarget(this.renderer as unknown as Parameters<typeof primeTarget>[0], this.materials.backdrop.target);
    primeTarget(this.renderer as unknown as Parameters<typeof primeTarget>[0], this.materials.mirror.mirror.target);
    // A discrete GPU starts on medium at the lowest (an RTX 3050 on Firefox started on low and stayed there), or at full
    // quality when it opens a cooked package with baked light (see geckoStartLevel).
    const level = geckoStartLevel(this.gpu.tier, { cookedLight: this.cookedLight && this.bakedLightRole === 'viewer' });
    if (level === 0) {
      // Nothing given up: the ladder starts as on any other browser (the driver workarounds above stay), and steps down
      // only when frames really are slow.
      log.info(`performance: full-quality start (Firefox on WebGL2, ${this.gpu.tier} GPU, cooked baked light)`);
      return;
    }
    // On a discrete GPU the start is a guess, not a measurement: the climb back is quick there.
    this.governor.start(level, this.gpu.tier === 'discrete');
    this.ladderStart = 'gecko';
    this.cuts = cutsAt(level);
    this.fx.vfx.emissionScale = this.cuts.effects;
    this.syncInteriorLight();
    this.applyQuality(this.qualityPlan.quality);
    log.info(`performance: cautious start at level ${level} (Firefox on WebGL2, ${this.gpu.tier} GPU), climbs while frames are fast`);
  }

  /**
   * A heavy world on a weak GPU starts on the light end of the ladder (see `startLevel`): the low tier's cost with the
   * automatic tier's programs, so neither the start nor the climb links anything; the governor climbs while frames are
   * fast. Automatic tier only.
   */
  private startForWeight(entities = this.sync.entityCount): void {
    if (this.tierChoice !== 'auto' || !this.governor.enabled || this.safe || this.qualityPlan.quality !== 'realtime') return;
    const level = startLevel(this.gpu.tier, { entities: Math.max(entities, this.sync.entityCount), triangles: this.sync.sceneTriangles() });
    if (level <= this.governor.level) return;
    this.governor.start(level);
    this.ladderStart = 'heavy';
    this.cuts = cutsAt(level);
    this.fx.vfx.emissionScale = this.cuts.effects;
    this.syncInteriorLight();
    this.applyQuality(this.qualityPlan.quality);
    log.info(`performance: heavy world on a ${this.gpu.tier} GPU, starts at level ${level} (tier ${this.qualityPlan.tier}), climbs while frames are fast`);
  }

  /** Apply the cuts of the ladder's current level (the governor moved one step: {@link PerformanceGovernor.lastMove}). */
  /**
   * Hold the quality ladder and the automatic tier still (resolution scaling still adapts). For an active game: a tier
   * or ladder step rebuilds every lit material and the post chain. The view then keeps its last complete picture until
   * the new one is ready (see `rebuildSince`), which takes seconds on an integrated GPU: a picture standing still while
   * the player moves is a freeze in a game.
   */
  holdQuality(on: boolean): void {
    this.qualityHeld = on;
  }

  private applyPerformance(): void {
    const up = this.governor.lastMove < 0;
    if (!up) while (this.governor.level < PERFORMANCE_STEPS.length && !this.stepUseful(PERFORMANCE_STEPS[this.governor.level - 1] as (typeof PERFORMANCE_STEPS)[number])) this.governor.level++;
    const level = this.governor.level;
    this.cuts = cutsAt(level);
    this.fx.vfx.emissionScale = this.cuts.effects;
    this.syncInteriorLight();
    this.applyQuality(this.qualityPlan.quality);
    if (up) log.info(`performance: gave back ${PERFORMANCE_STEPS[level] ?? 'nothing'} (level ${level}, tier ${this.qualityPlan.tier})`);
    else log.info(`performance: gave up ${PERFORMANCE_STEPS[level - 1] ?? 'nothing'} (level ${level})`);
    this.onPerformanceStep?.(level, up ? '' : (PERFORMANCE_STEPS[level - 1] ?? ''), up);
  }

  /**
   * Set the user's effect toggles, replacing the previous set: a key mapped to true forces the effect
   * on, false forces it off, a missing key follows the tier. Takes effect on the next frame (the
   * pipeline is rebuilt when the effect set changes). Effects that failed on this device stay off.
   */
  setEffects(overrides: EffectOverrides): void {
    const next: EffectOverrides = {};
    for (const k of Object.keys(overrides) as (keyof PostEffects)[]) {
      const v = overrides[k];
      if (typeof v === 'boolean' && Object.hasOwn(effectsOf('ultra'), k)) next[k] = v;
    }
    this.effectOverrides = next;
    this.applyQuality(this.qualityPlan.quality);
  }

  /** Names of the effects the current tier, toggles and device failures ask for (what the chain converges to). */
  get intendedEffects(): string[] {
    const e = this.wantedEffects();
    return e ? (Object.keys(e) as (keyof PostEffects)[]).filter((k) => e[k] && k !== 'composite') : [];
  }

  /** The effects currently running (all false when drawing directly). */
  get activeEffects(): Readonly<PostEffects> {
    return this.post?.effects ?? resolveEffects({ composite: false, ao: false, gi: false, taa: false, contact: false, ssr: false, shafts: false, halation: false, aberration: false, grain: false, dof: false });
  }

  /** Effects that failed on this device (and were dropped from the chain). */
  get failedEffectNames(): readonly string[] {
    return [...this.failedEffects];
  }

  /** Pick a colour-grade preset (null: follow the sky). Unknown ids are ignored. */
  setGradePreset(id: GradePresetId | null): void {
    if (id !== null && !isGradePresetId(id)) return;
    this.gradeId = id;
    this.applyLook();
    this.needsDraw = true;
  }

  private lookTweak = { contrast: 1, saturation: 1, exposureEv: 0, temperature: 0 };

  /** Look development: scale the grade's contrast and saturation, add stops of exposure and white-balance warmth (all neutral by default). */
  setLookTweak(t: { contrast?: number; saturation?: number; exposureEv?: number; temperature?: number }): void {
    const fin = (v: number | undefined, d: number): number => (v !== undefined && Number.isFinite(v) ? v : d);
    this.lookTweak = { contrast: fin(t.contrast, 1), saturation: fin(t.saturation, 1), exposureEv: fin(t.exposureEv, 0), temperature: fin(t.temperature, 0) };
    this.applyLook();
    this.needsDraw = true;
  }

  /** The shot grade a cinematic set (null: the world's defaults). */
  private shotGrade: ShotGrade | null = null;
  /** The compositing state last applied. */
  private satsuei: SatsueiState = resolveSatsuei(null, null);

  /**
   * A per-shot grade over the world's look (a cinematic calls it every frame; null: back to the world's defaults). Uniforms
   * only: exposure, white balance, saturation and contrast, the bloom and the compositing layer of a painted world (its
   * programs are built at load whenever the look is anime), the vignette, the letterbox, and the emission of the world's
   * practical lights. Never builds or links a program.
   */
  setShotGrade(g: ShotGrade | null): void {
    this.shotGrade = g ? { ...g } : null;
    this.applyLook();
    this.applyPracticals();
    this.needsDraw = true;
  }

  /** Direction toward the sun of the compositing layer: the world's painted sun (`look.satsuei.sunDirection`), else the sun light. */
  private satsueiSun(): readonly [number, number, number] | null {
    const d = this.docLook?.satsuei?.sunDirection;
    if (d) return d;
    const p = this.env.sun.position;
    const t = this.env.sun.target.position;
    return [p.x - t.x, p.y - t.y, p.z - t.z];
  }

  /** Emissive model materials (lamps, windows, lanterns) and their authored strength, gathered once per set of models. */
  private practicals: Array<{ m: { emissiveIntensity: number }; base: number }> = [];
  private practicalsKey = -1;
  private practicalsScale = 1;

  /** Scale the practicals' emission to the shot grade's `practicals` (as authored without one). */
  private applyPracticals(): void {
    const want = this.shotGrade?.practicals;
    const scale = want !== undefined && Number.isFinite(want) ? Math.max(0, Math.min(1, want)) : 1;
    // Models stream in after their entities: gather again at most every 1.5 s while the practicals are scaled.
    const key = Math.floor(now() / 1500);
    if (scale !== 1 && key !== this.practicalsKey) {
      this.practicalsKey = key;
      const known = new Map(this.practicals.map((e) => [e.m, e.base]));
      const seen = new Set<object>();
      const list: Array<{ m: { emissiveIntensity: number }; base: number }> = [];
      this.sync.root.traverse((o) => {
        const mats = (o as { material?: unknown }).material;
        if (!mats) return;
        for (const m of (Array.isArray(mats) ? mats : [mats]) as Array<{ emissive?: { isColor?: boolean; r: number; g: number; b: number }; emissiveIntensity?: number; name?: string }>) {
          if (seen.has(m) || !m.emissive?.isColor || typeof m.emissiveIntensity !== 'number') continue;
          seen.add(m);
          const lit = m.emissive.r + m.emissive.g + m.emissive.b > 0.05;
          if (!lit || !isPracticalMaterial(m.name ?? '')) continue;
          // A material already scaled keeps the strength it was authored with.
          const base = known.get(m as { emissiveIntensity: number }) ?? m.emissiveIntensity;
          if (base > 0) list.push({ m: m as { emissiveIntensity: number }, base });
        }
      });
      this.practicals = list;
      this.practicalsScale = Number.NaN;
    }
    if (scale === this.practicalsScale) return;
    this.practicalsScale = scale;
    for (const e of this.practicals) e.m.emissiveIntensity = e.base * scale;
  }

  /** The colour-grade preset in effect. */
  get gradePreset(): GradePresetId {
    return this.look.id;
  }

  /**
   * Apply the colour look: the preset's tone curve (AgX and friends — the classic ACES curve while no
   * post pass runs, so the direct low tier looks as it always did), exposure, grade and bloom.
   */
  private applyLook(): void {
    const sky = this.env.skyState;
    const anime = this.animeStyle;
    const id = this.gradeId ?? (anime ? 'anime' : presetFor({ elevation: sky.elevation, moon: sky.moon, sunGlowStrength: sky.sunGlowStrength, preset: sky.preset }));
    const base = GRADE_PRESETS[id];
    // A grade carried by the document (a photo's white balance and tone) replaces the preset's own fields.
    const g = this.docGrade;
    const preset: GradePreset = g
      ? { ...base, ...(g.temperature !== undefined ? { temperature: within(g.temperature, -GRADE_TEMPERATURE_MAX, GRADE_TEMPERATURE_MAX, base.temperature) } : {}), ...(g.tint !== undefined ? { tint: within(g.tint, -GRADE_TINT_MAX, GRADE_TINT_MAX, base.tint) } : {}), ...(g.saturation !== undefined ? { saturation: g.saturation } : {}), ...(g.contrast !== undefined ? { contrast: g.contrast } : {}), ...(g.exposureEv !== undefined ? { exposureEv: base.exposureEv + g.exposureEv } : {}) }
      : base;
    this.look = preset;
    const shot = anime ? resolveSatsuei(this.docLook?.satsuei, this.shotGrade, { lowTier: this.qualityPlan.tier === 'low', tiled: this.vignetteOff }) : null;
    this.satsuei = shot ?? this.satsuei;
    const lt = this.lookTweak;
    // A painted world's shot grade adds to the look-development tweak (stops and warmth add, saturation and contrast multiply).
    const tw = shot ? { contrast: lt.contrast * shot.contrast, saturation: lt.saturation * shot.saturation, exposureEv: lt.exposureEv + shot.exposureEv, temperature: lt.temperature + shot.temperature } : lt;
    // Look development: multipliers on the preset (neutral by default).
    const shown: GradePreset = tw.contrast === 1 && tw.saturation === 1 && tw.exposureEv === 0 && tw.temperature === 0 ? preset : { ...preset, contrast: preset.contrast * tw.contrast, saturation: preset.saturation * tw.saturation, exposureEv: preset.exposureEv + tw.exposureEv, temperature: preset.temperature + tw.temperature };
    const post = this.post;
    // AgX takes the preset's look through the post chain's own curve when it is installed (see `gpu/agx-look.ts`).
    // A painted (anime) world keeps its palette on every tier, the direct low tier included.
    this.renderer.toneMapping = preset.tone === 'linear' ? LinearToneMapping : post ? (preset.tone === 'agx' ? (post.agxToneMapping ?? AgXToneMapping) : preset.tone === 'neutral' ? NeutralToneMapping : ACESFilmicToneMapping) : ACESFilmicToneMapping;
    const eye = adaptedLook(this.eyeFactor);
    // A baked light volume occludes the image light itself and tells the exposure how dark the spot is.
    const volume = this.lightVolume.ready;
    this.env.setEnvScale(volume ? 1 : eye.envScale);
    // Outside the room's light the sky and the scenery take back part of the eye's interior exposure (a window shows a sky, not white).
    this.env.setExteriorScale(volume ? 2 ** (-EnvironmentRig.EXTERIOR_COMPENSATION * Math.max(0, this.eyeEv)) : 1);
    this.env.setInteriorFill(this.eyeFactor);
    // A painted world is shown at the exposure its author set: no sky preset factor, no eye adaptation.
    this.renderer.toneMappingExposure = anime ? this.docExposure * 2 ** shown.exposureEv : volume ? toneExposure(this.env.exposure, this.eyeEv + this.trimNow) : this.env.exposure * eye.exposure;
    if (post) {
      // Inside a lit building the grade warms a little, as an interior photographer balances it (not for a document grade).
      // Most of the room light's own colour cast (a wood floor's bounce, warm lamps) is balanced out first.
      // A world whose look sets its own interior warmth keeps it even with a document grade (the reviewer chose both).
      const look = this.docLook;
      const adapted = Math.max(0, Math.min(1, this.eyeEv / 1.5));
      const warm = volume && (!g || look?.interiorWarmth !== undefined) ? (look?.interiorWarmth ?? INTERIOR_WARMTH) * adapted + this.eyeBalance * (look?.interiorBalance ?? INTERIOR_BALANCE) : 0;
      const grade = anime ? gradeWithPreset(NEUTRAL_GRADE, shown) : gradeWithPreset(gradeFor(sky), warm !== 0 ? { ...shown, temperature: shown.temperature + warm } : shown);
      // The eye's exposure is in the renderer's tone mapping (which the post output applies too): the grade keeps only the preset's.
      post.setGrade(grade);
      post.setBloom(this.env.bloom * preset.bloom * (shot?.bloom ?? 1));
      if (!this.vignetteOff) post.setVignette(this.vignetteStrength());
      if (shot) post.setSatsuei(shot);
    }
  }

  /** The world asks for the painted (anime) presentation (`environment.look.style`). */
  private get animeStyle(): boolean {
    return this.docLook?.style === 'anime';
  }

  /** Edge darkening of the picture: a painted world's shot grade, the world's `look.vignette`, else the renderer's default. */
  private vignetteStrength(): number {
    return (this.animeStyle ? this.satsuei.vignette : null) ?? this.docLook?.vignette ?? VIGNETTE_STRENGTH;
  }

  /** Smoothed interior factor of the eye (0 outdoors, 1 under a ceiling), see `view/eye-adapt.ts`. */
  private eyeFactor = 0;
  /** Smoothed exposure boost (stops) asked for by the light volume at the eye. */
  private eyeEv = 0;
  /** Smoothed white-balance shift (grade temperature) for the colour of the light at the eye. */
  private eyeBalance = 0;
  /** Exposure trim (stops) learned per room from the picture at rest, the room it is learned for, and the value now shown. */
  private readonly roomTrim = new Map<string, number>();
  /**
   * The trim of a room: its own once learned; until then the mean of the rooms already learned in this scene. The
   * prediction's error is much the same from room to room of one building (its paint, its lightmap), so a room seen for
   * the first time starts near its right exposure instead of opening washed or crushed and easing over seconds.
   */
  private trimFor(room: string): number {
    const own = this.roomTrim.get(room);
    if (own !== undefined) return own;
    if (this.roomTrim.size === 0) return 0;
    let sum = 0;
    for (const v of this.roomTrim.values()) sum += v;
    return sum / this.roomTrim.size;
  }
  private trimNow = 0;
  private trimAt = 0;
  private trimStillAt = 0;
  /** Read-backs in a row that left the trim as it was. */
  private trimQuiet = 0;
  private readonly trimPose: number[] = new Array<number>(16).fill(0);
  /** An exposure read-back is in flight (its answer goes to the trim, not to the watchdog). */
  private trimSampling = false;
  /** The sun's shadow map is fitted to the building the eye stands in. */
  private shadowInside = false;
  /** Eye position at the last adaptation tick. */
  private readonly lastEye = new Vector3();
  /** Luminance of the open-site ambient and sun the last bake used (the volume's exposure reference). */
  private volumeOutdoor = { ambient: 1, sun: 3 };
  private ceilings: CeilingBox[] | null = null;
  private eyeClock = 0;
  /** The rooms of the buildings and the light measured for each, once per volume (null until asked for, dropped with the volume). */
  private roomLights: { boxes: RoomBox[]; lights: Map<string, RoomLight> } | null = null;
  private readonly roomSelect = new RoomSelector();
  /** When the rooms were last looked for and not found (a rescan waits a second). */
  private roomScanAt = -1e9;
  private roomRetries = 0;
  private roomPick: { id: string; weight: number; subject: boolean } | null = null;

  /** Drop the cached ceilings (the building changed). */
  private invalidateCeilings(): void {
    this.ceilings = null;
    this.roomLights = null;
    this.roomTrim.clear();
    this.roomScanAt = -1e9;
    this.roomRetries = 0;
  }

  /**
   * The rooms (floors with the ceiling over them) and the light of each, measured over the room's plan in the light volume.
   * Computed once per volume and per building change, so the exposure of a room is one number however the camera moves.
   */
  private ensureRoomLights(): { boxes: RoomBox[]; lights: Map<string, RoomLight> } {
    if (this.roomLights) return this.roomLights;
    const now = performance.now();
    if (now - this.roomScanAt < 1000) return { boxes: [], lights: new Map() };
    this.roomScanAt = now;
    const boxes: RoomBox[] = [];
    const lights = new Map<string, RoomLight>();
    if (this.archView.active) {
      const ceil: CeilingBox[] = this.ceilings ?? [];
      const box = new Box3();
      this.grow.withFullScale(() => {
        this.sync.forEachNode((node) => {
          const a = node.entity.arch;
          if (a?.role !== 'room' || a.kind === 'terrace' || node.entity.template) return;
          box.setFromObject(node.object);
          if (box.isEmpty() || box.max.x - box.min.x < 0.8 || box.max.z - box.min.z < 0.8) return;
          const floorY = box.max.y;
          const cx = (box.min.x + box.max.x) / 2;
          const cz = (box.min.z + box.max.z) / 2;
          // The lowest ceiling over the room's centre that is above head height; none: a room open to the sky is no room.
          let ceilY = Number.POSITIVE_INFINITY;
          for (const c of ceil) {
            if (cx < c.minX || cx > c.maxX || cz < c.minZ || cz > c.maxZ) continue;
            if (c.y > floorY + 1.8 && c.y < ceilY) ceilY = c.y;
          }
          if (!Number.isFinite(ceilY)) return;
          boxes.push({ id: node.id, minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z, floorY, ceilY });
        });
      });
    }
    for (const r of boxes) {
      const pts: PointLight[] = [];
      for (const q of roomSamplePoints(r)) {
        const s = this.lightVolume.eyeSample(q[0], q[1], q[2]);
        if (s) pts.push(s);
      }
      const light = roomLight(pts, this.volumeOutdoor);
      if (light) lights.set(r.id, light);
    }
    // A building that is not indexed yet (no ceilings seen) is asked again at the next tick instead of being remembered empty.
    const found = { boxes, lights };
    if (boxes.length > 0) this.roomLights = found;
    else if (this.archView.active) {
      this.ceilings = null;
      // Nothing draws while the scene is still, so the next look for the rooms is asked for (a few times, then it is left).
      if (this.roomRetries++ < 4) {
        setTimeout(() => {
          if (this.disposed) return;
          this.eyeClock = 1;
          this.needsDraw = true;
        }, 1100);
      }
    }
    return found;
  }

  /** Diagnostics: the exposure the eye has settled on and the rooms it comes from. */
  get eyeExposure(): { ev: number; trim: number; ceilings: number; retries: number; room: string | null; weight: number; subject: boolean; rooms: Array<{ id: string; name: string | null; ev: number; raw: number; used: number; trimmed: number; box: RoomBox }> } {
    const rooms = this.roomLights ? [...this.roomLights.lights].map(([id, l]) => ({ id, name: this.sync.node(id)?.entity.arch?.name ?? null, ev: l.ev, raw: l.raw, used: l.used, trimmed: l.trimmed, box: this.roomLights?.boxes.find((b) => b.id === id) as RoomBox })) : [];
    return { ev: this.eyeEv, trim: this.trimNow, ceilings: this.ceilings?.length ?? -1, retries: this.roomRetries, room: this.roomPick?.id ?? null, weight: this.roomPick?.weight ?? 0, subject: this.roomPick?.subject ?? false, rooms };
  }

  /**
   * A still from an explicit pose is exposed for the room that pose stands in, not for wherever the live camera happens to be (a
   * review or a photo compare drawn from eye height inside a building while the editor camera orbits outside came out black).
   * The live eye is moved to the pose for one adaptation step, which snaps (it counts as a cut), and put back.
   */
  private adaptEyeToPose(pose: { pos: readonly number[]; target: readonly number[] } | undefined): void {
    if (!pose || !pose.pos.every(Number.isFinite) || !pose.target.every(Number.isFinite) || !this.lightVolume.ready) return;
    const cam = this.perspective;
    const savedPos = cam.position.clone();
    const savedQuat = cam.quaternion.clone();
    try {
      cam.position.set(pose.pos[0] as number, pose.pos[1] as number, pose.pos[2] as number);
      cam.lookAt(pose.target[0] as number, pose.target[1] as number, pose.target[2] as number);
      cam.updateMatrixWorld(true);
      this.snapEye();
    } finally {
      cam.position.copy(savedPos);
      cam.quaternion.copy(savedQuat);
      cam.updateMatrixWorld(true);
      this.eyeClock = 1;
    }
  }

  /**
   * The trim for the room a still's pose stands in: up to three small stills of the pose itself, drawn with the real chain,
   * each moving the room's trim one step toward the lighting intent (the exposure the author set only biases it).
   */
  private async settleStillTrim(opts: StillOptions, open: (w: number, h: number, vignette: boolean) => CaptureSession): Promise<void> {
    if (!this.lightVolume.ready || (globalThis as { __NOTRIM?: boolean }).__NOTRIM || !opts.pose) return;
    const debug = (globalThis as { __TRIMLOG?: boolean }).__TRIMLOG === true;
    const w = 192;
    const h = Math.max(64, Math.round((w * opts.height) / Math.max(1, opts.width)));
    for (let i = -1; i < 3; i++) {
      this.adaptEyeToPose(opts.pose);
      const room = this.roomPick?.id;
      if (room === undefined || this.disposed || this.lost) return;
      let tiny: StillImage;
      try {
        tiny = await captureStill(open, { width: w, height: h, pose: opts.pose, frames: 1, vignetteStrength: opts.vignetteStrength ?? 0 });
      } catch {
        return;
      }
      // The first small still of a pose is a warm-up (the first frame of a session is not the converged picture): not read.
      if (i < 0) continue;
      const s = measurePixels(tiny.data, tiny.width, tiny.height);
      const cur = this.trimFor(room);
      const next = nextTrim(cur, { mean: s.mean, high: s.high ?? 0, low: s.low ?? 0 }, this.trimIntent());
      if (debug) console.warn(`[trim] still room ${room} pass ${i} mean ${s.mean.toFixed(0)} high ${(s.high ?? 0).toFixed(3)} trim ${cur.toFixed(2)} -> ${next.toFixed(2)}`);
      if (next === cur) return;
      this.roomTrim.set(room, next);
    }
  }

  /** The eye adapts to the camera where it stands now at once (a cut): a capture is exposed for its own view. */
  private snapEye(): void {
    if (!this.lightVolume.ready) return;
    this.lastEye.set(Number.POSITIVE_INFINITY, 0, 0);
    this.eyeClock = 1;
    this.adaptEye(0);
  }

  private adaptEye(dt: number): void {
    // Offline footage can pin the exposure for the whole shot (`__AETHER_CAPTURE.lockEye`): the eye stays where it is.
    if (this.captureActive && captureFlags().lockEye) return;
    this.eyeClock += dt;
    // The goals are read from the scene every 80 ms (or at once when something asked for it: `eyeClock` is set high); the
    // exposure itself eases toward them every frame (below), so a goal that moves in a step (a room's trim learned from the
    // picture, a new room) shows as a short ramp, not as one frame of a different brightness.
    if (this.eyeClock < 0.08) {
      this.easeEye(dt, 0);
      return;
    }
    const step = this.eyeClock;
    this.eyeClock = 0;
    if (this.ceilings === null) {
      const list: CeilingBox[] = [];
      if (this.archView.active) {
        const box = new Box3();
        this.grow.withFullScale(() => {
          this.sync.forEachNode((node) => {
            if (node.entity.arch?.role !== 'ceiling' || node.entity.template) return;
            box.setFromObject(node.object);
            if (!box.isEmpty()) list.push({ minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z, y: box.min.y });
          });
        });
      }
      this.ceilings = list;
    }
    const p = this.perspective.position;
    const target = this.ceilings.length === 0 ? 0 : interiorFactor(p.x, p.y, p.z, this.ceilings);
    const sample = this.lightVolume.ready ? this.lightVolume.eyeSample(p.x, p.y, p.z) : null;
    // The room the eye stands in (or looks at through a cutaway) sets the exposure from its own light, measured once
    // for the whole room (see `view/room-exposure.ts`): not from the point the camera happens to be at.
    const rooms = this.lightVolume.ready ? this.ensureRoomLights() : null;
    let targetEv = 0;
    let targetBalance = 0;
    this.roomPick = null;
    if (rooms && rooms.boxes.length > 0) {
      this.perspective.getWorldDirection(_dir);
      const pick = this.roomSelect.select(rooms.boxes, p.x, p.y, p.z, [_dir.x, _dir.y, _dir.z], looksInside(this.archView.value));
      let ev = 0;
      let bal = 0;
      let main: { id: string; weight: number } | null = null;
      for (const sh of pick.shares) {
        const light = rooms.lights.get(sh.room.id);
        if (!light) continue;
        ev += light.ev * sh.weight;
        bal += light.balance * sh.weight;
        main ??= { id: sh.room.id, weight: sh.weight };
      }
      if (main) {
        this.roomPick = { ...main, subject: pick.subject };
        targetEv = ev;
        targetBalance = bal * Math.max(0, Math.min(1, targetEv / 1.5));
      }
    }
    if (this.roomPick === null && sample) {
      // Outside every room (a hall without a floor of its own, a stair, the garden): the spot's own reading, in the room range.
      targetEv = Math.max(ROOM_MIN_EV, Math.min(ROOM_MAX_EV, volumeExposure(sample, this.volumeOutdoor)));
      // Balance only as far as the eye has adapted to the room (outdoors the sky sets the white).
      targetBalance = interiorBalance(sample) * Math.max(0, Math.min(1, targetEv / 1.5));
    }
    // Under a roof by the ceilings, or by the volume itself (little sky seen from the eye).
    const inside = this.lightVolume.ready && (target > 0.5 || (sample !== null && sample.vis < 0.3));
    if (inside !== this.shadowInside) {
      this.shadowInside = inside;
      this.boundsDirty = true;
      this.sinceRefit = REFIT_INTERVAL;
    }
    // A camera that jumped (a cut, a teleport, a capture pose) sees with adapted eyes at once.
    const jumped = this.lastEye.distanceToSquared(p) > 2.25;
    this.lastEye.copy(p);
    this.eyeGoal.trim = this.roomPick ? this.trimFor(this.roomPick.id) : 0;
    this.eyeGoal.factor = target;
    this.eyeGoal.ev = targetEv;
    this.eyeGoal.balance = targetBalance;
    if (jumped) this.eyeCut = true;
    this.easeEye(dt, step);
  }

  /** Where the eye's exposure is heading (see `adaptEye`), and whether the next ease takes it there at once (a cut). */
  private readonly eyeGoal = { factor: 0, ev: 0, balance: 0, trim: 0 };
  private eyeCut = false;

  /**
   * Move the eye's exposure toward its goals by `dt` seconds (frame-rate independent, time constant `ADAPT_SECONDS`; a long frame
   * counts for at most `EYE_EASE_MAX_DT`, so a hitch is not a jump). A call with no frame time (`dt` 0: a capture asking for the eye
   * at its pose) takes `stepOf` seconds instead, as the eye always did.
   */
  private easeEye(dt: number, stepOf: number): void {
    const g = this.eyeGoal;
    const cut = this.eyeCut;
    if (!cut && Math.abs(g.factor - this.eyeFactor) < 0.002 && Math.abs(g.ev - this.eyeEv) < 0.01 && Math.abs(g.balance - this.eyeBalance) < 0.005 && Math.abs(g.trim - this.trimNow) < 0.01) return;
    const k = dt > 0 ? Math.min(dt, EYE_EASE_MAX_DT) : Math.min(1, stepOf);
    this.eyeCut = false;
    this.trimNow = cut ? g.trim : adaptStep(this.trimNow, g.trim, k);
    this.eyeFactor = cut ? g.factor : adaptStep(this.eyeFactor, g.factor, k);
    this.eyeEv = cut ? g.ev : adaptStep(this.eyeEv, g.ev, k);
    this.eyeBalance = cut ? g.balance : adaptStep(this.eyeBalance, g.balance, k);
    this.applyLook();
    // Exposure changed, the casters did not: a new frame, the cached sun shadow map stays (`needsDraw` would redraw it,
    // every 80 ms while the eye adapts).
    this.frameInvalidation.change();
  }

  /** The render quality in effect. */
  get renderQuality(): RenderQuality {
    return this.qualityPlan.quality;
  }

  /** Studio quality can be used on this device and budget. */
  get studioQualityAvailable(): boolean {
    return !this.studioFailed && studioAvailable(this.budget);
  }

  /** Progress of the studio still refinement in [0, 1] (1 when idle or in realtime). */
  get refineProgress(): number {
    return this.refinement.progress;
  }

  /** Sun shadow map edge the current (or pending) post pipeline was built against. */
  private postShadowSize = 0;

  private applyQuality(quality: RenderQuality): RenderQuality {
    const before = this.qualityPlan.quality;
    this.shaftsUnavailable = false;
    this.restDeferred = false;
    this.motionFrameReady = false;
    const auto = this.tierChoice === 'auto';
    // The ladder's tier cap lowers what the frame costs, not the materials (see `QualityOptions.ladderCap`): a step down or
    // back up links nothing.
    this.qualityPlan = qualityPlan(quality, this.budget, this.gpu.tier === 'software', this.tierChoice === 'auto' ? this.autoProgramTier() : this.tierChoice, { split: auto && this.gpu.tier !== 'discrete', tierCap: auto ? this.cuts.tierCap : null, ladderCap: auto ? this.cuts.tierCap : null });
    // Programs are recorded into the set of the realtime tier they are built for (stills and path tracing are not pre-warmed).
    this.programCache?.setTier(this.qualityPlan.quality === 'realtime' ? this.qualityPlan.programTier : null);
    // An integrated GPU keeps the single cached sun map in the realtime view at every tier: cascades follow the camera and
    // draw their casters again on nearly every moving frame (an ultra hillside town: 1,700 draws and 9.7 M triangles a
    // frame against 250 and 2.2 M at medium on an Intel UHD). The other effects of the tier stay; stills keep cascades.
    // A heavy world on a discrete GPU too (2,700 draws a frame down a furnished street with three cascades on an RTX 3050).
    const heavyDiscrete = this.gpu.tier === 'discrete' && this.sync.entityCount >= HEAVY_WORLD.entities;
    if (this.qualityPlan.quality === 'realtime' && (this.gpu.tier === 'integrated' || this.gpu.tier === 'unknown' || heavyDiscrete) && (this.qualityPlan.shadowTier === 'high' || this.qualityPlan.shadowTier === 'ultra')) {
      this.qualityPlan = { ...this.qualityPlan, shadowTier: 'medium' };
    }
    // The same GPUs give up the opaque pre-pass while the view moves (a second draw of every object: 1,577 draws a
    // frame instead of 690 down a furnished street) and take it back at rest, as the split studio chain does: ambient
    // occlusion, reflections and the temporal resolve refine the still picture; motion keeps the composite and grade.
    // A discrete GPU does the same on a heavy world (a furnished street: 6 M triangles drawn twice a frame held an RTX 3050
    // at 81 ms in motion); light worlds keep the whole chain while moving.
    const lean = this.gpu.tier === 'integrated' || this.gpu.tier === 'unknown' || heavyDiscrete;
    if (this.qualityPlan.quality === 'realtime' && this.qualityPlan.moveEffects === null && lean && needsPrePass(this.qualityPlan.effects)) {
      const e = this.qualityPlan.effects;
      this.qualityPlan = { ...this.qualityPlan, moveEffects: { ...e, ao: false, gi: false, taa: false, contact: false, ssr: false, dof: false, ...((globalThis as { __AETHER_MOTION_SHAFTS?: boolean }).__AETHER_MOTION_SHAFTS === false ? { shafts: false } : {}) } };
    }
    const plan = this.qualityPlan;
    // What changes the material programs follows the tier they are built for (`programTier`); what only costs, the tier.
    // The high and ultra tiers (and stills) light and reflect with a photographed sky.
    this.env.setAutoHdri(plan.programTier === 'high' || plan.programTier === 'ultra');
    this.env.sky.setDetail(plan.programTier !== 'low');
    this.env.shadowMapCap = plan.shadowMapCap;
    this.env.sun.shadow.radius = plan.shadowRadius;
    this.voxelLayer?.setQuality(plan.programTier);
    this.syncSmallCasters();
    // The cheaper tiers merge drawers and doors while nobody uses them (a regroup on first use instead of a draw each).
    this.sync.setInteractiveMerges(plan.quality === 'realtime' && (plan.programTier === 'low' || plan.programTier === 'medium'));
    // The low tier lights with fewer local lights (a program rebuild, which a chosen change of tier makes anyway).
    this.sync.setLightBudget(forwardLightBudget(FORWARD_LIGHTS[this.gpu.tier], plan.programTier, plan.quality !== 'realtime'));
    // Each part of a character is a draw call in the shadow pass: fewer cast on the cheaper tiers.
    if (plan.tier === 'low') this.characters.setShadowLimits(3, 30);
    else if (plan.tier === 'medium') this.characters.setShadowLimits(10, 60);
    else this.characters.setShadowLimits(Number.POSITIVE_INFINITY);
    this.refinement.setFrames(plan.accumulateFrames);
    this.refinement.restart();
    this.adaptive.enabled = plan.adaptiveResolution && this.adaptiveWanted;
    if (!this.adaptive.enabled && this.adaptive.scale !== 1) this.adaptive.reset();
    // Supersampling is earned, not assumed: the ultra tier starts at the display's own resolution and adaptive resolution
    // climbs into the extra pixels while frames hold (a GPU that cannot afford them never shows a cascade of drops, each a
    // fresh temporal history). Leaving it returns to the plain scale.
    const ss = this.supersample();
    if (ss !== this.ssApplied) {
      this.ssApplied = ss;
      this.adaptive.reset();
      if (ss > 1 && this.adaptive.enabled) {
        this.adaptive.setFloor(1 / ss);
        this.adaptive.scale = 1 / ss;
      } else this.adaptive.setFloor();
    }
    this.resize(this.cssWidth, this.cssHeight);
    this.boundsDirty = true;
    this.needsDraw = true;
    // The ladder's tier cap alone (level of detail, draw distances) leaves the materials as they are: no rebuild to wait for.
    const key = JSON.stringify([plan.programTier, plan.shadowTier, plan.shadowStill, plan.post, plan.effects, plan.moveEffects, { ...this.cuts, tierCap: null }]);
    // Only a change of the programs' tier or of effects rebuilds programs; the ladder's cuts alone (cascades, light volume) do not need a re-link walk.
    const programsChanged = JSON.stringify([plan.programTier, plan.shadowTier, plan.post, plan.effects]) !== this.programKey;
    this.programKey = JSON.stringify([plan.programTier, plan.shadowTier, plan.post, plan.effects]);
    const rebuilt = key !== this.planKey && this.framesDrawn > 0;
    if (rebuilt) this.rebuildSince = now();
    this.planKey = key;
    // A new plan rebuilds every lit program. Link them off the frame (the compile walk yields to the browser) while
    // the last picture stays up, instead of building them one draw at a time on the main thread (seconds of freeze).
    if (rebuilt && programsChanged) void this.rewarm();
    if (plan.quality !== before) this.onQualityChange?.(plan.quality);
    return plan.quality;
  }

  /**
   * Keep the post pipeline only while it is used: its full-resolution
   * multisampled target and bloom chain are the largest GPU allocations, so
   * they are released as soon as a world (or low-memory mode) turns bloom
   * off and rebuilt asynchronously when it comes back.
   */
  private syncPost(): void {
    const want = this.wantedEffects();
    const wantKey = want ? effectsKey(want) : null;
    if (this.post && this.post.key !== wantKey) {
      if (this.postStash && this.postStash.key === wantKey) {
        // The other phase of the split chain is built already: swap, no work.
        const other = this.post;
        this.post = this.postStash;
        this.postStash = other;
        this.applyLook();
        if (this.vignetteOff) this.post.setVignette(0);
      } else if (want !== null && this.phaseKeys().includes(this.post.key)) {
        // The pipeline of the other phase draws until this one is built.
      } else {
        this.dropPost();
        this.applyLook();
      }
    }
    if (want !== null && this.post?.key === wantKey && !this.postPending) {
      this.prepareOtherPhase();
      return;
    }
    if (want === null || this.post?.key === wantKey || this.postPending) return;
    // The phase not in use is built while the first one draws: the first frame never waits for both.
    // The shafts march the sun's (outermost) shadow map, which three creates on the first draw that uses it: draw
    // directly until it exists (a world whose content receives no shadows never gets one: no shafts there).
    if (want.shafts && !this.env.shaftLight) {
      if (++this.shaftWait > SHAFT_WAIT_FRAMES) this.shaftsUnavailable = true;
      this.needsDraw = true;
      return;
    }
    this.shaftWait = 0;
    this.postPending = true;
    this.postShadowSize = this.env.shaftMapSize;
    const gen = ++this.postGen;
    const builtAt = this.postShadowSize;
    createPostPipeline(this.renderer, this.scene, this.perspective, this.env.bloom, postQualityOf(want) ?? 'standard', { effects: want, sun: this.env.shaftLight ?? this.env.sun, contactLight: this.env.sun, aoScale: this.qualityPlan.moveEffects !== null ? 0.5 : undefined, screenOcclusion: this.qualityPlan.moveEffects !== null && (globalThis as { __AETHER_SCREEN_OCCLUSION?: boolean }).__AETHER_SCREEN_OCCLUSION !== false, linkNow: (run) => (this.linkPostAsync ? run() : this.preparation.synchronous(() => this.programs.synchronous(run))), satsueiSun: () => this.satsueiSun(), restFreeze: this.qualityPlan.quality === 'realtime' })
      .then((p) => {
        this.postPending = false;
        if (!p) {
          this.postCreationFailed(want);
          return;
        }
        this.postBuiltSize.set(p, builtAt);
        const now = this.wantedEffects();
        if (gen !== this.postGen || this.disposed || !now) p.dispose();
        else if (effectsKey(now) === p.key) {
          // The pipeline that was drawing (the other phase of the split chain) is kept for the swap back.
          if (this.post && this.phaseKeys().includes(this.post.key)) {
            this.postStash?.dispose();
            this.postStash = this.post;
          } else this.post?.dispose();
          this.post = p;
          this.applyLook();
          if (this.vignetteOff) p.setVignette(0);
          this.requestPreparedFrame(false);
        } else if (this.phaseKeys().includes(p.key) && this.post && this.post.key !== p.key) {
          // The phase changed while it was building: keep it for the next swap.
          this.postStash?.dispose();
          this.postStash = p;
        } else p.dispose();
      })
      .catch(() => {
        this.postPending = false;
        this.postCreationFailed(want);
      });
  }

  /**
   * A pipeline could not be built (or crashed): drop the costliest effect that is on and rebuild
   * without it; when only the composite is left it is dropped too (direct rendering), and stills fall
   * back to realtime.
   */
  private postCreationFailed(effects: PostEffects): void {
    const next = degrade(effects);
    if (next) {
      this.failedEffects.add(next.dropped);
      log.warn(`post effect "${next.dropped}" disabled on this device`);
    } else {
      this.postFailed = true;
      if (this.qualityPlan.quality !== 'realtime') {
        this.studioFailed = true;
        this.applyQuality('realtime');
      }
    }
    this.needsDraw = true;
  }

  /** The effect keys of the two phases of the plan (the rest key alone when the chain does not split). */
  /**
   * Keep the other phase of a split chain built while this one draws. Without it the first turn of the camera after its
   * pipeline was dropped (a resized sun map makes a chain with shafts stale) built the motion chain then: a hitch, and its
   * first frame came out dark.
   */
  private prepareOtherPhase(): void {
    if (this.qualityPlan.moveEffects === null || this.postStash || this.postPending || !this.post || this.disposed) return;
    const rest = this.restPhase();
    const other = this.effectsFor(!rest);
    if (!other || effectsKey(other) === this.post.key || (other.shafts && !this.env.shaftLight)) return;
    this.postPending = true;
    const gen = this.postGen;
    const builtAt = this.env.shaftMapSize;
    this.postShadowSize = builtAt;
    createPostPipeline(this.renderer, this.scene, this.perspective, this.env.bloom, postQualityOf(other) ?? 'standard', { effects: other, sun: this.env.shaftLight ?? this.env.sun, contactLight: this.env.sun, aoScale: 0.5, screenOcclusion: (globalThis as { __AETHER_SCREEN_OCCLUSION?: boolean }).__AETHER_SCREEN_OCCLUSION !== false, linkNow: (run) => (this.linkPostAsync ? run() : this.preparation.synchronous(() => this.programs.synchronous(run))), satsueiSun: () => this.satsueiSun(), restFreeze: this.qualityPlan.quality === 'realtime' })
      .then((p) => {
        this.postPending = false;
        if (!p) return;
        this.postBuiltSize.set(p, builtAt);
        if (gen === this.postGen && !this.disposed && !this.postStash && this.post && this.post.key !== p.key && this.phaseKeys().includes(p.key)) {
          this.postStash = p;
          if (this.vignetteOff) p.setVignette(0);
        } else p.dispose();
      })
      .catch(() => {
        this.postPending = false;
      });
  }

  private phaseKeys(): string[] {
    const keys: string[] = [];
    for (const rest of [true, false]) {
      const e = this.effectsFor(rest);
      if (e) keys.push(effectsKey(e));
    }
    return keys;
  }

  /** Release the pipelines and invalidate a build in flight. */
  private dropPost(): void {
    this.post?.dispose();
    this.post = null;
    this.postStash?.dispose();
    this.postStash = null;
    this.postGen++;
  }

  /**
   * Motion and rest of the split studio chain. The view moves: the light chain draws and adaptive resolution holds the frame
   * rate. The view has rested for {@link REST_DELAY_MS}: full resolution and the full chain, which then refines frame by frame.
   */
  private syncRest(motion: boolean, animating: boolean): void {
    if (this.qualityPlan.moveEffects === null) {
      this.atRest = true;
      this.restAnimating = motion || animating;
      leanShading.value = this.forceLean === true ? 1 : 0;
      return;
    }
    const t = now();
    // A scene that animates while the view rests (people, water) draws the full chain every frame: when that is too slow it
    // keeps the light chain, and the view counts as moving.
    if (this.restDeferred) motion = true;
    if (motion) {
      this.lastChangeAt = t;
      this.restReveal = 0;
      if (this.atRest) {
        this.atRest = false;
        this.motionFrameReady = false;
        if (this.motionScale < 1 && this.adaptive.enabled) {
          this.adaptive.scale = this.motionScale;
          this.resize(this.cssWidth, this.cssHeight);
        }
      }
    } else if (!this.atRest && this.motionFrameReady && this.preparation.pending === 0 && this.programs.pending === 0 && t - this.lastChangeAt > REST_DELAY_MS) {
      this.atRest = true;
      this.restSlow = 0;
      // The full chain starts from an empty temporal history: its first frames are aliased and crawl while the history fills
      // (a second of it at the rest chain's 15-20 fps on an integrated GPU). The last motion picture stays on screen until a
      // few of them have gone into the history; the view then changes once, into a nearly settled picture.
      this.restReveal = this.refinement.active || this.qualityPlan.accumulateFrames > 0 ? REST_REVEAL_FRAMES : 0;
      this.refinement.restart();
      this.motionScale = this.adaptive.scale;
      if (this.adaptive.scale < 1) {
        this.adaptive.reset();
        this.resize(this.cssWidth, this.cssHeight);
      }
    }
    this.restAnimating = this.atRest && animating;
    // Camera input must not replace UV sampling or remove normal maps. Explicit diagnostic overrides still work.
    leanShading.value = this.forceLean === true ? 1 : 0;
  }

  /** Supersampling factor the adaptive scale was last set up for (see applyQuality). */
  private ssApplied = 1;

  /** Frames of the rest chain still drawn into its history before it is shown (see syncRest). */
  private restReveal = 0;

  /** The view is at rest and the content animates (frames at rest are not refinement frames). */
  private restAnimating = false;
  private restSlow = 0;
  /** The full chain was too slow for an animating scene at rest: the light chain stays (until the quality changes). */
  private restDeferred = false;

  private postFailed = false;
  /** Draws waited for the sun's shadow map before building a pipeline with shafts. */
  private shaftWait = 0;
  /** The sun has no shadow map to march through (nothing receives its shadows): the shafts stay off until the environment or quality changes. */
  private shaftsUnavailable = false;

  /**
   * Bring the static-prop batches up to date before any draw: regroup after
   * content changes (so a removed prop's geometry is never drawn) and copy
   * member transforms. World matrices are updated first only when batches
   * exist (the renderer would otherwise do it inside render()).
   */
  private prepareBatches(capture = false): void {
    if (!this.sync.batchesActive) return;
    this.scene.updateMatrixWorld();
    this.matricesFresh = true;
    if (capture) this.sync.synchronousBatches(() => this.sync.updateBatches());
    else this.sync.updateBatches();
  }

  /**
   * Draw one frame. `capture` marks an off-screen view (critique views,
   * thumbnails): scatter fields and virtual geometry then re-plan for that
   * camera immediately, never throttled.
   */
  private draw(capture = false): void {
    if (capture) return this.presentation.synchronous(() => this.preparation.synchronous(() => this.programs.synchronous(() => this.drawOnce(capture))));
    this.drawOnce(capture);
  }

  /**
   * One frame's draws with the scene's world matrices brought up to date once. three's render() walks the whole graph for
   * its matrices on every call, and a frame makes several (the scene pass of the post chain, the water's backdrop, the
   * mirror): on a 7,000-object hillside town that walk was a fifth of the frame's script time on a laptop CPU.
   */
  /** World matrices were brought up to date this frame, before the draw (see prepareBatches). */
  private matricesFresh = false;
  /** The studio's load screen covers the view (see setLoading). */
  private loadingScreen = false;
  /** The host holds the upgrades of light library models (see holdModelUpgrades). */
  private upgradesHeld = false;
  /** An immersive VR session draws the frames (see {@link setXRPresenting}). */
  private xrPresenting = false;
  /** Main-thread budget of background work per frame (preparation, sliced uploads). */
  private readonly frameBudget = new FrameBudget();
  /** Large geometry uploads in slices (WebGL2, opt-in with `__AETHER_SLICED_UPLOAD = true`; null otherwise). */
  private readonly slicedUploads: { readonly stats: SlicedUploadStats } | null;
  private readonly cpuReleaseTimer: ReturnType<typeof setInterval>;
  /** Uploads new geometry's large buffers ahead of their first use (see streaming/upload-streamer.ts). */
  private readonly uploadStreamer: UploadStreamer | null;
  /** The world counted as heavy when the quality plan was last made (discrete GPUs, see applyQuality). */
  private heavyPlanned = false;

  private drawOnce(capture: boolean): void {
    const scene = this.scene;
    if (!scene.matrixWorldAutoUpdate) return this.drawReady(capture);
    // prepareBatches walked the graph moments ago in the same frame: once is enough (a capture always walks).
    if (capture || !this.matricesFresh) scene.updateMatrixWorld();
    this.matricesFresh = false;
    scene.matrixWorldAutoUpdate = false;
    try {
      this.drawReady(capture);
    } finally {
      scene.matrixWorldAutoUpdate = true;
    }
  }

  /** Lamps that came, went or switched off since the last frame change the slots' values only, not the light set. */
  private syncLampSlots(): void {
    if (this.lampSlots.sync(this.sync.lights, this.sync.templateLamps)) log.info(`lamp slots: ${this.lampSlots.size}`);
  }

  private drawReady(capture = false): void {
    this.syncLampSlots();
    // The post chain's scene passes update once per node frame, and the node frame advances once per animation frame:
    // a capture drawn in the same frame as the viewport (another aspect, another size, a camera moved a moment ago) would
    // reuse the viewport's scene pass and only re-composite it, stretched. Advance the frame so the capture renders fresh.
    if (capture) this.advanceNodeFrame();
    if (capture) this.prepareBatches(true);
    // Scatter fields and virtual geometry re-plan for whatever camera draws this frame
    // (the viewport, or a capture view), only when the view or content changed.
    // The cheaper tiers plan the level of detail for a smaller picture (see `lodHeightScale`); a change of tier re-plans.
    const lodScale = capture ? captureFlags().lodBoost : lodHeightScale(this.qualityPlan.tier, this.qualityPlan.quality !== 'realtime', this.gpu.tier);
    const lodChanged = !capture && lodScale !== this.lodScale;
    if (lodChanged) this.lodScale = lodScale;
    if (this.viewChanged() || this.sync.viewNeedsUpdate || lodChanged) {
      const target = this.renderer.getOutputRenderTarget();
      const height = target ? target.height : Math.round(this.cssHeight * this.renderer.getPixelRatio());
      if (this.sync.updateView(this.perspective, Math.max(1, height * lodScale), capture || lodChanged ? 0 : now(), this.viaPassApplied && this.adaptive.scale < 0.8 ? VIEW_INTERVAL_SCALED_MS : VIEW_INTERVAL_MS)) this.sunMapView = true;
    }
    // A resized sun shadow map reallocates its textures on the next draw; shafts built against the old
    // ones would sample destroyed textures. Drop the pipeline, draw once directly, and let it rebuild.
    const mapSize = this.env.shaftMapSize;
    const stale = (p: PostPipeline | null): boolean => p !== null && p.effects.shafts && this.postBuiltSize.get(p) !== mapSize;
    if (stale(this.postStash)) {
      this.postStash?.dispose();
      this.postStash = null;
    }
    if ((this.postPending && this.postShadowSize !== mapSize) || stale(this.post)) {
      this.dropPost();
      this.postPending = false;
      this.postShadowSize = this.env.shaftMapSize;
      this.renderer.render(this.scene, this.perspective);
      this.needsDraw = true;
      return;
    }
    this.syncPost();
    // A rebuild keeps the last complete picture until the new post chain exists: drawing the scene straight to the canvas
    // meanwhile would show it without the chain's exposure and grade (or, with nothing prepared, black).
    if (!capture && this.rebuildSince > 0 && !this.post && this.postPending) {
      this.heldFrame = true;
      return;
    }
    this.syncSceneScale();
    this.aimSunShadows(capture);
    // Water joins the depth pre-pass (and so the screen-space reflections) while they run.
    const reflective = this.post?.effects.ssr === true;
    if (reflective !== this.materials.waterIsReflective) this.materials.setReflectiveWater(reflective);
    const waterVisible = this.water.all.length > 0 && (this.materials.backdrop.used || this.materials.mirror.used)
      && this.sync.hasVisibleWater(this.perspective);
    this.renderBackdrop(waterVisible);
    this.renderMirror(waterVisible);
    try {
      if (this.post) {
        // Depth of field focuses on the orbit target (allocation-free: scratch vectors).
        if (this.post.effects.dof) {
          this.rig.getTarget(_target);
          this.post.setFocus(this.perspective.position.distanceTo(_target));
        }
        // The shafts node reads the sun shadow map's textures when its shader is built: the map must exist.
        // Content that never receives shadows (block terrain) has none: drop the shafts for this world.
        if (this.post.effects.shafts && !this.env.shaftLight) {
          this.renderer.render(this.scene, this.perspective);
          if (!this.env.shaftLight) {
            this.shaftsUnavailable = true;
            this.dropPost();
            this.needsDraw = true;
            return;
          }
        }
        this.post.render();
      } else this.renderer.render(this.scene, this.perspective);
    } catch (e) {
      // A post pipeline failure must not kill the viewport: drop post and keep rendering directly.
      if (this.post) {
        log.warn(`post-processing (${effectsKey(this.post.effects)}) failed: ${errorMessage(e)}`);
        const effects = this.post.effects;
        this.dropPost();
        this.postCreationFailed({ ...effects });
      } else {
        throw e;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Publishing: posed captures, stills, glTF, camera paths
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Immersive VR (the player's `xr/` chunk)
  // ---------------------------------------------------------------------------

  /**
   * What an immersive VR session needs of the renderer: three's XR manager, the scene (controller rays, the teleport
   * arc) and the animation loop the session's frames drive. WebGL2 only (null on WebGPU): three's XR on the WebGPU
   * backend needs the experimental XRGPUBinding and the 'webgpu' session feature, which headset browsers do not ship.
   */
  xrHost(): { xr: WebGPURenderer['xr']; scene: Scene; setAnimationLoop(cb: ((time: number, frame?: XRFrame) => void) | null): Promise<void> } | null {
    if (this.backend !== 'webgl2' || this.disposed || this.lost) return null;
    const r = this.renderer;
    // A plain XRWebGLLayer on the default framebuffer reports it as null, which three's draw-buffer cache cannot key.
    allowDefaultXRFramebuffer(r.backend, (r.getContext() as WebGL2RenderingContext).COLOR_ATTACHMENT0);
    return { xr: r.xr, scene: this.scene, setAnimationLoop: (cb) => r.setAnimationLoop(cb as Parameters<WebGPURenderer['setAnimationLoop']>[0]) };
  }

  /**
   * An immersive VR session presents (or ended). While it does every frame draws (the head moves the view), straight to
   * the eye buffers without the post chain (the cooked and baked light stays: it is in the materials), and adaptive
   * resolution, the quality ladder, the blank-frame watchdog and the exposure trim's read-backs stand still. On the way
   * back the canvas takes its size again and the post chain is rebuilt.
   */
  setXRPresenting(on: boolean): void {
    if (on === this.xrPresenting) return;
    this.xrPresenting = on;
    if (on) {
      if (this.post || this.postPending) {
        this.dropPost();
        this.postPending = false;
      }
      this.applyLook();
    } else {
      this.adaptive.reset();
      this.resize(this.cssWidth, this.cssHeight);
      this.applyLook();
    }
    this.needsDraw = true;
  }

  /** An immersive VR session presents. */
  get xrActive(): boolean {
    return this.xrPresenting;
  }

  /** Change the extra pixel-ratio cap (quality settings of published games; Infinity removes it). */
  setPixelRatioCap(cap: number): void {
    const next = Number.isFinite(cap) && cap > 0 ? Math.max(0.5, cap) : Number.POSITIVE_INFINITY;
    if (next === this.ratioCap) return;
    this.ratioCap = next;
    this.resize(this.cssWidth, this.cssHeight);
  }

  /** True while an exclusive capture (video or still export) runs. */
  get capturing(): boolean {
    return this.captureActive;
  }

  /**
   * Start an exclusive capture at `width`×`height` pixels (see
   * `view/capture-session.ts`): the viewport stops drawing until the
   * session ends. Throws while another capture runs.
   */
  beginCapture(width: number, height: number, opts: { vignette?: boolean } = {}): CaptureSession {
    if (this.disposed || this.lost) throw new Error(this.lost ? 'GPU context lost' : 'renderer disposed');
    if (this.captureActive || this.capture) throw new Error('a capture is already running');
    const session = openCaptureSession(this.captureHost(), width, height, opts);
    this.capture = session;
    return session;
  }

  /**
   * Resolve once the post-processing pipeline the current quality wants
   * exists (it is built asynchronously), so the first captured frames get
   * the same look as the viewport. Gives up after `timeoutMs`.
   */
  async preparePost(timeoutMs = 8000): Promise<void> {
    const deadline = now() + timeoutMs;
    this.syncPost();
    while (!this.disposed && this.postPending && now() < deadline) await new Promise((r) => setTimeout(r, 16));
    await this.waitForPreparation();
  }

  /**
   * Render a path-traced still (global illumination, soft area lights, glass, depth of field): a
   * progressive physically based render on a private WebGL2 context, in its own module that is only
   * downloaded now. The viewport pauses while it runs. Rejects when cancelled (`AbortError`), when a render
   * is already running or when the scene is too large; see `view/pathtrace.ts`.
   */
  async pathTraceStill(opts: PathTraceOptions & { pose: CameraPose }): Promise<StillImage> {
    if (this.disposed || this.lost) throw new Error(this.lost ? 'GPU context lost' : 'renderer disposed');
    if (this.captureActive || this.capture || this.tracing) throw new Error('a render is already running');
    this.tracing = true;
    let exported: ReturnType<typeof buildExportScene> | null = null;
    try {
      const { runPathTrace, MAX_PATH_TRACE_TRIANGLES } = await import('./view/pathtrace');
      this.grow.finishAll();
      if (this.boundsDirty) this.refresh();
      this.scene.updateMatrixWorld(true);
      const cam = this.perspective.clone();
      const pose = opts.pose;
      if (pose.pos.every(Number.isFinite) && pose.target.every(Number.isFinite)) {
        cam.position.set(pose.pos[0], pose.pos[1], pose.pos[2]);
        cam.up.set(0, 1, 0);
        cam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
      }
      if (pose.fov !== undefined && Number.isFinite(pose.fov)) cam.fov = Math.min(120, Math.max(5, pose.fov));
      cam.zoom = 1;
      cam.clearViewOffset();
      cam.updateMatrixWorld(true);
      // The tracer's WebGL2 context samples compressed library textures as they are (when it supports their format).
      exported = buildExportScene(this.sync.root, this.perspective, MAX_PATH_TRACE_TRIANGLES, 'keep');
      if (exported.meshes === 0) throw new Error('nothing to render');
      if (exported.skipped > 0) log.warn(`path trace: ${exported.skipped} meshes left out (triangle budget ${MAX_PATH_TRACE_TRIANGLES})`);
      const lights: Light[] = [this.env.sun];
      this.sync.root.traverse((o) => {
        if ((o as Light).isLight) lights.push(o as Light);
      });
      const target = new Vector3(pose.target[0], pose.target[1], pose.target[2]);
      const look = this.look;
      const exposure = this.env.exposure * evScale(look.exposureEv);
      const dofRequested = opts.fStop !== undefined;
      return await runPathTrace(
        {
          content: exported.root,
          lights,
          camera: cam,
          environment: (this.scene.environment as Texture | null) ?? null,
          skyColor: this.env.skyState.horizon,
          environmentIntensity: this.scene.environmentIntensity,
          environmentRotationY: this.scene.environmentRotation.y,
          toneMapping: look.tone,
          exposure,
        },
        { ...opts, ...(dofRequested ? { focusDistance: opts.focusDistance ?? cam.position.distanceTo(target) } : {}) },
      );
    } finally {
      exported?.dispose();
      this.tracing = false;
      this.needsDraw = true;
    }
  }

  /** True while a path-traced still renders (the viewport does not draw). */
  get pathTracing(): boolean {
    return this.tracing;
  }

  private tracing = false;

  /** How a `width`×`height` still of `quality` should be drawn on this GPU (single draw, supersampling, samples). */
  planStill(width: number, height: number, quality: 'studio' | 'final'): StillPlan {
    return stillPlan(width, height, quality, this.gpu.tier);
  }

  /** Render a still image up to 8192 px on the long side (tiled above the tile size). */
  async renderStill(opts: StillOptions): Promise<StillImage> {
    await this.preparePost();
    const open = (w: number, h: number, vignette: boolean): CaptureSession => this.beginCapture(w, h, { vignette });
    opts = { ...opts, vignetteStrength: this.vignetteStrength() };
    await this.settleStillTrim(opts, open);
    this.adaptEyeToPose(opts.pose);
    const image = await captureStill(open, opts);
    // The first capture after a post pipeline is (re)built can come out as one flat colour on some software GPUs
    // (temporal AA history primed at the viewport size); an identical second render is right. Render once more.
    if (this.post && !this.disposed && !this.lost && isFlat(image.data)) {
      log.warn('still came out as one flat colour: rendering it again');
      return captureStill(open, opts);
    }
    return image;
  }

  /** Export the drawn scene content as GLB (or glTF JSON); see `view/gltf-export.ts`. */
  async exportGltf(opts: GltfExportOptions = {}): Promise<GltfExportResult> {
    if (this.disposed) throw new Error('renderer disposed');
    this.grow.finishAll();
    return exportSceneGltf(this.sync.root, this.perspective, opts);
  }

  /**
   * Place the editor camera at `pos` looking at `target` (immediately), optionally with a field of view and a roll
   * about the view axis (degrees, + clockwise: a Dutch tilt; the camera's up vector carries it, 0 restores world up).
   */
  lookAt(pos: Vec3, target: Vec3, fov?: number, roll?: number): void {
    if (this.disposed || !pos.every(Number.isFinite) || !target.every(Number.isFinite)) return;
    _pos.set(pos[0], pos[1], pos[2]);
    _target.set(target[0], target[1], target[2]);
    const up = this.perspective.up;
    if (roll !== undefined && Number.isFinite(roll) && Math.abs(roll) > 1e-3) {
      // Up rolled about the view direction: world up made perpendicular to the view, turned toward the right vector.
      const fx = _target.x - _pos.x;
      const fy = _target.y - _pos.y;
      const fz = _target.z - _pos.z;
      const fl = Math.hypot(fx, fy, fz) || 1;
      const ax = fx / fl;
      const ay = fy / fl;
      const az = fz / fl;
      // right = f x Y
      let rx = -az;
      let rz = ax;
      const rl = Math.hypot(rx, rz) || 1;
      rx /= rl;
      rz /= rl;
      // u0 = right x f
      const ux = -rz * ay;
      const uy = rz * ax - rx * az;
      const uz = rx * ay;
      const r = (roll * Math.PI) / 180;
      const c = Math.cos(r);
      const s = Math.sin(r);
      up.set(ux * c + rx * s, uy * c, uz * c + rz * s).normalize();
    } else if (up.x !== 0 || up.y !== 1 || up.z !== 0) up.set(0, 1, 0);
    this.rig.flyTo(_pos, _target, 0);
    if (fov !== undefined && Number.isFinite(fov) && Math.abs(fov - this.perspective.fov) > 1e-6) {
      this.perspective.fov = Math.min(120, Math.max(5, fov));
      this.perspective.updateProjectionMatrix();
    }
    this.needsDraw = true;
  }

  /** The editor camera now: eye, orbit target and vertical field of view. */
  cameraPose(): { pos: Vec3; target: Vec3; fov: number } {
    const p = this.perspective.position;
    return { pos: [p.x, p.y, p.z], target: this.orbitTarget(), fov: this.perspective.fov };
  }

  /** Lowest height the camera may take over the ground (presets use it). */
  get cameraFloorY(): number {
    return this.rig.floorY;
  }

  /** Draw a camera path over the viewport (sampled eye points, keys as eye+target), or hide it with null. */
  showCameraPath(points: Float32Array | null, keys: Float32Array | null, markerSize?: number): void {
    this.pathOverlay.set(points, keys, markerSize);
    this.needsDraw = true;
  }

  /** The renderer side of capture sessions. */
  private captureHost(): CaptureHost {
    let hidden: Object3D[] = [];
    let wasVisible: boolean[] = [];
    let savedRatio = 1;
    let adaptive = false;
    let savedShadowCap = 0;
    return {
      camera: this.perspective,
      flipY: this.backend === 'webgl2',
      alive: () => !this.disposed && !this.lost,
      ready: () => this.waitForPreparation(),
      begin: (w, h, vignette) => {
        this.captureActive = true;
        this.rig.stopTour();
        this.grow.finishAll();
        hidden = [this.highlighter.group, this.editOverlay.group, this.pathOverlay.group, this.debug.group, this.ghost.root, this.proof.group, this.ghostRun.group, this.blueprint.group, ...(this.proofSync ? [this.proofSync.root] : []), ...this.editComponentGroups(), ...(this.gizmo?.helper ? [this.gizmo.helper] : [])];
        wasVisible = hidden.map((o) => o.visible);
        for (const o of hidden) o.visible = false;
        savedRatio = this.renderer.getPixelRatio();
        adaptive = this.adaptive.enabled;
        this.adaptive.enabled = false;
        this.renderer.setPixelRatio(1);
        this.renderer.setSize(w, h, false);
        this.bufferCss = [0, 0];
        const cap = captureFlags().shadowMapCap;
        if (cap > this.qualityPlan.shadowMapCap) {
          savedShadowCap = this.qualityPlan.shadowMapCap;
          this.qualityPlan = { ...this.qualityPlan, shadowMapCap: cap };
          this.env.shadowMapCap = cap;
          this.syncSunShadows();
        }
        this.vignetteOff = !vignette;
        if (!vignette && this.animeStyle) this.applyLook();
        this.post?.setVignette(vignette ? this.vignetteStrength() : 0);
        if (this.boundsDirty) this.refresh();
      },
      advance: (dt) => {
        if (this.boundsDirty) this.refresh();
        const vox = this.voxelLayer;
        if (vox) {
          const tf = this.env.terrainFog;
          vox.setFog(tf.color, tf.near, tf.far, tf.density);
          this.syncVoxelSky(vox);
          vox.flushPrebuild();
        }
        this.stepAnimations(dt);
        this.stepWater(dt, true);
        this.archView.update(this.perspective, dt);
        this.env.update(dt, this.perspective);
        if (this.materials.surfaces.active) this.materials.surfaces.advance(dt);
        // The eye adapts as the live view's does, by the frame's time (a film's exposure follows its shots).
        this.adaptEye(dt);
      },
      drawToTarget: (w, h) => {
        const rt = this.captureTarget(w, h);
        const prevOutput = this.renderer.getOutputRenderTarget();
        const prevTarget = this.renderer.getRenderTarget();
        try {
          this.renderer.setOutputRenderTarget(rt);
          this.renderer.setRenderTarget(null);
          if (this.vignetteOff) this.post?.setVignette(0);
          this.draw(true);
        } finally {
          this.renderer.setOutputRenderTarget(prevOutput);
          this.renderer.setRenderTarget(prevTarget);
        }
      },
      readback: (w, h) => {
        if (this.vignetteOff) this.post?.setVignette(0);
        return this.renderToPixels(w, h, () => this.draw(true), () => undefined);
      },
      finish: () => {
        if (savedShadowCap > 0) {
          this.qualityPlan = { ...this.qualityPlan, shadowMapCap: savedShadowCap };
          this.env.shadowMapCap = savedShadowCap;
          this.syncSunShadows();
          savedShadowCap = 0;
        }
        this.captureTargets.trim();
        hidden.forEach((o, i) => (o.visible = wasVisible[i] ?? true));
        this.vignetteOff = false;
        if (this.animeStyle) this.applyLook();
        this.post?.setVignette(this.vignetteStrength());
        this.adaptive.enabled = adaptive;
        this.captureActive = false;
        this.capture = null;
        if (!this.disposed) {
          this.renderer.setPixelRatio(savedRatio);
          const [cw, ch] = this.pendingResize ?? [this.cssWidth, this.cssHeight];
          this.pendingResize = null;
          this.resize(cw, ch);
        }
        this.needsDraw = true;
      },
    };
  }

  /** A tiled capture runs: the screen-space vignette is applied on the CPU instead. */
  private vignetteOff = false;

  /** Captures wait for pending context-sensitive setup before changing targets or cameras. */
  private async waitForPreparation(): Promise<void> {
    this.prepareBatches();
    await this.sync.waitForBatches();
    // Something waits on the scene being ready (a capture): long slices, not the frame budget.
    await this.frameBudget.hurry(this.preparation.idle());
    await this.programs.idle();
  }

  /** Advance the node frame (see {@link draw}); a no-op if the renderer does not expose it. */
  private advanceNodeFrame(): void {
    const frame = (this.renderer as unknown as { _nodes?: { nodeFrame?: { update?: () => void } } })._nodes?.nodeFrame;
    if (typeof frame?.update === 'function') frame.update();
  }

  /** Resolve once `count` frames have been drawn (or after `timeoutMs`). */
  private waitForFrames(count: number, timeoutMs: number): Promise<void> {
    if (this.framesDrawn >= count || typeof setTimeout !== 'function') return Promise.resolve();
    this.needsDraw = true;
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = (): void => {
        if (this.disposed || this.lost || this.framesDrawn >= count || Date.now() - started > timeoutMs) resolve();
        else setTimeout(tick, 30);
      };
      tick();
    });
  }

  /**
   * Capture the current view as a data URL (JPEG quality 0.8 by default). A capture that comes back blank (programs still
   * compiling on a busy or cold GPU) is retried after a few more frames, up to three attempts.
   */
  async screenshot(opts: { width?: number; height?: number; mime?: string } = {}): Promise<string> {
    if (this.disposed || this.lost) throw new Error(this.lost ? 'GPU context lost' : 'renderer disposed');
    if (this.captureActive) throw new Error('a capture is running');
    // A capture asked for before the viewport has shown a few frames would draw into targets whose pipelines are still
    // compiling and come back black: let the normal loop run first (bounded; a hidden tab simply captures what it has).
    await this.waitForFrames(3, 2500);
    // The eye adapts to where the camera is now (a pose set just before the capture may not have had a frame yet).
    this.eyeClock = 1;
    this.adaptEye(0);
    await this.compileForCapture();
    const mime = captureMime(opts.mime);
    let last = '';
    for (let attempt = 0; attempt < MAX_BLANK_RETRIES; attempt++) {
      if (this.disposed || this.lost) throw new Error(this.lost ? 'GPU context lost' : 'renderer disposed');
      const shot = await this.captureOnce(opts.width, opts.height, mime);
      last = shot.url;
      if (!shot.blank) return shot.url;
      log.warn(`capture ${attempt + 1} was blank, retrying`);
      await this.waitForFrames(this.framesDrawn + 3, 1500);
    }
    return last;
  }

  /** Wait (bounded) until the scene's programs are compiled, so the first capture does not draw nothing. */
  private async compileForCapture(): Promise<void> {
    try {
      await Promise.race([this.renderer.compileAsync(this.scene, this.perspective, this.scene), new Promise<void>((resolve) => setTimeout(resolve, 4000))]);
    } catch (e) {
      log.warn(`compile before capture failed: ${errorMessage(e)}`);
    }
    await this.waitForPreparation();
  }

  private async captureOnce(width: number | undefined, height: number | undefined, mime: string): Promise<{ url: string; blank: boolean }> {
    await this.waitForPreparation();
    const canvas = this.domElement;
    const w = captureSize(width, canvas.width);
    const h = captureSize(height, Math.round((w * canvas.height) / Math.max(1, canvas.width)));
    // Captures (agent critique, project thumbnails) show the world itself: no selection box, no gizmo.
    const decorations: Object3D[] = [this.highlighter.group, this.editOverlay.group, this.proof.group, this.ghostRun.group, this.blueprint.group, this.pathOverlay.group, ...(this.proofSync ? [this.proofSync.root] : []), ...this.editComponentGroups(), ...(this.gizmo?.helper ? [this.gizmo.helper] : [])];
    const wasVisible = decorations.map((o) => o.visible);
    for (const o of decorations) o.visible = false;
    const aspect = this.perspective.aspect;
    try {
      // The post chain renders its scene passes at the drawing buffer's size: a capture of another aspect (a 16:9 still of a
      // portrait panel) or one larger than the viewport would be stretched or upscaled, so the buffer is resized for the frame.
      const sameAspect = !captureNeedsResize(w, h, canvas.width, canvas.height);
      if (!this.asyncCaptureFailed) {
        try {
          // Asynchronous readback: the GPU renders and copies while the page keeps running. A capture of another aspect or size
          // renders into a target of its own size while the drawing buffer is resized for the frame (the readback is of the
          // target, never of the canvas: a WebGPU canvas read back in the same task comes back empty).
          const shoot = (): Promise<Uint8Array> =>
            this.renderToPixels(w, h, () => {
              this.perspective.aspect = w / h;
              this.perspective.updateProjectionMatrix();
              // Same look as the viewport (bloom, vignette): the post pipeline writes to the output target too.
              this.draw(true);
            }, () => {
              this.perspective.aspect = aspect;
              this.perspective.updateProjectionMatrix();
              decorations.forEach((o, i) => (o.visible = wasVisible[i] ?? true));
            });
          const pixels = await this.grow.withFullScale(() => (sameAspect ? shoot() : this.withTemporarySize(w, h, shoot)));
          const url = await encodePixels(pixels, w, h, mime, this.backend === 'webgl2', (this.encodeCanvas ??= document.createElement('canvas')));
          return { url, blank: pixelsAreBlank(pixels) };
        } catch (e) {
          this.asyncCaptureFailed = true;
          log.warn(`asynchronous capture unavailable, using canvas readback: ${errorMessage(e)}`);
          for (const o of decorations) o.visible = false;
        }
      }
      // Captures always show the finished world, never a mid-grow frame.
      return this.grow.withFullScale(() =>
        this.withTemporarySize(w, h, () => {
          this.perspective.aspect = w / h;
          this.perspective.updateProjectionMatrix();
          this.draw(true);
          return { url: grab(canvas, w, h, mime), blank: canvasIsBlank(canvas) };
        }),
      );
    } finally {
      decorations.forEach((o, i) => (o.visible = wasVisible[i] ?? true));
    }
  }

  /**
   * Render into the reusable capture target, with the same tone mapping and
   * output color space as the screen (the target is set as the renderer's
   * output target), and start an asynchronous readback. `restore` runs
   * synchronously right after the draw is submitted, so the next animation
   * frame renders the normal view; only the readback is awaited (WebGPU
   * buffer mapping, WebGL2 pixel-buffer + fence), so a slow GPU never
   * freezes the page. Returns RGBA8 pixels.
   */
  private renderToPixels(w: number, h: number, draw: () => void, restore: () => void): Promise<Uint8Array> {
    const rt = this.captureTarget(w, h);
    const release = this.captureTargets.retain(rt);
    const r = this.renderer;
    const prevOutput = r.getOutputRenderTarget();
    const prevTarget = r.getRenderTarget();
    let pending: Promise<unknown> | undefined;
    try {
      r.setOutputRenderTarget(rt);
      r.setRenderTarget(null);
      draw();
      pending = r.readRenderTargetPixelsAsync(rt, 0, 0, w, h);
    } finally {
      r.setOutputRenderTarget(prevOutput);
      r.setRenderTarget(prevTarget);
      restore();
      this.needsDraw = true;
      if (!pending) release();
    }
    return pending.then((data) => {
      if (!(data instanceof Uint8Array) || data.length < w * h * 4) throw new Error('unexpected capture pixel format');
      return data;
    }).finally(release);
  }

  /** The reusable capture target of size w×h. */
  private captureTarget(w: number, h: number): RenderTarget {
    return this.captureTargets.get(w, h);
  }

  /**
   * A camera placed from bounds alone (a hero shot) can sit inside a cliff or under the terrain and draw nothing. Like a
   * spring arm: a solid surface between the target and the camera, in the camera's end of the line, pulls the camera in front of
   * it; a camera with no surface anywhere below it is under the ground and is lifted to eye height above the surface there; a
   * camera whose view is stopped short by a wall moves round the target to the first side that sees it.
   */
  private clearPose<P extends { position: Vec3; target: Vec3 }>(pose: P): P {
    const [tx, ty, tz] = pose.target;
    let [x, y, z] = pose.position;
    const dx = x - tx, dy = y - ty, dz = z - tz;
    const dist = Math.hypot(dx, dy, dz);
    if (!(dist > 1)) return pose;
    const hit = this.raycastWorld([tx, ty + 0.5, tz], [dx, dy, dz], dist);
    if (hit) {
      const along = Math.hypot(hit.point[0] - tx, hit.point[1] - ty, hit.point[2] - tz);
      if (along > dist * 0.5) {
        const back = Math.max(0, along - 1.5) / dist;
        [x, y, z] = [tx + dx * back, ty + dy * back, tz + dz * back];
      }
    }
    const lift = (px: number, py: number, pz: number): number => {
      if (this.raycastWorld([px, py + 0.2, pz], [0, -1, 0], 4000)) return py;
      const top = this.raycastWorld([px, py + 3000, pz], [0, -1, 0], 6000);
      return top ? top.point[1] + 1.7 : py;
    };
    y = lift(x, y, z);
    // How far the camera sees toward the target before something solid stops the view (1: the whole way).
    const open = (px: number, py: number, pz: number): number => {
      const d = Math.hypot(tx - px, ty - py, tz - pz);
      const h = this.raycastWorld([px, py, pz], [tx - px, ty - py, tz - pz], d);
      return h ? Math.hypot(h.point[0] - px, h.point[1] - py, h.point[2] - pz) / d : 1;
    };
    // A wall right in front of the lens (a street shot facing a terrace): walk round the target at the same distance and height
    // and take the first side with a clear view, else the side that sees farthest.
    if (open(x, y, z) < 0.6) {
      const rx = x - tx, rz = z - tz;
      let best: { x: number; y: number; z: number; o: number } = { x, y, z, o: open(x, y, z) };
      for (const deg of [25, -25, 50, -50, 80, -80, 115, -115, 150, -150, 180]) {
        const a = (deg * Math.PI) / 180;
        const cx = tx + rx * Math.cos(a) - rz * Math.sin(a);
        const cz = tz + rx * Math.sin(a) + rz * Math.cos(a);
        const cy = lift(cx, y, cz);
        const o = open(cx, cy, cz);
        if (o > best.o) best = { x: cx, y: cy, z: cz, o };
        if (o >= 0.95) break;
      }
      [x, y, z] = [best.x, best.y, best.z];
    }
    // Something right at the lens but off the centre line (a rail, a plank, a branch filling the lower half of the frame):
    // move the camera toward its target, then up, until nothing solid sits within a few metres across the frame.
    // Unlike the opaque sight test, every drawn surface counts here: alpha-cut leaves and glass at the lens spoil a shot too.
    const opaque = sceneSightTest(this.sync);
    const lensRay = new Raycaster();
    lensRay.layers.enable(BATCHED_LAYER);
    const lensHits: Intersection[] = [];
    const sight = (from: Vec3, to: Vec3): number => {
      let free = opaque(from, to);
      // A camera standing inside a tree's occluder box enters it at distance 0, which the sight test ignores: the same ray
      // traced back toward the lens meets the box on its far side.
      const back = opaque(to, from);
      const span = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
      if (back < span && span - back < free) free = Math.max(0, span - back);
      const d = new Vector3(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
      const len = d.length();
      lensRay.set(new Vector3(from[0], from[1], from[2]), d.normalize());
      lensRay.near = 0.25;
      lensRay.far = len;
      lensHits.length = 0;
      lensRay.intersectObject(this.sync.root, true, lensHits);
      for (const h of lensHits) {
        let shown = true;
        for (let o: Object3D | null = h.object; o; o = o.parent) if (!o.visible) shown = false;
        if (!shown || h.object.name === 'edit:components') continue;
        if (h.distance < free) free = h.distance;
        break;
      }
      lensHits.length = 0;
      return free;
    };
    const fov = ((pose as { fov?: number }).fov ?? 60) * (Math.PI / 180);
    const near = (px: number, py: number, pz: number): number => {
      const fx = tx - px, fy = ty - py, fz = tz - pz;
      const fl = Math.hypot(fx, fy, fz) || 1;
      const f: Vec3 = [fx / fl, fy / fl, fz / fl];
      let r: Vec3 = [-f[2], 0, f[0]];
      const rl = Math.hypot(r[0], r[2]) || 1;
      r = [r[0] / rl, 0, r[2] / rl];
      const u: Vec3 = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
      const tv = Math.tan(fov / 2) * 0.85, th = tv * 1.5;
      let blocked = 0;
      for (const sy of [-1, 0, 1]) for (const sx of [-1, 0, 1]) {
        const d: Vec3 = [f[0] + r[0] * sx * th + u[0] * sy * tv, f[1] + r[1] * sx * th + u[1] * sy * tv, f[2] + r[2] * sx * th + u[2] * sy * tv];
        const dl = Math.hypot(d[0], d[1], d[2]);
        const reach = Math.min(LENS_CLEAR, fl * 0.5);
        if (sight([px, py, pz], [px + (d[0] / dl) * reach, py + (d[1] / dl) * reach, pz + (d[2] / dl) * reach]) < reach) blocked++;
      }
      return blocked;
    };
    if (near(x, y, z) > 0) {
      const fx = tx - x, fy = ty - y, fz = tz - z;
      let best = { x, y, z, n: near(x, y, z) };
      // Rise before closing in: walking toward the target ends with the lens against its base.
      search: for (const t of [0, 0.1, 0.2, 0.3]) {
        for (const up of [0, 2, 4, 7, 10]) {
          const cx = x + fx * t, cz = z + fz * t;
          const cy = lift(cx, y + fy * t + up, cz);
          const n = near(cx, cy, cz);
          if (n < best.n) best = { x: cx, y: cy, z: cz, n };
          if (n === 0) break search;
        }
      }
      [x, y, z] = [best.x, best.y, best.z];
    }
    return { ...pose, position: [x, y, z] as Vec3 };
  }

  /**
   * Aim the main camera at a capture pose. The sky dome, the surroundings and the weather follow the camera they were last
   * updated with, so they are re-centred on the pose too: left on the live camera, a pose a few hundred metres away saw the
   * far side of the dome past its far plane, and the sky there came out as a black disc rising over the horizon.
   */
  private aimCapture(pose: { position: Vec3; target: Vec3; up: Vec3; fov: number }, aspect: number): void {
    const cam = this.perspective;
    cam.fov = Math.max(20, Math.min(120, pose.fov));
    cam.aspect = aspect;
    cam.zoom = 1;
    cam.near = 0.05;
    // A camera far from the world (the overview of a large place) needs a far plane that reaches it: a fixed 400 m drew black.
    // It also never cuts the camera-centred sky dome (as the live camera's never does), or the sky behind a big world is black.
    cam.far = Math.min(6000, Math.max(SKY_RADIUS * 2.5, Math.hypot(pose.target[0] - pose.position[0], pose.target[1] - pose.position[1], pose.target[2] - pose.position[2]) * 2.5));
    cam.position.set(pose.position[0], pose.position[1], pose.position[2]);
    cam.up.set(pose.up[0], pose.up[1], pose.up[2]);
    cam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    this.env.update(0, cam);
  }

  /**
   * Perspective captures from explicit camera poses (world space), for reviewing interiors: the AI's
   * corner, wall and plan views. Each image is `width`×`height` pixels; the main camera is restored
   * afterwards. Editing decorations are hidden; fog, sky and lights stay as the viewport shows them.
   */
  async capturePoses(
    poses: ReadonlyArray<{ position: Vec3; target: Vec3; up: Vec3; fov: number; clear?: boolean }>,
    opts: { width?: number; height?: number; mime?: string } = {},
  ): Promise<string[]> {
    await this.waitForPreparation();
    if (this.disposed || this.lost) throw new Error(this.lost ? 'GPU context lost' : 'renderer disposed');
    if (this.captureActive) throw new Error('a capture is running');
    const list = (Array.isArray(poses) ? poses : []).slice(0, MAX_VIEWS * 2).map((p) => (p.clear ? this.clearPose(p) : p));
    if (list.length === 0) return [];
    const w = captureSize(opts.width, 768);
    const h = captureSize(opts.height, 512);
    const mime = captureMime(opts.mime);
    const cam = this.perspective;
    _savedCamPos.copy(cam.position);
    _savedCamQuat.copy(cam.quaternion);
    _savedCamUp.copy(cam.up);
    const saved = { fov: cam.fov, aspect: cam.aspect, near: cam.near, far: cam.far, zoom: cam.zoom };
    const decorations: Object3D[] = [this.highlighter.group, this.debug.group, this.ghost.root, this.editOverlay.group, this.proof.group, this.ghostRun.group, this.blueprint.group, this.pathOverlay.group, ...(this.proofSync ? [this.proofSync.root] : []), ...this.editComponentGroups(), ...(this.gizmo?.helper ? [this.gizmo.helper] : [])];
    const wasVisible = decorations.map((o) => o.visible);
    for (const o of decorations) o.visible = false;
    const restoreCamera = (): void => {
      cam.position.copy(_savedCamPos);
      cam.quaternion.copy(_savedCamQuat);
      cam.up.copy(_savedCamUp);
      cam.fov = saved.fov;
      cam.aspect = saved.aspect;
      cam.near = saved.near;
      cam.far = saved.far;
      cam.zoom = saved.zoom;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      this.env.update(0, cam);
    };
    const restore = (): void => {
      decorations.forEach((o, i) => (o.visible = wasVisible[i] ?? true));
      restoreCamera();
      // The live eye was exposed for the last pose: it adapts back to where the viewport stands.
      this.eyeClock = 1;
    };
    const aim = (pose: { position: Vec3; target: Vec3; up: Vec3; fov: number }): void => this.aimCapture(pose, w / h);
    // Pipelines and materials the poses need compile on their first draw and that frame can come out blank (a new generator, a
    // camera that sees a new surface): the poses are drawn once to prime them and the frames of that pass are dropped, then
    // drawn again until no draw was held back for preparation (see capture-rounds.ts).
    let held = 0;
    // The last resort (see below): prepare and link what the pose sees on the spot instead of holding its draw back.
    let complete = false;
    // The frame is drawn as the viewport draws it (`draw`: the post chain, the quantized streams' folded matrices, the virtual
    // cuts and scatter fields planned for this camera), not by a bare `render` of the scene: that left the quantized ground,
    // the land and the trees out of a generated landscape's captures (drawn at the grid's unit scale round the origin).
    const drawScene = (): void => {
      const before = this.preparation.deferred;
      if (complete) this.draw(true);
      else this.drawOnce(true);
      held += this.preparation.deferred - before;
    };
    const pass = async (): Promise<CapturePass<string[]>> => {
      const out: string[] = [];
      held = 0;
      for (const pose of list) {
        // Steady effects (mist, spray, smoke) as they look after running a while near this view, not as they start.
        aim(pose);
        this.fx.vfx.warm(cam, 3);
        if (!this.asyncCaptureFailed) {
          try {
            await this.settleTrim(() => {
              aim(pose);
              this.snapEye();
            }, 192, Math.max(64, Math.round((192 * h) / w)));
            // The post chain draws its scene passes at the drawing buffer's size: the buffer takes the capture's size for the frame.
            const pixels = await this.grow.withFullScale(() =>
              this.withTemporarySize(w, h, () =>
                this.renderToPixels(w, h, () => {
                  aim(pose);
                  this.snapEye();
                  this.prepareBatches(true);
                  this.fx.vfx.face(cam);
                  drawScene();
                }, restoreCamera),
              ),
            );
            out.push(await encodePixels(pixels, w, h, mime, this.backend === 'webgl2', (this.encodeCanvas ??= document.createElement('canvas'))));
            continue;
          } catch (e) {
            this.asyncCaptureFailed = true;
            log.warn(`asynchronous capture unavailable, using canvas readback: ${errorMessage(e)}`);
          }
        }
        out.push(
          this.grow.withFullScale(() =>
            this.withTemporarySize(w, h, () => {
              aim(pose);
              this.snapEye();
              this.prepareBatches(true);
              this.fx.vfx.face(cam);
              drawScene();
              const image = grab(this.domElement, w, h, mime);
              restoreCamera();
              return image;
            }),
          ),
        );
      }
      return { images: out, held };
    };
    // A capture wants every object: the first-draw pacer (one new pipeline a frame) would leave all but one new pipeline out
    // of each pose, since a capture pass draws no frame (a large world read back with no sky and most of its land).
    this.captureActive = true;
    try {
      const done = await captureUntilComplete(pass, () => this.waitForPreparation());
      if (done.held === 0) return done.images;
      // The queue never drained between passes (a large world: each pose's draws re-queue for the capture's own context,
      // held back again): one more pass prepares and links on the spot. Slow, but the picture is complete, never black.
      log.warn(`capture: ${done.held} draws still preparing after ${done.passes} passes; drawing them synchronously`);
      complete = true;
      const last = await pass();
      return last.images;
    } finally {
      this.captureActive = false;
      restore();
      // A resize asked for while the capture ran (see resize) is applied now.
      const pending = this.pendingResize;
      if (pending && !this.disposed) {
        this.pendingResize = null;
        this.resize(pending[0], pending[1]);
      }
      this.needsDraw = true;
    }
  }

  /** Orthographic top/front/side/iso captures framing the scene (for VLM critique). */
  async renderViews(views: Array<'top' | 'front' | 'side' | 'iso'>, size = 512): Promise<string[]> {
    await this.waitForPreparation();
    if (this.disposed || this.lost) throw new Error(this.lost ? 'GPU context lost' : 'renderer disposed');
    if (this.captureActive) throw new Error('a capture is running');
    const list = (Array.isArray(views) ? views : []).filter((v): v is CaptureView => VIEW_NAMES.has(v)).slice(0, MAX_VIEWS);
    if (list.length === 0) return [];
    const px = captureSize(size, 512);
    this.grow.withFullScale(() => this.sync.computeBounds(_bounds));
    const bounds = _bounds.isEmpty() ? null : { min: _bounds.min.toArray() as Vec3, max: _bounds.max.toArray() as Vec3 };
    // The main camera, re-aimed per view and restored below (see telephotoPose for why not a second camera).
    const cam = this.perspective;
    _savedCamPos.copy(cam.position);
    _savedCamQuat.copy(cam.quaternion);
    _savedCamUp.copy(cam.up);
    const saved = { fov: cam.fov, aspect: cam.aspect, near: cam.near, far: cam.far, zoom: cam.zoom };
    // Hide view-dependent decorations; give the background a flat sky color.
    const hidden: Object3D[] = [this.env.sky.group, this.highlighter.group, this.debug.group, this.ghost.root, this.editOverlay.group, this.proof.group, this.ghostRun.group, this.blueprint.group, this.pathOverlay.group, ...(this.proofSync ? [this.proofSync.root] : []), ...this.editComponentGroups(), ...(this.gizmo?.helper ? [this.gizmo.helper] : [])];
    const wasVisible = hidden.map((o) => o.visible);
    // Neutralize fog through its density uniform: removing it (scene.fog = null) changes every
    // material's shader, and each capture then built a fog-less variant of every object's GPU
    // state, which Firefox reclaims only lazily (memory grew by ~90 MB per agent turn).
    const fog = this.scene.fog;
    const fogDensity = fog instanceof FogExp2 ? fog.density : null;
    const background = this.scene.background;
    for (const o of hidden) o.visible = false;
    if (fog instanceof FogExp2) fog.density = 0;
    else this.scene.fog = null;
    // Block terrain fogs itself (by distance to the camera): clear it for the far capture views too.
    const tf = this.env.terrainFog;
    this.voxelLayer?.setFog(tf.color, 1e5, 2e5, 0);
    this.scene.background = new Color(this.env.skyState.horizon);
    let restored = false;
    const restore = (): void => {
      if (restored) return;
      restored = true;
      hidden.forEach((o, i) => {
        o.visible = wasVisible[i] ?? true;
      });
      this.scene.fog = fog;
      if (fog instanceof FogExp2 && fogDensity !== null) fog.density = fogDensity;
      this.voxelLayer?.setFog(tf.color, tf.near, tf.far, tf.density);
      this.scene.background = background;
      cam.position.copy(_savedCamPos);
      cam.quaternion.copy(_savedCamQuat);
      cam.up.copy(_savedCamUp);
      cam.fov = saved.fov;
      cam.aspect = saved.aspect;
      cam.near = saved.near;
      cam.far = saved.far;
      cam.zoom = saved.zoom;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
    };
    try {
      const renderView = (view: CaptureView): void => {
          const pose = telephotoPose(viewPose(bounds, view));
          cam.fov = pose.fov;
          cam.aspect = 1;
          cam.zoom = 1;
          cam.near = pose.near;
          cam.far = pose.far;
          cam.position.set(pose.position[0], pose.position[1], pose.position[2]);
          cam.up.set(pose.up[0], pose.up[1], pose.up[2]);
          cam.lookAt(pose.target[0], pose.target[1], pose.target[2]);
          cam.updateProjectionMatrix();
          cam.updateMatrixWorld();
          this.prepareBatches(true);
          this.fx.vfx.face(cam);
          this.renderer.render(this.scene, cam);
      };
      if (!this.asyncCaptureFailed) {
        try {
          // Asynchronous readback per view (see renderToPixels): submit every view, then await the copies.
          const reads = this.grow.withFullScale(() =>
            list.map((view, i) => this.renderToPixels(px, px, () => renderView(view), () => (i === list.length - 1 ? restore() : undefined))),
          );
          const out = (this.encodeCanvas ??= document.createElement('canvas'));
          const views: string[] = [];
          for (const read of reads) views.push(await encodePixels(await read, px, px, 'image/jpeg', this.backend === 'webgl2', out));
          return views;
        } catch (e) {
          this.asyncCaptureFailed = true;
          log.warn(`asynchronous capture unavailable, using canvas readback: ${errorMessage(e)}`);
          restored = false;
          for (const o of hidden) o.visible = false;
          if (fog instanceof FogExp2) fog.density = 0;
          else this.scene.fog = null;
          this.voxelLayer?.setFog(tf.color, 1e5, 2e5, 0);
          this.scene.background = new Color(this.env.skyState.horizon);
        }
      }
      return this.grow.withFullScale(() => {
        // Render into a corner of the existing drawing buffer (viewport + scissor) instead of
        // resizing it: a resize reallocates the canvas buffers (MSAA, depth, post targets) twice
        // per capture, which Firefox reclaims lazily — memory then grows with every agent turn.
        const region = viewRegion(this.renderer.getDrawingBufferSize(_buffer).x, _buffer.y, px);
        // Restore the camera, fog, sky and decorations before the helpers redraw the normal frame.
        const captureAll = (grabOne: () => string): string[] => {
          try {
            return list.map((view) => {
              renderView(view);
              return grabOne();
            });
          } finally {
            restore();
          }
        };
        if (!region) return this.withTemporarySize(px, px, () => captureAll(() => grab(this.domElement, px, px, 'image/jpeg')));
        const out = (this.viewCanvas ??= document.createElement('canvas'));
        return this.withViewportRegion(region, () => captureAll(() => grabRegion(this.domElement, out, region.x, region.y, region.size, px, 'image/jpeg')));
      });
    } finally {
      restore();
    }
  }

  /**
   * Run `fn` with rendering confined to `region` (drawing-buffer pixels) of
   * the current drawing buffer, then restore the viewport and scissor and
   * redraw the normal frame at once (no flash of the captured views).
   */
  private withViewportRegion<T>(region: { x: number; y: number; size: number }, fn: () => T): T {
    const pr = this.renderer.getPixelRatio() || 1;
    this.renderer.getViewport(_savedViewport);
    this.renderer.getScissor(_savedScissor);
    const scissorTest = this.renderer.getScissorTest();
    // three.js multiplies by the pixel ratio and floors: +0.25 px keeps integers exact.
    const x = (region.x + 0.25) / pr;
    const y = (region.y + 0.25) / pr;
    const s = (region.size + 0.25) / pr;
    this.renderer.setViewport(x, y, s, s);
    this.renderer.setScissor(x, y, s, s);
    this.renderer.setScissorTest(true);
    try {
      return fn();
    } finally {
      this.renderer.setViewport(_savedViewport.x, _savedViewport.y, _savedViewport.z, _savedViewport.w);
      this.renderer.setScissor(_savedScissor.x, _savedScissor.y, _savedScissor.z, _savedScissor.w);
      this.renderer.setScissorTest(scissorTest);
      this.needsDraw = true;
      try {
        this.draw(true);
      } catch (e) {
        log.warn(`redraw after capture failed: ${errorMessage(e)}`);
      }
    }
  }

  /** Run `fn` with the drawing buffer temporarily resized to exactly `w`×`h` pixels. */
  private withTemporarySize<T>(w: number, h: number, fn: () => T): T {
    const pr = this.renderer.getPixelRatio();
    this.renderer.getSize(_size);
    const aspect = this.perspective.aspect;
    const cw = _size.x;
    const ch = _size.y;
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(w, h, false);
    this.bufferCss = [0, 0];
    try {
      return fn();
    } finally {
      this.needsDraw = true;
      this.renderer.setPixelRatio(pr);
      this.renderer.setSize(cw, ch, false);
      this.bufferCss = [0, 0];
      this.perspective.aspect = aspect;
      this.perspective.updateProjectionMatrix();
    }
  }

  /**
   * Resize the drawing buffer (CSS pixels) and camera aspect. The pixel
   * ratio follows the GPU budget: capped per GPU class and so that the
   * drawing buffer never exceeds the budget's pixel count.
   */
  resize(width: number, height: number): void {
    if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return;
    if (this.captureActive) {
      this.pendingResize = [width, height];
      return;
    }
    this.sizeBuffer(width, height);
    this.needsDraw = true;
  }

  /** CSS size the drawing buffer was last set for (see {@link sizeBuffer}). */
  private bufferCss: [number, number] = [0, 0];

  /** The drawing buffer and camera for `width`×`height` CSS pixels (no frame is requested). */
  private sizeBuffer(width: number, height: number): void {
    this.cssWidth = width;
    this.cssHeight = height;
    const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
    // While the view moves under the split studio chain the scene pass takes the adaptive scale (see syncSceneScale); the frame keeps its size.
    const viaPass = this.scalesViaPass();
    const ss = this.supersample();
    const budget = ss > 1 ? { pixelRatioCap: this.budget.pixelRatioCap * ss, maxPixels: Math.max(this.budget.maxPixels, ULTRA_MAX_PIXELS) } : this.budget;
    const ratio = effectivePixelRatio(Math.min(dpr, this.ratioCap) * ss * (viaPass ? 1 : this.adaptive.scale), width, height, budget);
    // Setting a canvas size again, even to the same value, clears and reallocates its buffer: only a change goes through.
    const same = ratio === this.renderer.getPixelRatio() && this.bufferCss[0] === width && this.bufferCss[1] === height;
    if (!same) {
      if (ratio !== this.renderer.getPixelRatio()) this.renderer.setPixelRatio(ratio);
      this.renderer.setSize(width, height, false);
      this.bufferCss = [width, height];
    }
    this.perspective.aspect = width / height;
    this.perspective.updateProjectionMatrix();
  }

  /**
   * Supersampling of the realtime ultra tier on a discrete GPU (1: none). The tier's temporal resolve and occlusion run on a
   * drawing buffer {@link ULTRA_SUPERSAMPLE} times the display's (within {@link ULTRA_MAX_PIXELS}), which the browser filters
   * down to the canvas: thin edges, far roofs and foliage resolve over more samples than one per pixel, which is what ultra
   * buys over high. Adaptive resolution may take the extra pixels back, never more (its floor is the display's own size).
   * Not on the split chains of heavy worlds (their motion phase is the light one for a reason), not in low-memory mode.
   */
  private supersample(): number {
    const q = this.qualityPlan;
    if (this.gpu.tier !== 'discrete' || this.lowMemory || q.quality !== 'realtime' || q.tier !== 'ultra' || q.moveEffects !== null) return 1;
    if ((globalThis as { __AETHER_SUPERSAMPLE?: boolean }).__AETHER_SUPERSAMPLE === false) return 1;
    return ULTRA_SUPERSAMPLE;
  }

  /** The adaptive scale is applied to the scene pass of the light chain (upsampled and sharpened in its composite), not to the drawing buffer. */
  private scalesViaPass(): boolean {
    // A realtime tier without a lighter chain (moveEffects null) scales the same way when its chain has no pre-pass: a step of
    // adaptive resolution then moves the scene pass's target, not the canvas (a canvas resize cost 35-130 ms on an Intel iGPU).
    const moving = this.qualityPlan.moveEffects === null || !this.atRest;
    return moving && !this.captureActive && this.post?.sceneScalable === true;
  }

  /** Whether the drawing buffer was last sized for the scene pass taking the adaptive scale. */
  private viaPassApplied = false;

  /** Keep the scene pass at the adaptive scale (and the scaler's floor) of the way the scale is applied. */
  private syncSceneScale(): void {
    const via = this.scalesViaPass();
    const ss = this.supersample();
    const lowered = this.adaptive.setFloor(via ? passFloorOf(this.motionProfile, this.gpu.tier, this.tierChoice === 'ultra') : ss > 1 ? 1 / ss : undefined);
    if (lowered || via !== this.viaPassApplied) {
      this.viaPassApplied = via;
      // Called while drawing: the buffer follows without asking for another frame (that would count as the view moving, and a
      // view that rests would never rest).
      if (!this.captureActive) this.sizeBuffer(this.cssWidth, this.cssHeight);
    }
    const k = via ? this.adaptive.scale : 1;
    setTextureLodBias(lodBiasFor(k));
    // The planar water mirror and the scene backdrop are sized from the drawing buffer: they follow the scene pass.
    this.materials.mirror.mirror.scale = this.captureActive ? captureFlags().mirrorScale : MIRROR_SCALE * k;
    this.materials.backdrop.scale = k;
    const post = this.post;
    if (!post?.sceneScalable) return;
    this.renderer.getDrawingBufferSize(_size);
    post.setSceneScale(k, _size.x, _size.y);
  }

  /** True while the world uses scatter fields or virtual geometry (cheap). */
  get scaleGeometryActive(): boolean {
    return this.sync.scaleGeometryActive;
  }

  /** Frame statistics and resource counts. */
  stats(): RenderStats {
    const info = this.renderer.info;
    const fields = this.sync.fieldStats();
    const virtual = this.sync.virtualStats();
    return {
      fps: Math.round(this.frameStats.fps * 10) / 10,
      frameMs: Math.round(this.frameStats.frameMs * 100) / 100,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      geometries: info.memory.geometries ?? 0,
      textures: info.memory.textures ?? 0,
      entities: this.sync.entityCount,
      instances: this.sync.instanceCount,
      resolutionScale: this.adaptive.scale,
      performanceLevel: this.governor.level,
      batchedDrawsSaved: this.sync.batchStats().drawCallsSaved,
      sceneTriangles: this.sync.sceneTriangles() + (this.voxelLayer?.stats().triangles ?? 0),
      fieldInstances: fields.instances,
      fieldDrawn: fields.drawnInstances,
      virtualInstances: virtual.instances,
      virtualSourceTriangles: virtual.sourceTriangles,
      virtualDrawnTriangles: virtual.drawnTriangles,
    };
  }

  /** GPU memory picture (cheap; no GPU readback). */
  memoryStats(): RenderMemoryStats {
    const info = this.renderer.info;
    const ratio = this.renderer.getPixelRatio();
    const w = Math.round(this.cssWidth * ratio);
    const h = Math.round(this.cssHeight * ratio);
    const edges = this.env.shadowMapEdges;
    const shadow = edges.length > 0 ? Math.max(...edges) : 0;
    return {
      gpuTier: this.gpu.tier,
      gpu: this.gpu.description,
      lowMemory: this.lowMemory,
      pixelRatio: ratio,
      drawingBuffer: [w, h],
      shadowMapSize: shadow,
      post: this.post !== null,
      geometries: info.memory.geometries ?? 0,
      textures: info.memory.textures ?? 0,
      cachedGeometries: this.geometries.size,
      materials: this.materials.size,
      generatorCacheMB: Math.round(((this.generatorCache?.bytes ?? 0) / (1024 * 1024)) * 10) / 10,
      estimatedGpuMB: Math.round(estimateFramebufferMB(w, h, this.post !== null || !this.lowMemory) + edges.reduce((sum, e) => sum + estimateShadowMB(e), 0)),
      texturesMB: Math.round(((info.memory as { texturesSize?: number }).texturesSize ?? 0) / 104857.6) / 10,
      textureBreakdownMB: breakdownMB(textureBreakdown(this.renderer)),
      compression: { state: this.compression.state, reason: this.compression.reason, formats: this.compression.support ? supportLabel(this.compression.support) : null, setupMs: this.compression.setupMs },
    };
  }

  /** Component overlays live under entity objects: collect them so captures can hide them. */
  private editComponentGroups(): Object3D[] {
    const out: Object3D[] = [];
    this.sync.root.traverse((o) => {
      if (o.name === 'edit:components') out.push(o);
    });
    return out;
  }

  /** Dispose every GPU resource, control and listener. The renderer is unusable afterwards. */
  dispose(): void {
    if (this.disposed) return;
    if (this.terrainSkirt) {
      this.scene.remove(this.terrainSkirt.mesh);
      disposeSkirt(this.terrainSkirt.mesh);
      this.terrainSkirt = null;
    }
    if (this.loadingScreen) workerScheduler().setPaused('first-picture', false);
    this.endLiveEnvironment();
    clearInterval(this.cpuReleaseTimer);
    this.compileTextures.dispose();
    this.presentation.dispose();
    this.preparation.dispose();
    this.programs.dispose();
    this.firstDraws.dispose();
    this.programCache?.dispose();
    this.releaseShaders();
    this.gpuCost.dispose();
    this.fx.dispose();
    this.capture?.end();
    this.capture = null;
    this.disposed = true;
    this.sampleWorker?.terminate();
    this.sampleWorker = null;
    this.uninstallGpuLog?.();
    this.uninstallGpuLog = null;
    this.pathOverlay.dispose();
    this.domElement.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('pointerdown', this.onUserCamera);
    this.domElement.removeEventListener('wheel', this.onUserCamera);
    this.gizmo?.dispose();
    this.gizmo = null;
    this.archView.dispose();
    this.lightmap.dispose();
    this.lightVolume.dispose();
    this.contact.dispose();
    this.editOverlay.dispose();
    this.proof.dispose();
    this.ghostRun.dispose();
    this.proofSync?.dispose();
    this.proofSync = null;
    this.blueprint.dispose();
    this.dropPost();
    this.captureTargets.dispose();
    if (this.encodeCanvas) {
      this.encodeCanvas.width = 0;
      this.encodeCanvas.height = 0;
      this.encodeCanvas = null;
    }
    if (this.viewCanvas) {
      // Release the 2D backing store now rather than at GC time.
      this.viewCanvas.width = 0;
      this.viewCanvas.height = 0;
      this.viewCanvas = null;
    }
    this.generatorCache?.clear();
    this.compute?.dispose();
    this.genPool?.dispose();
    this.uploadStreamer?.dispose();
    this.rig.dispose();
    this.sync.dispose();
    this.lampSlots.dispose();
    this.ghost.dispose();
    this.voxelLayer?.dispose();
    this.voxelLayer = null;
    disposeProfileTextures();
    this.highlighter.dispose();
    this.debug.dispose();
    this.avatar.dispose();
    this.env.dispose();
    resetWater();
    this.materials.dispose();
    this.geometries.dispose();
    this.characters.dispose();
    this.models.dispose();
    this.compression.dispose();
    this.textures.dispose();
    this.scene.clear();
    // The device's pending lost / error-scope promises keep the renderer alive; the callback must not keep this object alive too.
    this.renderer.onDeviceLost = () => undefined;
    this.renderer.dispose().catch((e: unknown) => log.warn(`renderer dispose failed: ${errorMessage(e)}`));
  }
}
