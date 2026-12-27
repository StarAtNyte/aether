import { describe, expect, it } from 'vitest';
import { Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, Texture } from 'three';
import { nightAt, prepareBakedLight, type GltfParserLike } from '../src/materials/baked-hours';

describe('rooms baked for day and night', () => {
  it('shows the day at noon, the night at midnight, and blends between', () => {
    expect(nightAt(12)).toBe(0);
    expect(nightAt(17)).toBe(0);
    expect(nightAt(0)).toBe(1);
    expect(nightAt(23)).toBe(1);
    expect(nightAt(19)).toBeGreaterThan(0.2);
    expect(nightAt(19)).toBeLessThan(0.8);
    expect(nightAt(6.2)).toBeGreaterThan(nightAt(7));
  });

  it('replaces only unlit materials that carry a night bake, once per material', async () => {
    const lit = new MeshStandardMaterial();
    const plain = new MeshBasicMaterial({ map: new Texture() });
    const both = new MeshBasicMaterial({ map: new Texture(), transparent: true });
    const unlit = { KHR_materials_unlit: {} };
    const parser: GltfParserLike = {
      json: { materials: [{}, { extensions: unlit }, { extensions: unlit, emissiveTexture: { index: 7 } }] },
      associations: new Map<unknown, { materials?: number }>([[lit, { materials: 0 }], [plain, { materials: 1 }], [both, { materials: 2 }]]),
      getDependency: async (_type, index) => Object.assign(new Texture(), { name: `t${index}` }),
    };
    const meshes = [lit, plain, both, both].map((m) => new Mesh(undefined, m));
    await prepareBakedLight(new Group().add(...meshes), parser);
    expect(meshes[0]!.material).toBe(lit);
    expect(meshes[1]!.material).toBe(plain);
    expect(plain.map!.userData['aetherFullSize']).toBe(true);
    expect(meshes[2]!.material).not.toBe(both);
    expect(meshes[2]!.material).toBe(meshes[3]!.material);
    expect((meshes[2]!.material as unknown as MeshBasicMaterial).transparent).toBe(true);
  });
});
