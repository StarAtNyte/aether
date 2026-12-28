"""Mend baked textures where two places of an object share texels: a rug's hem folded over its own pattern draws a dark line.

    python mend_textures.py NAME_REGEX FILE.glb [MORE.glb ...]      changes the files in place, before compress_glb.ts

Finds texels of the matching objects that belong to points far apart and paints them from their surroundings. Name only rugs
and cloths that show such a line: on furniture made of many narrow pieces it would blur good texture. Run it once.
"""
import io
import json
import re
import struct
import sys
from concurrent.futures import ProcessPoolExecutor

import cv2
import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
KIND = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}
WIDE = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


class Glb:
    def __init__(self, path):
        raw = open(path, 'rb').read()
        n = struct.unpack('<I', raw[12:16])[0]
        self.path, self.doc, blob = path, json.loads(raw[20:20 + n]), raw[28 + n:]
        self.views = [blob[v.get('byteOffset', 0):v.get('byteOffset', 0) + v['byteLength']] for v in self.doc['bufferViews']]

    def read(self, i):
        a = self.doc['accessors'][i]
        return np.frombuffer(self.views[a['bufferView']], KIND[a['componentType']], a['count'] * WIDE[a['type']], a.get('byteOffset', 0)).reshape(-1, WIDE[a['type']])

    def view_of(self, slot):
        tex = self.doc['textures'][slot['index']]
        return self.doc['images'][tex.get('source', tex.get('extensions', {}).get('EXT_texture_webp', {}).get('source'))]['bufferView']

    def meshes(self):
        """(name, positions, uvs, triangles, image views) of every baked primitive."""
        for node in self.doc['nodes']:
            for prim in self.doc['meshes'][node['mesh']]['primitives'] if 'mesh' in node else ():
                mat = self.doc['materials'][prim['material']]
                slots = [mat.get('pbrMetallicRoughness', {}).get('baseColorTexture'), mat.get('emissiveTexture')]
                if 'TEXCOORD_0' in prim['attributes'] and any(slots):
                    yield (node['name'], self.read(prim['attributes']['POSITION']), self.read(prim['attributes']['TEXCOORD_0']), self.read(prim['indices']).reshape(-1, 3), [self.view_of(s) for s in slots if s])

    def save(self):
        blob = b''
        for v, data in zip(self.doc['bufferViews'], self.views):
            v['byteOffset'], v['byteLength'] = len(blob), len(data)
            blob += data + b'\0' * (-len(data) % 4)
        self.doc['buffers'][0]['byteLength'] = len(blob)
        head = json.dumps(self.doc, separators=(',', ':')).encode()
        head += b' ' * (-len(head) % 4)
        with open(self.path, 'wb') as f:
            f.write(struct.pack('<4sII', b'glTF', 2, 28 + len(head) + len(blob)) + struct.pack('<I4s', len(head), b'JSON') + head + struct.pack('<I4s', len(blob), b'BIN\0') + blob)


def scatter(at, uv, tri, size):
    """Points spread over the triangles, a few to each texel of a `size` grid: (texel, position, size of a texel there)."""
    p, q = at[tri], uv[tri] * size
    a, b = q[:, 1] - q[:, 0], q[:, 2] - q[:, 0]
    flat = np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]) / 2
    real = np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1) / 2
    count = np.ceil(flat * 4).astype(int) + 1
    t = np.repeat(np.arange(len(tri)), count)
    r = np.random.default_rng(1).random((len(t), 2)).astype(np.float32)
    r = np.where(r.sum(1, keepdims=True) > 1, 1 - r, r)
    w = np.stack([1 - r.sum(1), r[:, 0], r[:, 1]], 1)[:, :, None]
    xy = np.clip((q[t] * w).sum(1), 0, size - 1).astype(int)
    return xy[:, 1] * size + xy[:, 0], (p[t] * w).sum(1), np.sqrt(real / np.maximum(flat, 1e-3))[t]


def shared(at, uv, tri, size):
    """Texels of a `size` grid that belong to places far apart, and the share of the used texels they are."""
    lo, hi, most = np.full((3, size * size), np.inf, np.float32), np.full((3, size * size), -np.inf, np.float32), np.zeros(size * size, np.float32)
    q = uv[tri] * size
    a, b = q[:, 1] - q[:, 0], q[:, 2] - q[:, 0]
    load = np.cumsum(np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]) * 2 + 1) // 1_000_000  # a million points at a time
    for part in np.split(tri, np.flatnonzero(np.diff(load)) + 1):
        texel, pos, step = scatter(at, uv, part, size)
        for k in range(3):
            np.minimum.at(lo[k], texel, pos[:, k])
            np.maximum.at(hi[k], texel, pos[:, k])
        np.maximum.at(most, texel, step)
    used = np.isfinite(lo[0])
    span = np.linalg.norm(np.where(used, hi - lo, 0), axis=0)
    mask = (span > np.maximum(8 * most, 0.01)).reshape(size, size).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    n, label, stat, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    keep = np.r_[False, (stat[1:, cv2.CC_STAT_AREA] >= 24)]
    mask = keep[label].astype(np.uint8)
    return mask, mask.sum() / max(1, used.sum())


def paint(data, mask):
    """Repaint the masked texels of an encoded image from what surrounds them."""
    im = Image.open(io.BytesIO(data))
    rgb = np.asarray(im.convert('RGB'))
    grow = 2 * max(1, round(im.width / 1024)) + 1
    m = cv2.dilate(cv2.resize(mask, im.size, interpolation=cv2.INTER_NEAREST), np.ones((grow, grow), np.uint8))
    out = io.BytesIO()
    Image.fromarray(cv2.inpaint(rgb, m, 4, cv2.INPAINT_TELEA)).save(out, im.format, quality=92)
    return out.getvalue()


def work(job):
    name, at, uv, tri, images = job
    if not images:
        return name, 0, []
    size = min(2048, max(Image.open(io.BytesIO(images[0])).size))
    mask, part = shared(at, uv, tri, size)
    # more than a stray strip cannot be guessed from its surroundings
    return name, part, [paint(d, mask) for d in images] if 0 < part < 0.08 else []


if __name__ == '__main__':
    wanted = re.compile(sys.argv[1])
    with ProcessPoolExecutor(4) as pool:
        for path in sys.argv[2:]:
            glb = Glb(path)
            jobs = [m for m in glb.meshes() if wanted.search(m[0])]
            done = pool.map(work, [(n, a, u, t, [glb.views[v] for v in vs]) for n, a, u, t, vs in jobs])
            for (_, _, _, _, vs), (name, part, painted) in zip(jobs, done):
                if part > 0:
                    print(f'{path.split("/")[-1]}: {name} {part:.2%} shared{", mended" if painted else ""}', flush=True)
                for v, data in zip(vs, painted):
                    glb.views[v] = data
            glb.save()
