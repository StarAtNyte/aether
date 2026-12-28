/**
 * Find surfaces that flicker through each other: two visible faces of different material, or of different entities, that lie
 * in one plane, face the same way and overlap. Generates every procedural and primitive entity of a template world.
 *
 *   npx tsx scripts/coplanar-audit.ts casa-patio [more slugs...]
 */
import { readFileSync } from 'node:fs';
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import type { EntityId, WorldDoc } from '@aether/core';
import { generate, primitiveOutput, type GeneratorOutput } from '@aether/procgen';
import { coplanarLifts } from '../packages/render/src/sync/coplanar';

/** Planes closer than this (m) fight: positions are drawn on a grid of about 1 mm. */
const GAP = 0.0015;
/** Smallest shared area (m2) reported. */
const AREA = 0.0008;

interface Tri { p: number[]; n: Vector3; d: number; entity: string; part: number; mat: string }

function worldMatrix(world: WorldDoc, id: EntityId): Matrix4 {
  const m = new Matrix4();
  for (let e = world.entities[id], k = 0; e && k < 32; e = e.parent ? world.entities[e.parent] : undefined, k++) {
    const t = e.transform, r = t.rotation.map((x) => (x * Math.PI) / 180) as [number, number, number];
    m.premultiply(new Matrix4().compose(new Vector3(...t.position), new Quaternion().setFromEuler(new Euler(...r)), new Vector3(...t.scale)));
  }
  return m;
}

/** Overlap of two triangles projected along the main axis of their normal (Sutherland-Hodgman): the shared polygon. */
function overlap(a: number[], b: number[], n: Vector3): { area: number; at: Vector3 } {
  const ax = [Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)], k = ax.indexOf(Math.max(...ax)), u = (k + 1) % 3, v = (k + 2) % 3;
  let poly = [0, 1, 2].map((i) => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]] as number[]);
  const q = [0, 1, 2].map((i) => [b[i * 3 + u]!, b[i * 3 + v]!]);
  const turn = Math.sign((q[1]![0]! - q[0]![0]!) * (q[2]![1]! - q[0]![1]!) - (q[1]![1]! - q[0]![1]!) * (q[2]![0]! - q[0]![0]!));
  for (let i = 0; i < 3 && poly.length > 2; i++) {
    const s = q[i]!, e = q[(i + 1) % 3]!, side = (p: number[]): number => turn * ((e[0]! - s[0]!) * (p[v]! - s[1]!) - (e[1]! - s[1]!) * (p[u]! - s[0]!));
    const out: number[][] = [];
    poly.forEach((p, j) => {
      const c = poly[(j + 1) % poly.length]!, sp = side(p), sc = side(c);
      if (sp >= 0) out.push(p);
      if (sp >= 0 !== sc >= 0) out.push(p.map((x, w) => x + ((c[w]! - x) * sp) / (sp - sc)));
    });
    poly = out;
  }
  const at = new Vector3();
  if (poly.length < 3) return { area: 0, at };
  let area = 0;
  poly.forEach((p, j) => {
    const c = poly[(j + 1) % poly.length]!;
    area += p[u]! * c[v]! - p[v]! * c[u]!;
    at.add(new Vector3(...p));
  });
  return { area: Math.abs(area) / 2 / ax[k]!, at: at.divideScalar(poly.length) };
}

/** Whether `o` lies inside something: the first face met along `dir` is seen from behind. */
function buried(tris: Tri[], o: Vector3, dir: Vector3): boolean {
  let best = Infinity, behind = false;
  for (const t of tris) {
    const dn = t.n.dot(dir);
    if (Math.abs(dn) < 1e-6) continue;
    const s = (t.d - t.n.dot(o)) / dn;
    if (s <= 0 || s >= best) continue;
    const x = o.x + dir.x * s, y = o.y + dir.y * s, z = o.z + dir.z * s, p = t.p;
    let inside = true;
    for (let i = 0; i < 3 && inside; i++) {
      const a = i * 3, b = ((i + 1) % 3) * 3, ex = p[b]! - p[a]!, ey = p[b + 1]! - p[a + 1]!, ez = p[b + 2]! - p[a + 2]!, wx = x - p[a]!, wy = y - p[a + 1]!, wz = z - p[a + 2]!;
      inside = t.n.x * (ey * wz - ez * wy) + t.n.y * (ez * wx - ex * wz) + t.n.z * (ex * wy - ey * wx) >= -1e-9;
    }
    if (inside) { best = s; behind = dn > 0; }
  }
  return behind;
}

for (const slug of process.argv.slice(2)) {
  const world = (JSON.parse(readFileSync(`apps/studio/public/templates/worlds/${slug}.json`, 'utf8')) as { world: WorldDoc }).world;
  const lifts = coplanarLifts(world);
  const tris: Tri[] = [];
  for (const [id, e] of Object.entries(world.entities)) {
    if (e.template || e.visible === false || (e.shape.kind !== 'procedural' && e.shape.kind !== 'primitive')) continue;
    let out: GeneratorOutput;
    try {
      out = e.shape.kind === 'procedural' ? await generate(e.shape, world) : primitiveOutput(e.shape, e.material);
    } catch { continue; }
    // Plants and other soft shapes have no flat faces to share.
    if (out.stats.triangles > 60_000) continue;
    const m = worldMatrix(world, id as EntityId);
    m.premultiply(new Matrix4().makeTranslation(0, lifts.get(id as EntityId) ?? 0, 0));
    out.parts.forEach((part, k) => {
      if ((part.material as { alphaTest?: number }).alphaTest) return;
      const v = new Vector3(), P = part.positions, I = part.indices;
      for (let i = 0; i < I.length; i += 3) {
        const p: number[] = [];
        for (let c = 0; c < 3; c++) { v.fromArray(P, I[i + c]! * 3).applyMatrix4(m); p.push(v.x, v.y, v.z); }
        const n = new Vector3(p[3]! - p[0]!, p[4]! - p[1]!, p[5]! - p[2]!).cross(new Vector3(p[6]! - p[0]!, p[7]! - p[1]!, p[8]! - p[2]!));
        if (n.length() / 2 < 1e-5) continue;
        n.normalize();
        tris.push({ p, n, d: n.x * p[0]! + n.y * p[1]! + n.z * p[2]!, entity: id, part: k, mat: JSON.stringify(part.material) + JSON.stringify(e.material ?? '') });
      }
    });
  }
  const planes = new Map<string, Tri[]>();
  for (const t of tris) {
    const k = [t.n.x, t.n.y, t.n.z].map((x) => Math.round(x * 200)).join();
    (planes.get(k) ?? planes.set(k, []).get(k)!).push(t);
  }
  const found = new Map<string, { area: number; at: Vector3 }>();
  for (const list of planes.values()) {
    list.sort((a, b) => a.d - b.d);
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      for (let j = i + 1; j < list.length && list[j]!.d - a.d < GAP; j++) {
        const b = list[j]!;
        if (a.mat === b.mat || (a.entity === b.entity && a.part === b.part)) continue;
        let apart = false;
        for (let c = 0; c < 3 && !apart; c++) apart = Math.max(a.p[c]!, a.p[c + 3]!, a.p[c + 6]!) < Math.min(b.p[c]!, b.p[c + 3]!, b.p[c + 6]!) - GAP || Math.max(b.p[c]!, b.p[c + 3]!, b.p[c + 6]!) < Math.min(a.p[c]!, a.p[c + 3]!, a.p[c + 6]!) - GAP;
        if (apart) continue;
        const o = overlap(a.p, b.p, a.n);
        if (o.area < AREA / 4) continue;
        const kind = (t: Tri): string => { const s = world.entities[t.entity as EntityId]!.shape as { generator?: string; kind: string }; return `${s.generator ?? s.kind}:${t.part}`; };
        if (buried(tris, o.at.clone().addScaledVector(a.n, GAP * 1.5), a.n.clone().add(new Vector3(0.0131, 0.0173, 0.0117)).normalize())) continue;
        const key = `${[kind(a), kind(b)].sort().join(' | ')} | ${a.entity} | ${b.entity} | n ${[a.n.x, a.n.y, a.n.z].map((x) => x.toFixed(1)).join()}`;
        const f = found.get(key);
        if (f) f.area += o.area;
        else found.set(key, o);
      }
    }
  }
  const rows = [...found].filter(([, f]) => f.area >= AREA).sort((a, b) => b[1].area - a[1].area);
  console.log(`${slug}: ${tris.length} faces, ${rows.length} pairs in one plane`);
  for (const [k, f] of rows) console.log(`  ${f.area.toFixed(4)} m2 at ${f.at.toArray().map((x) => x.toFixed(2)).join()} ${k}`);
}
