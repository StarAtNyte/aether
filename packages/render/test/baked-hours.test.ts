import { describe, expect, it } from 'vitest';
import { Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, Texture } from 'three';
import { bakedHour, daylight, daylightAt, lampsAt, lightBakedRooms, prepareBakedLight, type GltfParserLike } from '../src/materials/baked-hours';

describe('rooms baked for day and night', () => {
  it('is the baked day at noon, lamps only at midnight, and warm in between', () => {
    expect(daylightAt(12)).toEqual([1, 1, 1]);
    expect(lampsAt(12)).toBe(0);
    for (const h of [0, 3, 23]) expect([...daylightAt(h), lampsAt(h)]).toEqual([0, 0, 0, 1]);
    const [r, , b] = daylightAt(18);
    expect(r).toBeGreaterThan(b * 1.5);
    const dusk = daylightAt(19.5);
    expect(dusk[2]).toBeGreaterThan(dusk[0]);
  });

  it('darkens for a night environment and for cloud', () => {
    lightBakedRooms({ sky: 'day', weather: 'clear', timeOfDay: 12 });
    expect(daylight.value.r).toBe(1);
    lightBakedRooms({ sky: 'day', weather: 'rain', timeOfDay: 12 });
    expect(daylight.value.r).toBeLessThan(0.7);
    lightBakedRooms({ sky: 'night', weather: 'clear', timeOfDay: 22 });
    expect(daylight.value.r).toBe(0);
    lightBakedRooms({ sky: 'day', weather: 'clear', timeOfDay: 12 });
  });

  it('follows the time slider through the whole day, whatever the sky preset allows outdoors', () => {
    expect(bakedHour({ sky: 'day', timeOfDay: 22 })).toBe(22);
    expect(bakedHour({ sky: 'day' })).toBe(12);
    expect(lampsAt(bakedHour({ sky: 'night', timeOfDay: 12 }))).toBe(1);
    expect(bakedHour({ sky: 'sunset' })).toBeGreaterThan(17.5);
  });

  it('changes smoothly over the whole day', () => {
    for (let h = 0; h < 24; h += 0.1) {
      const a = [...daylightAt(h), lampsAt(h)], b = [...daylightAt((h + 0.1) % 24), lampsAt((h + 0.1) % 24)];
      a.forEach((v, k) => expect(Math.abs(v - b[k]!)).toBeLessThan(0.1));
    }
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
