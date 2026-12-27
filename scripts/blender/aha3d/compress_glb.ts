/**
 * Compress a room GLB in place for the web: quantized, meshopt-coded geometry (the textures are WebP already).
 *
 *   npx tsx scripts/blender/aha3d/compress_glb.ts room.glb [more.glb …]
 *
 * Positions become 16-bit steps of the mesh's own box (well under a millimetre in a room), texture coordinates 16-bit.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { NodeIO, type Accessor, type Mesh } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression, KHRMeshQuantization } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });

/** Quantize a mesh's positions into its box and undo it in the nodes that show it. */
function quantizeMesh(mesh: Mesh, nodes: import('@gltf-transform/core').Node[]): void {
  const accessors = new Set<Accessor>(mesh.listPrimitives().map((p) => p.getAttribute('POSITION')).filter((a): a is Accessor => a !== null));
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const a of accessors) {
    const mn = a.getMin([]), mx = a.getMax([]);
    for (let k = 0; k < 3; k++) (lo[k] = Math.min(lo[k]!, mn[k]!)), (hi[k] = Math.max(hi[k]!, mx[k]!));
  }
  const mid = lo.map((v, k) => (v + hi[k]!) / 2) as [number, number, number];
  const half = Math.max(1e-6, ...hi.map((v, k) => (v - lo[k]!) / 2));
  for (const a of accessors) {
    const src = a.getArray()!;
    a.setArray(Int16Array.from(src, (v, i) => Math.round(((v - mid[i % 3]!) / half) * 32767))).setNormalized(true);
  }
  for (const n of nodes) {
    if (n.listChildren().length > 0) throw new Error(`node ${n.getName()} has children`);
    const [x, y, z, w] = n.getRotation();
    const s = n.getScale();
    const v = mid.map((c, k) => c * s[k]!) as [number, number, number];
    // rotate the box centre by the node's quaternion
    const t = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])] as const;
    const r = [v[0] + w * t[0] + y * t[2] - z * t[1], v[1] + w * t[1] + z * t[0] - x * t[2], v[2] + w * t[2] + x * t[1] - y * t[0]];
    const p = n.getTranslation();
    n.setTranslation([p[0] + r[0]!, p[1] + r[1]!, p[2] + r[2]!]).setScale([s[0] * half, s[1] * half, s[2] * half]);
  }
}

for (const file of process.argv.slice(2)) {
  const before = readFileSync(file);
  const doc = await io.readBinary(before);
  const root = doc.getRoot();
  if (root.listExtensionsUsed().some((e) => e.extensionName === EXTMeshoptCompression.EXTENSION_NAME)) continue;
  for (const mesh of root.listMeshes()) quantizeMesh(mesh, root.listNodes().filter((n) => n.getMesh() === mesh));
  const uvs = new Set(root.listMeshes().flatMap((m) => m.listPrimitives().map((p) => p.getAttribute('TEXCOORD_0'))).filter((a): a is Accessor => a !== null));
  for (const a of uvs) {
    const src = a.getArray()!;
    if (src.every((v) => v >= 0 && v <= 1)) a.setArray(Uint16Array.from(src, (v) => Math.round(v * 65535))).setNormalized(true);
  }
  doc.createExtension(KHRMeshQuantization).setRequired(true);
  doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  const out = await io.writeBinary(doc);
  writeFileSync(file, out);
  console.log(`${file}: ${(before.byteLength / 1e6).toFixed(1)} -> ${(out.byteLength / 1e6).toFixed(1)} MB`);
}
