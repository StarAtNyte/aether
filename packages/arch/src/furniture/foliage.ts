/**
 * Plants that grow like plants: stems that taper and branch, leaves on stalks in the order of their species, blades with a
 * folded midrib that curl under their own weight. Leaves come in three tones, young to old. Used by the potted plant and
 * the planters.
 */
import { Geom, tube } from '../mesh';

type V3 = readonly [number, number, number];
type Rnd = () => number;

const add = (a: V3, b: V3, k = 1): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** Unit direction from a compass angle and an elevation (radians). */
const aim = (turn: number, rise: number): V3 => [Math.cos(turn) * Math.cos(rise), Math.sin(rise), Math.sin(turn) * Math.cos(rise)];
/** Angle between one leaf and the next up a stem. */
const GOLDEN = 2.39996;

interface Blade {
  length: number;
  width: number;
  /** Half width along the blade, 0 to 1, over t = 0 to 1. */
  outline: (t: number) => number;
  /** Radians the tip hangs below the base direction. */
  droop: number;
  /** Radians each half is lifted from flat about the midrib. */
  fold?: number;
  /** Turn about the leaf's own length (radians), at the base and more towards the tip. */
  roll?: number;
  twist?: number;
  /** Height of the ripple along the edge (m). */
  wave?: number;
  rows?: number;
  /** Where the upper side looks (default: up). */
  face?: V3;
  /** Strips on each side of the midrib. */
  strips?: number;
}

const OVATE = (t: number): number => Math.sin(Math.PI * t ** 0.75) ** 0.85;
const FIDDLE = (t: number): number => Math.sin(Math.PI * t ** 1.45) ** 0.7 * (0.8 + 0.2 * Math.abs(Math.cos(Math.PI * t)));
const LANCE = (t: number): number => Math.sin(Math.PI * t ** 0.9);
const SWORD = (t: number): number => (0.62 + 0.38 * Math.sin(Math.PI * Math.min(1, t * 1.15))) * Math.min(1, (1 - t) * 4.5) ** 0.7;

/** Add one leaf, seen from both sides, that starts at `base` and points along `dir`. With `edge`, its margin goes there. */
function blade(g: Geom, base: V3, dir: V3, o: Blade, edge?: Geom): void {
  const rows = o.rows ?? 4;
  const strips = o.strips ?? 1;
  const flat = o.face ? unit(cross(dir, o.face)) : Math.abs(dir[1]) > 0.97 ? unit(cross(dir, [0.3, 0, 1])) : unit(cross(dir, [0, 1, 0]));
  const lift = cross(flat, dir);
  const across: number[] = [];
  for (let s = -strips; s <= strips; s++) across.push(s / strips);
  if (edge) across.splice(1, 0, -0.84), across.splice(across.length - 1, 0, 0.84);
  const grid: V3[][] = [];
  let c = base;
  for (let j = 0; j <= rows; j++) {
    const t = j / rows;
    const hang = o.droop * t;
    const along = unit(add([dir[0] * Math.cos(hang), dir[1] * Math.cos(hang), dir[2] * Math.cos(hang)], lift, -Math.sin(hang)));
    const roll = (o.roll ?? 0) + (o.twist ?? 0) * t;
    const up0 = cross(flat, along);
    const side = add([flat[0] * Math.cos(roll), flat[1] * Math.cos(roll), flat[2] * Math.cos(roll)], up0, Math.sin(roll));
    const up = cross(side, along);
    const half = Math.max((o.width / 2) * o.outline(t), o.width * 0.015);
    const fold = o.fold ?? 0.3;
    grid.push(across.map((s) => {
      const ripple = (o.wave ?? 0) * Math.sin(t * 13 + (s > 0 ? 1.3 : 0)) * s * s * Math.sin(Math.PI * t);
      return add(add(c, side, s * half * Math.cos(fold)), up, Math.abs(s) * half * Math.sin(fold) + ripple);
    }));
    c = add(c, along, o.length / rows);
  }
  const cols = across.length;
  const at = (j: number, i: number): V3 => (grid[Math.max(0, Math.min(rows, j))] as V3[])[Math.max(0, Math.min(cols - 1, i))] as V3;
  const sides = edge ? [{ to: g, from: 1, till: cols - 2 }, { to: edge, from: 0, till: 1 }, { to: edge, from: cols - 2, till: cols - 1 }] : [{ to: g, from: 0, till: cols - 1 }];
  for (const { to, from, till } of sides) {
    for (const face of [1, -1]) {
      const first = to.vertexCount;
      for (let j = 0; j <= rows; j++) {
        for (let i = from; i <= till; i++) {
          const n = unit(cross(add(at(j + 1, i), at(j - 1, i), -1), add(at(j, i + 1), at(j, i - 1), -1)));
          const p = at(j, i);
          to.vertex(p[0], p[1], p[2], -n[0] * face, -n[1] * face, -n[2] * face, (across[i] as number) * o.width * 0.5, (j / rows) * o.length);
        }
      }
      const w = till - from + 1;
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i + 1 < w; i++) {
          const a = first + j * w + i;
          if (face > 0) to.tri(a, a + 1, a + w + 1).tri(a, a + w + 1, a + w);
          else to.tri(a, a + w + 1, a + 1).tri(a, a + w, a + w + 1);
        }
      }
    }
  }
}

/** A grown stem: points from `from`, first along `dir`, wandering and bending towards the light. */
function stem(from: V3, dir: V3, length: number, bend: number, rnd: Rnd, steps = 6): V3[] {
  const path: V3[] = [from];
  let d = dir;
  for (let j = 0; j < steps; j++) {
    d = unit([d[0] + (rnd() - 0.5) * 0.22, d[1] + bend / steps, d[2] + (rnd() - 0.5) * 0.22]);
    path.push(add(path[path.length - 1] as V3, d, length / steps));
  }
  return path;
}

/** Point and direction at `t` (0 to 1) of a path. */
function along(path: readonly V3[], t: number): { at: V3; dir: V3 } {
  const k = Math.min(path.length - 2, Math.floor(t * (path.length - 1)));
  const a = path[k] as V3;
  const d = add(path[k + 1] as V3, a, -1);
  return { at: add(a, d, t * (path.length - 1) - k), dir: unit(d) };
}

const taper = (path: readonly V3[], r0: number, r1: number): number[] => path.map((_, j) => r0 + ((r1 - r0) * j) / (path.length - 1));

export interface Grown {
  stems: Geom;
  /** Leaves by age: young, grown, old. */
  leaves: [Geom, Geom, Geom];
  /** The pale margin of a snake plant's leaves. */
  margin: Geom;
}

/** Colours of the three leaf ages, and of the wood, per species. */
export const LEAF_TONES: Record<string, { leaves: [string, string, string]; wood: string; roughness: number }> = {
  fig: { leaves: ['#6f9440', '#476f30', '#365a2a'], wood: '#75604a', roughness: 0.42 },
  olive: { leaves: ['#9aa67c', '#7b8a62', '#616f4e'], wood: '#85796a', roughness: 0.62 },
  snake: { leaves: ['#5f7d4c', '#48663d', '#3a5535'], wood: '#75604a', roughness: 0.45 },
  palm: { leaves: ['#719a42', '#4f7a35', '#3f652e'], wood: '#6d8446', roughness: 0.5 },
};

/** Grow a potted plant of `species` from soil height `y0` to about `H`, out of a pot of radius `potR`. */
export function growPotted(species: string, y0: number, H: number, potR: number, rnd: Rnd): Grown {
  const out: Grown = { stems: new Geom(), leaves: [new Geom(), new Geom(), new Geom()], margin: new Geom() };
  const tall = H - y0;
  const tone = (age: number): Geom => out.leaves[Math.max(0, Math.min(2, Math.floor(age * 3 + (rnd() - 0.5) * 0.9)))] as Geom;
  if (species === 'snake') {
    const n = 11 + Math.floor(rnd() * 4);
    for (let k = 0; k < n; k++) {
      const a = k * GOLDEN;
      const ring = Math.sqrt((k + 0.5) / n);
      const length = tall * (1 - ring * 0.45) * (0.88 + rnd() * 0.12);
      const base: V3 = [Math.cos(a) * ring * potR * 0.6, y0 - 0.01, Math.sin(a) * ring * potR * 0.6];
      blade(tone(rnd()), base, aim(a, Math.PI / 2 - 0.05 - ring * 0.2), { length, width: 0.045 + 0.02 * rnd() + length * 0.02, outline: SWORD, droop: 0.1 * rnd(), fold: 0.38, roll: rnd() * 3, twist: 0.5 + rnd() * 0.7, wave: 0.004, rows: 10 }, out.margin);
    }
  } else if (species === 'palm') {
    const fronds = H < 0.9 ? 5 : 10;
    for (let k = 0; k < fronds; k++) {
      const a = k * GOLDEN;
      const age = k / fronds; // the young ones stand in the middle
      const length = tall * (0.88 + rnd() * 0.1);
      const path: V3[] = [[Math.cos(a) * 0.015, y0 - 0.02, Math.sin(a) * 0.015]];
      for (let j = 0; j < 12; j++) path.push(add(path[j] as V3, aim(a, 1.53 - age * 0.2 - (j / 12) ** 2 * (0.75 + age * 1.0)), length / 12));
      out.stems.merge(tube(path, taper(path, 0.0055, 0.0015), 5));
      const pairs = H < 0.9 ? 12 : 17;
      for (let j = 0; j < pairs; j++) {
        const t = 0.3 + (0.7 * (j + 0.5)) / pairs;
        const { at, dir } = along(path, t);
        const side = unit(cross(dir, [0, 1, 0]));
        const size = length * 0.25 * Math.sin(Math.PI * (0.22 + 0.72 * ((t - 0.3) / 0.7))) ** 0.8;
        for (const s of [-1, 1]) {
          const d = unit(add(add([dir[0] * 0.75, dir[1] * 0.75 + 0.12, dir[2] * 0.75], side, s), [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5], 0.16));
          blade(tone(age), at, d, { length: size, width: 0.012 + size * 0.05, outline: LANCE, droop: 0.5 + rnd() * 0.5, fold: 0.35, rows: 3 });
        }
      }
    }
  } else if (species === 'olive') {
    const trunk = stem([0, y0 - 0.03, 0], unit([0.08, 1, 0.05]), tall * 0.48, 0.3, rnd);
    out.stems.merge(tube(trunk, taper(trunk, 0.011 + tall * 0.008, 0.008 + tall * 0.004), 8));
    const limbs = 8;
    for (let k = 0; k < limbs; k++) {
      const from = along(trunk, k === 0 ? 1 : 0.7 + (0.3 * k) / limbs);
      const limb = stem(from.at, k === 0 ? aim(0, 1.4) : aim(k * GOLDEN, 0.55 + rnd() * 0.45), tall * (k === 0 ? 0.36 : 0.28 + rnd() * 0.06), 0.55, rnd, 5);
      out.stems.merge(tube(limb, taper(limb, 0.006, 0.002), 5));
      for (let q = 0; q < 4; q++) {
        const off = along(limb, 0.3 + q * 0.2);
        const twig = q === 3 ? limb.slice(-3) : stem(off.at, unit(add(aim(k + q * GOLDEN, 0.35), off.dir, 0.5)), tall * 0.13, -0.25, rnd, 3);
        if (q < 3) out.stems.merge(tube(twig, 0.0016, 3));
        const pairs = 7;
        for (let j = 0; j < pairs; j++) {
          const p = along(twig, (j + 0.6) / pairs);
          const across = unit(cross(p.dir, aim(j * 1.57, 0.2)));
          for (const s of [-1, 1]) blade(tone(1 - j / pairs), p.at, unit(add(add([p.dir[0] * 0.8, p.dir[1] * 0.8, p.dir[2] * 0.8], across, s), [0, rnd() - 0.4, 0], 0.3)), { length: 0.058 + rnd() * 0.026, width: 0.0175, outline: LANCE, droop: 0.25, fold: 0.2, roll: rnd() - 0.5, rows: 2 });
        }
      }
    }
  } else {
    // Fiddle-leaf fig: one to three slim stems, big leathery leaves spiralling up them, the youngest upright at the top.
    const canes = tall > 0.7 ? 3 : tall > 0.4 ? 2 : 1;
    const scale = Math.min(1, 0.45 + tall * 0.5);
    for (let c = 0; c < canes; c++) {
      const a = c * 2.1 + rnd();
      const length = tall * (1 - c * 0.2) - 0.1 * scale;
      const cane = stem([Math.cos(a) * potR * 0.25, y0 - 0.03, Math.sin(a) * potR * 0.25], aim(a, 1.52 - c * 0.07), length, 0.25, rnd, 7);
      out.stems.merge(tube(cane, taper(cane, 0.0115 * scale, 0.005 * scale), 8));
      const n = Math.max(9, Math.round((length / scale) * 19));
      for (let k = 0; k < n; k++) {
        const t = 0.2 + (0.8 * (k + 0.5)) / n;
        const p = along(cane, t);
        const turn = a + k * GOLDEN + (rnd() - 0.5) * 0.4;
        const rise = 0.05 + 1.15 * t ** 2.2 + (rnd() - 0.5) * 0.25;
        const stalk = add(p.at, aim(turn, rise + 0.3), 0.045 * scale);
        out.stems.merge(tube([p.at, stalk], 0.0026 * scale, 4));
        const size = (0.22 + rnd() * 0.08) * scale * (t > 0.92 ? 0.65 : 1);
        blade(tone(1 - t), stalk, aim(turn, rise), { length: size, width: size * 0.66, outline: FIDDLE, droop: 0.35 + (1 - t) * 0.55 + rnd() * 0.25, fold: 0.16 + rnd() * 0.12, roll: (rnd() - 0.5) * 0.5, wave: size * 0.035, rows: 5, strips: 2 });
      }
    }
  }
  return out;
}

/** Colours of a clipped shrub: young leaves, grown leaves, and the shade inside. */
export const SHRUB_TONES: [string, string, string] = ['#6d8f45', '#4b7034', '#34502a'];

/** A clipped shrub round `c`: small leaves in sprays all over a dark inside. Fills [young, grown, inside]. */
export function growShrub(to: [Geom, Geom, Geom], c: V3, r: number, leaves: number, rnd: Rnd): void {
  for (let k = 0; k < leaves; k++) {
    // even over the ball, a little irregular, none underneath
    const rise = Math.asin(1 - (1.62 * (k + 0.5)) / leaves);
    const out = aim(k * GOLDEN, rise);
    const deep = r * (0.78 + 0.2 * rnd());
    const at: V3 = [c[0] + out[0] * deep, c[1] + out[1] * deep * 0.85, c[2] + out[2] * deep];
    // each leaf lies over its neighbours, face outwards, its tip a little proud
    const lie = unit(cross(out, [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5]));
    const face = unit(add(out, [rnd() - 0.5, rnd() - 0.2, rnd() - 0.5], 0.8));
    const length = 0.055 + rnd() * 0.03;
    blade(to[deep > r * 0.9 ? 0 : 1], add(at, lie, -length / 2), unit(add(lie, out, 0.25 + rnd() * 0.5)), { length, width: length * 0.62, outline: OVATE, droop: 0.5, fold: 0.25, face, rows: 2 });
  }
}

/** A tuft of `n` arching grass blades. */
export function growGrass(to: Geom, c: V3, height: number, n: number, rnd: Rnd): void {
  for (let k = 0; k < n; k++) {
    const a = k * GOLDEN;
    blade(to, add(c, aim(a, 0), 0.03 * rnd()), aim(a, 1.5 - rnd() * 0.35), { length: height * (0.7 + rnd() * 0.45), width: 0.008, outline: (t) => 1 - t ** 3, droop: 0.4 + rnd() * 1.1, fold: 0.4, rows: 4 });
  }
}

/** A small open flower of five petals facing `dir`. */
export function growFlower(to: Geom, at: V3, dir: V3, r: number): void {
  const side = Math.abs(dir[1]) > 0.97 ? ([1, 0, 0] as V3) : unit(cross(dir, [0, 1, 0]));
  const other = cross(dir, side);
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2;
    blade(to, at, unit(add(add([side[0] * Math.cos(a), side[1] * Math.cos(a), side[2] * Math.cos(a)], other, Math.sin(a)), dir, 0.55)), { length: r, width: r * 0.95, outline: OVATE, droop: 0.5, fold: 0.15, rows: 2 });
  }
}
