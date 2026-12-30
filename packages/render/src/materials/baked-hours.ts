/**
 * Rooms whose light is baked twice (scripts/blender/aha3d): an unlit glTF material carries the day in its base colour
 * texture and the night, lamps lit, in its emissive texture. Daylight is dimmed and coloured by the sky's hour and the lamps
 * come up as it fades. The sun's direction is the bake's: patches of sun change colour and strength but do not move.
 */
import type { HemisphereLight, Material, MeshBasicMaterial, Object3D, Texture } from 'three';
import { Color, Mesh } from 'three';
import { MeshBasicNodeMaterial, type Node } from 'three/webgpu';
import { texture, uniform, uv } from 'three/tsl';

/** The parts of three's `GLTFParser` that are read here. */
export interface GltfParserLike {
  json: { materials?: { emissiveTexture?: { index: number }; extensions?: Record<string, unknown> }[] };
  associations: Map<unknown, { materials?: number }>;
  getDependency(type: 'texture', index: number): Promise<Texture>;
}

/** Daylight's colour and strength, and the lamps' strength, shared by every baked room on the page. */
export const daylight = uniform(new Color(1, 1, 1));
const lamps = uniform(0);

/** Daylight through the windows at an hour, against the baked day: [hour, r, g, b] in linear light. */
const DAYLIGHT: readonly (readonly [number, number, number, number])[] = [
  [4.5, 0, 0, 0],
  [5.75, 0.07, 0.09, 0.15], // blue hour
  [6.75, 0.5, 0.4, 0.38], // sunrise
  [8.5, 0.92, 0.88, 0.84],
  [11, 1, 1, 1],
  [15.5, 1, 1, 1],
  [17.25, 1, 0.87, 0.68], // golden hour
  [18.5, 0.62, 0.4, 0.26], // sunset
  [19.5, 0.1, 0.11, 0.18], // blue hour
  [20.75, 0, 0, 0],
];

/** Daylight's linear colour at an hour (black at night). */
export function daylightAt(hour: number): [number, number, number] {
  const k = DAYLIGHT.findIndex((s) => s[0] > hour);
  if (k <= 0) return [0, 0, 0];
  const a = DAYLIGHT[k - 1]!, b = DAYLIGHT[k]!;
  const t = (hour - a[0]) / (b[0] - a[0]);
  return [a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t];
}

/** How far the lamps are up at an hour (0 by day, 1 at night). */
export function lampsAt(hour: number): number {
  const ramp = (a: number, b: number): number => {
    const t = Math.max(0, Math.min(1, (hour - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  return hour < 12 ? 1 - ramp(5.25, 7.25) : ramp(17.5, 19.5);
}

/** The hour a baked room shows: the world's own time, all 24 hours of it, else what the sky preset stands for. */
export function bakedHour(env: { sky: string; timeOfDay?: number | null | undefined }): number {
  const h = env.timeOfDay;
  if (env.sky === 'night') return h != null && (h >= 19 || h < 6) ? h : 0;
  if (env.sky === 'sunset') return h != null && h >= 17 && h < 20 ? h : 18.25;
  if (env.sky === 'dawn') return h != null && h >= 5 && h < 8 ? h : 6.75;
  return h ?? 12;
}

/** Light the baked rooms for this hour; cloud dims and cools the daylight. */
export function setBakedLight(hour: number, cloudy = false): void {
  const [r, g, b] = daylightAt(hour);
  if (cloudy) {
    const grey = (r + g + b) / 3;
    daylight.value.setRGB((r * 0.3 + grey * 0.7) * 0.58, (g * 0.3 + grey * 0.7) * 0.63, (b * 0.3 + grey * 0.7) * 0.7);
  } else daylight.value.setRGB(r, g, b);
  lamps.value = Math.max(lampsAt(hour), cloudy ? 0.35 : 0);
}

/** Colour of the lamps in a baked room at night (linear). */
const LAMP_LIGHT = [0.62, 0.42, 0.26] as const;

/**
 * Light whoever walks in a baked room, which would be black there: the room has no live lights, its light is in its (unlit)
 * textures, so `hemi` reaches the person alone. Soft, from above, in the colour of the hour's daylight and lamps.
 */
export function lightBakedRoomPeople(hemi: HemisphereLight): void {
  const d = daylight.value, l = lamps.value;
  hemi.color.setRGB(d.r + LAMP_LIGHT[0] * l, d.g + LAMP_LIGHT[1] * l, d.b + LAMP_LIGHT[2] * l);
  hemi.groundColor.copy(hemi.color).multiplyScalar(0.35);
  hemi.intensity = 4;
}

/** Light the baked rooms as an environment asks: its hour, sky and weather. */
export function lightBakedRooms(env: { sky: string; weather: string; timeOfDay?: number | null | undefined }): void {
  setBakedLight(bakedHour(env), env.sky === 'overcast' || env.weather === 'rain' || env.weather === 'snow');
}

/**
 * Prepare the unlit materials of a loaded model: their textures hold a room's whole light, one texture per surface, so they
 * are never shrunk for an integrated GPU; a material that carries a night bake is replaced by one that adds the two lights.
 */
export async function prepareBakedLight(root: Object3D, parser: GltfParserLike): Promise<void> {
  const done = new Map<Material, Promise<Material>>();
  const convert = async (m: MeshBasicMaterial): Promise<Material> => {
    const def = parser.json.materials?.[parser.associations.get(m)?.materials ?? -1];
    if (!m.map || !def?.extensions?.['KHR_materials_unlit']) return m;
    m.map.userData['aetherFullSize'] = true;
    if (!def.emissiveTexture) return m;
    const dark = await parser.getDependency('texture', def.emissiveTexture.index);
    dark.colorSpace = m.map.colorSpace;
    dark.userData['aetherFullSize'] = true;
    const out = new MeshBasicNodeMaterial();
    out.name = m.name;
    out.map = m.map;
    out.side = m.side;
    out.transparent = m.transparent;
    out.depthWrite = m.depthWrite;
    out.alphaTest = m.alphaTest;
    const day = texture(m.map, uv());
    const lit = day.rgb.mul(daylight as unknown as Node<'vec3'>);
    const lamplit = texture(dark, uv()).rgb.mul(lamps);
    // two lights added in display values: 1 - (1 - a)(1 - b) keeps highlights below white
    out.colorNode = lit.oneMinus().mul(lamplit.oneMinus()).oneMinus() as unknown as Node<'vec3'>;
    if (m.transparent || m.alphaTest > 0) out.opacityNode = day.a as unknown as Node<'float'>;
    m.dispose();
    return out;
  };
  const jobs: Promise<void>[] = [];
  root.traverse((o) => {
    if (!(o instanceof Mesh) || Array.isArray(o.material)) return;
    const source = o.material as MeshBasicMaterial;
    let next = done.get(source);
    if (!next) done.set(source, (next = convert(source)));
    jobs.push(next.then((m) => void (o.material = m)));
  });
  await Promise.all(jobs);
}
