/**
 * The colliders of a `model` entity in node, from the shipped GLB: the live game's own placement and collider code, on
 * geometry read with glTF-Transform (three's loader needs a browser for the textures).
 */
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import type { Entity, WorldDoc } from '@aether/core';
import type { ColliderDesc } from '@aether/procgen';
import { MeshoptDecoder } from 'meshoptimizer';
import { BufferAttribute, BufferGeometry, Group, Matrix4, Mesh, MeshBasicMaterial } from 'three';
import { modelColliderDescs } from '../../../packages/render/src/geometry/model-colliders';
import { instantiateModel } from '../../../packages/render/src/geometry/model-loader';

export async function loadModel(url: string): Promise<Group> {
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const doc = await io.read(fileURLToPath(new URL(`../public/${url.replace(/^\.\//, '')}`, import.meta.url)));
  const root = new Group();
  for (const node of doc.getRoot().listNodes()) {
    for (const prim of node.getMesh()?.listPrimitives() ?? []) {
      const p = prim.getAttribute('POSITION');
      if (!p) continue;
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new BufferAttribute(p.getArray() as Int16Array, 3, p.getNormalized()));
      const index = prim.getIndices()?.getArray();
      if (index) geometry.setIndex(new BufferAttribute(index as Uint32Array, 1));
      const mesh = new Mesh(geometry, new MeshBasicMaterial({ transparent: prim.getMaterial()?.getAlphaMode() === 'BLEND' }));
      mesh.name = node.getName();
      mesh.applyMatrix4(new Matrix4().fromArray(node.getWorldMatrix()));
      root.add(mesh);
    }
  }
  return instantiateModel(root);
}

/** Colliders of the world's solid models, by entity. */
export async function modelColliderProvider(world: WorldDoc): Promise<(entity: Entity) => ColliderDesc[] | undefined> {
  const byId = new Map<string, ColliderDesc[]>();
  for (const e of Object.values(world.entities)) {
    if (e.shape.kind === 'model' && e.physics?.collider === 'trimesh') byId.set(e.id, modelColliderDescs(await loadModel(e.shape.url)));
  }
  return (entity) => byId.get(entity.id);
}
