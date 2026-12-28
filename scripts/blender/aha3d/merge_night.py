"""Put the night of a later bake into an earlier baked part: python merge_night.py OLD.glb OUT.glb NEW.glb [NEW.glb ...]

An object changes only when its UV layout is the same in both bakes; the others keep their old night and are printed.
"""
import json
import struct
import sys

import numpy as np


def load(path):
    b = open(path, 'rb').read()
    n = struct.unpack('<I', b[12:16])[0]
    return json.loads(b[20:20 + n]), b[28 + n:]


def view(j, data, i):
    v = j['bufferViews'][i]
    return data[v.get('byteOffset', 0):][:v['byteLength']]


def objects(j, data):
    """{object name: (its UVs, the buffer view of its night picture)}"""
    out = {}
    for node in j['nodes']:
        if 'mesh' not in node:
            continue
        prim = j['meshes'][node['mesh']]['primitives'][0]
        glow = j['materials'][prim['material']].get('emissiveTexture')
        if glow:
            a = j['accessors'][prim['attributes']['TEXCOORD_0']]
            uv = np.frombuffer(view(j, data, a['bufferView']), np.float32, a['count'] * 2, a.get('byteOffset', 0))
            out[node['name']] = uv, j['images'][j['textures'][glow['index']]['source']]['bufferView']
    return out


old, data = load(sys.argv[1])
mine, swap, kept = objects(old, data), {}, []
for path in sys.argv[3:]:
    new, picture = load(path)
    for name, (uv, i) in objects(new, picture).items():
        if name not in mine:
            continue
        if len(uv) == len(mine[name][0]) and np.abs(uv - mine[name][0]).max() < 2e-4:
            swap[mine[name][1]] = view(new, picture, i)
        else:
            kept.append(name)
print(f'{sys.argv[1]}: new night for {len(swap)} of {len(mine)} objects', f'; different layout, kept: {kept}' if kept else '')

out = bytearray()
for i, v in enumerate(old['bufferViews']):
    part = swap.get(i) or view(old, data, i)
    out += b'\0' * (-len(out) % 4)
    v['byteOffset'], v['byteLength'] = len(out), len(part)
    out += part
out += b'\0' * (-len(out) % 4)
old['buffers'][0]['byteLength'] = len(out)
head = json.dumps(old, separators=(',', ':')).encode()
head += b' ' * (-len(head) % 4)
with open(sys.argv[2], 'wb') as f:
    f.write(struct.pack('<4sII', b'glTF', 2, 28 + len(head) + len(out)) + struct.pack('<I4s', len(head), b'JSON') + head
            + struct.pack('<I4s', len(out), b'BIN\0') + out)
