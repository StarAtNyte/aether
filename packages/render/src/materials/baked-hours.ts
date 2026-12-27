/**
 * Rooms whose light is baked twice (scripts/blender/aha3d): an unlit glTF material carries the day in its base colour
 * texture and the night, lamps lit, in its emissive texture. The sky's hour blends the two, and a low sun warms the day.
 */
import type { Material, MeshBasicMaterial, Object3D, Texture } from 'three';
import { Color, Mesh } from 'three';
import { MeshBasicNodeMaterial, type Node } from 'three/webgpu';
import { mix, texture, uniform, uv } from 'three/tsl';

/** The parts of three's `GLTFParser` that are read here. */
export interface GltfParserLike {
  json: { materials?: { emissiveTexture?: { index: number }; extensions?: Record<string, unknown> }[] };
  associations: Map<unknown, { materials?: number }>;
  getDependency(type: 'texture', index: number): Promise<Texture>;
}

const night = uniform(0);
const warmth = uniform(new Color(1, 1, 1));

/** How much of the night bake shows at an hour (0 by day, 1 at night, blending through dusk and dawn). */
export function nightAt(hour: number): number {
  const ramp = (a: number, b: number): number => {
    const t = Math.max(0, Math.min(1, (hour - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  return hour < 12 ? 1 - ramp(5, 7.5) : ramp(17.75, 20.5);
}

/** Show baked rooms at this hour (shared by every baked room on the page). */
export function setBakedHour(hour: number): void {
  night.value = nightAt(hour);
  // strongest when the sun is low, gone at noon and at night
  const low = Math.exp(-(((hour < 12 ? hour - 6.75 : 18.75 - hour) / 0.9) ** 2));
  warmth.value.setRGB(1, 1 - 0.1 * low, 1 - 0.26 * low);
}

/**
 * Prepare the unlit materials of a loaded model: their textures hold a room's whole light, one texture per surface, so they
 * are never shrunk for an integrated GPU; a material that carries a night bake is replaced by one that blends the two.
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
    out.colorNode = mix(day.rgb.mul(warmth as unknown as Node<'vec3'>), texture(dark, uv()).rgb, night) as unknown as Node<'vec3'>;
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
