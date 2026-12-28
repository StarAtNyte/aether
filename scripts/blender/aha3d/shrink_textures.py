"""Give a baked GLB's objects the texture sizes a visitor can see: a page holds every texture uncompressed (4 bytes a texel).

    python shrink_textures.py RULES.json FILE.glb [MORE.glb ...]      changes the files in place, before compress_glb.ts

RULES.json: [{"match": REGEX, "day": PX, "night": PX, "keep": "up" | "down"}, ...]; the first rule whose regex finds the
object's name counts, sizes are at most. `keep` drops the faces that do not look that way (a floor slab's underside and
edges) and cuts the texture to the rest; `"drop": true` leaves the object out (a line thinner than a pixel shimmers). Keep the whole room under about 600 million texels (3 GB on the graphics card).
"""
import io
import json
import re
import struct
import sys

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
KIND = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}
WIDE = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
rules = json.load(open(sys.argv[1]))
was = now = 0
for path in sys.argv[2:]:
    raw = open(path, 'rb').read()
    n = struct.unpack('<I', raw[12:16])[0]
    doc, blob = json.loads(raw[20:20 + n]), raw[28 + n:]
    views = [blob[v.get('byteOffset', 0):v.get('byteOffset', 0) + v['byteLength']] for v in doc['bufferViews']]

    def read(i):
        a = doc['accessors'][i]
        data = np.frombuffer(views[a['bufferView']], KIND[a['componentType']], a['count'] * WIDE[a['type']], a.get('byteOffset', 0))
        return data.reshape(-1, WIDE[a['type']]).copy()

    def write(i, data):
        a = doc['accessors'][i]
        assert a.get('byteOffset', 0) == 0
        views[a['bufferView']] = data.astype(KIND[a['componentType']]).tobytes()
        a['count'] = len(data)

    def shrink(slot, most, box):
        global was, now
        tex = doc['textures'][slot['index']]
        image = doc['images'][tex.get('source', tex.get('extensions', {}).get('EXT_texture_webp', {}).get('source'))]
        im = Image.open(io.BytesIO(views[image['bufferView']]))
        was += im.width * im.height
        kind = im.format
        if box:
            im = im.crop([round(f * im.width) for f in box])
        k = min(1, most / max(im.size))
        if box or k < 1:
            im = im.resize([max(4, round(s * k)) for s in im.size], Image.LANCZOS)
            out = io.BytesIO()
            im.save(out, kind, quality=90)
            views[image['bufferView']] = out.getvalue()
        now += im.width * im.height

    for node in doc['nodes']:
        if 'mesh' not in node:
            continue
        rule = next((r for r in rules if re.search(r['match'], node['name'])), {})
        if rule.get('drop'):
            del node['mesh']
            continue
        for prim in doc['meshes'][node['mesh']]['primitives']:
            box = None
            if 'keep' in rule:
                at, uv, tri = (read(i) for i in (prim['attributes']['POSITION'], prim['attributes']['TEXCOORD_0'], prim['indices']))
                tri = tri.reshape(-1, 3)
                out = np.cross(at[tri[:, 1]] - at[tri[:, 0]], at[tri[:, 2]] - at[tri[:, 0]])
                up = out[:, 1] / np.maximum(np.linalg.norm(out, axis=1), 1e-12)
                tri = tri[up > 0.5 if rule['keep'] == 'up' else up < -0.5]
                used = uv[np.unique(tri)]
                pad = 0.002
                lo, hi = np.maximum(used.min(0) - pad, 0), np.minimum(used.max(0) + pad, 1)
                box = [*lo, *hi]
                write(prim['indices'], tri.reshape(-1, 1))
                write(prim['attributes']['TEXCOORD_0'], np.clip((uv - lo) / (hi - lo), 0, 1))
                for a in (doc['accessors'][prim['attributes']['TEXCOORD_0']], doc['accessors'][prim['indices']]):
                    a.pop('min', None), a.pop('max', None)
            mat = doc['materials'][prim['material']]
            shrink(mat['pbrMetallicRoughness']['baseColorTexture'], rule.get('day', 8192), box)
            if 'emissiveTexture' in mat:
                shrink(mat['emissiveTexture'], rule.get('night', 8192), box)

    blob = b''
    for v, data in zip(doc['bufferViews'], views):
        v['byteOffset'], v['byteLength'] = len(blob), len(data)
        blob += data + b'\0' * (-len(data) % 4)
    doc['buffers'][0]['byteLength'] = len(blob)
    head = json.dumps(doc, separators=(',', ':')).encode()
    head += b' ' * (-len(head) % 4)
    with open(path, 'wb') as f:
        f.write(struct.pack('<4sII', b'glTF', 2, 28 + len(head) + len(blob)) + struct.pack('<I4s', len(head), b'JSON') + head + struct.pack('<I4s', len(blob), b'BIN\0') + blob)
print(f'{was / 1e6:.0f} -> {now / 1e6:.0f} million texels, {now * 4 * 4 / 3 / 2 ** 30:.1f} GB on the graphics card')
