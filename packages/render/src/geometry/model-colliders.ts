/**
 * Triangle-mesh colliders from a loaded model (a `model` entity whose physics asks for `trimesh`).
 *
 * The physics package cannot read glTF: without a provider a model collides as a box of its fit size. A baked scene
 * (Cloudwatch Harbour's terrain, stair and houses) needs its real surfaces to stand on, so the simulation asks the
 * renderer, which holds the model, for its triangles in the entity's own frame. Outline shells (back-face materials),
 * transparent cards and skinned meshes are left out: they are not surfaces anyone walks on.
 */
import { BackSide, Matrix4, Vector3, type BufferGeometry, type Material, type Mesh, type Object3D } from 'three';
import type { ColliderDesc } from '@aether/procgen';

/** Most vertices in one trimesh collider (under physics' SHAPE_LIMITS.MAX_TRIMESH_VERTICES). */
export const MODEL_COLLIDER_MAX_VERTICES = 180_000;
/** Most triangles taken from one model (a hostile file cannot ask for millions). */
export const MODEL_COLLIDER_MAX_TRIANGLES = 600_000;

/** In a model over the triangle limit, vertices of a mesh this close (m) become one: far finer than a walk can feel. Doubled until all of it fits. */
const MERGE_DISTANCE = 0.05;

const _m = new Matrix4();
const _inv = new Matrix4();
const _v = new Vector3();

function solid(material: Material | Material[]): boolean {
  const list = Array.isArray(material) ? material : [material];
  return list.some((m) => m.side !== BackSide && !m.transparent && m.visible !== false);
}

/** A mesh's triangles (in `toLocal` space) appended to the running collider lists. */
interface Acc {
  out: ColliderDesc[];
  pos: number[];
  idx: number[];
  triangles: number;
}

function flush(acc: Acc): void {
  if (acc.idx.length === 0) return;
  acc.out.push({ kind: 'trimesh', positions: new Float32Array(acc.pos), indices: new Uint32Array(acc.idx) });
  acc.pos = [];
  acc.idx = [];
}

function addMesh(mesh: Mesh, toLocal: Matrix4, acc: Acc, merge: number): void {
  const geom = mesh.geometry as BufferGeometry;
  const p = geom.getAttribute('position');
  if (!p || p.count === 0 || (p as { array?: ArrayLike<number> }).array?.length === 0) return;
  const index = geom.getIndex();
  if (index && index.array.length === 0) return;
  _m.multiplyMatrices(toLocal, mesh.matrixWorld);
  const triCount = Math.floor((index ? index.count : p.count) / 3);
  if (p.count > MODEL_COLLIDER_MAX_VERTICES) return;
  if (acc.pos.length / 3 + p.count > MODEL_COLLIDER_MAX_VERTICES) flush(acc);
  // where each vertex went: its own place, or that of the first vertex in its grid cell
  const at = new Uint32Array(p.count);
  const cells = new Map<string, number>();
  for (let i = 0; i < p.count; i++) {
    _v.fromBufferAttribute(p, i).applyMatrix4(_m);
    const next = acc.pos.length / 3;
    if (merge) {
      const cell = `${Math.round(_v.x / merge)},${Math.round(_v.y / merge)},${Math.round(_v.z / merge)}`;
      const seen = cells.get(cell);
      if (seen !== undefined) {
        at[i] = seen;
        continue;
      }
      cells.set(cell, next);
    }
    at[i] = next;
    acc.pos.push(_v.x, _v.y, _v.z);
  }
  const done = new Set<string>();
  for (let t = 0; t < triCount && acc.triangles < MODEL_COLLIDER_MAX_TRIANGLES; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => at[index ? index.getX(t * 3 + k) : t * 3 + k] as number) as [number, number, number];
    if (merge) {
      if (a === b || b === c || c === a) continue;
      const key = [a, b, c].sort((x, y) => x - y).join();
      if (done.has(key)) continue;
      done.add(key);
    }
    acc.idx.push(a, b, c);
    acc.triangles++;
  }
}

/**
 * Trimesh collider descriptions of every solid mesh under `root`, in the frame of `entityObject` (the entity's own
 * object: physics places the colliders at the entity's pose). Empty when the model has not loaded.
 */
export function modelColliderDescs(root: Object3D, entityObject: Object3D = root): ColliderDesc[] {
  entityObject.updateWorldMatrix(true, true);
  _inv.copy(entityObject.matrixWorld).invert();
  const meshes: Mesh[] = [];
  let triangles = 0;
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (mesh.isMesh !== true || (o as { isSkinnedMesh?: boolean }).isSkinnedMesh || (o as { isInstancedMesh?: boolean }).isInstancedMesh) return;
    if (!mesh.material || !solid(mesh.material)) return;
    meshes.push(mesh);
    const geom = mesh.geometry as BufferGeometry;
    triangles += ((geom.getIndex() ?? geom.getAttribute('position'))?.count ?? 0) / 3;
  });
  for (let merge = triangles > MODEL_COLLIDER_MAX_TRIANGLES ? MERGE_DISTANCE : 0; ; merge *= 2) {
    const acc: Acc = { out: [], pos: [], idx: [], triangles: 0 };
    for (const mesh of meshes) {
      if (acc.triangles >= MODEL_COLLIDER_MAX_TRIANGLES) break;
      addMesh(mesh, _inv, acc, merge);
    }
    if (merge && acc.triangles >= MODEL_COLLIDER_MAX_TRIANGLES) continue;
    flush(acc);
    return acc.out;
  }
}
