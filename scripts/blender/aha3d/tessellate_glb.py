"""Finish a baked room GLB for the web: split long edges, put the floor at y = 0, mark materials unlit.

blender -b --python tessellate_glb.py -- IN.glb OUT.glb [MAX_EDGE_M] [ENTITIES.json]    (IN may be a glob: the parts of a sharded bake)

- Long edges are split until none is longer than MAX_EDGE_M (default 0.6 m): software renderers mis-clip
  huge triangles that cross the camera plane, and the floor and ceiling are a few such triangles.
- The room is centred on the origin with its floor's top at y = 0 (Aether's ground).
- The outdoor view (WorldBackdrop) goes to its own outside.glb.
- Every material gets KHR_materials_unlit: the lighting is baked into the textures and must not be lit again.
- ENTITIES.json ({"entities": {id: {"objects": [names]}}}) names the pieces that stay separate in the world (a rug in a shop):
  each goes to pieces/ID.glb instead of the room, and OUT.json says where it stands.
- OUT.json next to OUT.glb holds the photo camera (position, target, vertical fov in degrees, yaw) and the
  room bounds, in glTF / three.js axes (y up).
"""
import glob
import json
import math
import os
import struct
import sys

import bmesh
import bpy
from mathutils import Vector

a = sys.argv[sys.argv.index('--') + 1:]
src, dst = a[0], a[1]
max_edge = float(a[2]) if len(a) > 2 else 0.6
pieces = json.load(open(a[3]))['entities'] if len(a) > 3 else {}

bpy.ops.wm.read_factory_settings(use_empty=True)
for part in sorted(glob.glob(src)):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=part)
    for ob in set(bpy.data.objects) - before:  # an object baked again in a later part replaces the earlier one
        base, _, n = ob.name.rpartition('.')
        old = bpy.data.objects.get(base) if n.isdigit() and len(n) == 3 else None
        if old in before:
            bpy.data.objects.remove(old)
            ob.name = base
scene = bpy.context.scene
bpy.context.view_layer.update()
# the outdoor view (bake_glb.py) is neither split nor part of the room's bounds
meshes = [o for o in scene.objects if o.type == 'MESH' and not o.name.startswith('WorldBackdrop')]

# 1. split long edges
for ob in meshes:
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=1e-6)  # the parts' glTF split vertices along every UV seam
    mw = ob.matrix_world
    for _ in range(8):
        long = [e for e in bm.edges if (mw @ e.verts[0].co - mw @ e.verts[1].co).length > max_edge]
        if not long:
            break
        bmesh.ops.subdivide_edges(bm, edges=long, cuts=1, use_grid_fill=False)
        bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.to_mesh(ob.data)
    bm.free()
    while ob.data.color_attributes:
        ob.data.color_attributes.remove(ob.data.color_attributes[0])
    ob['spread'] = max(ob.dimensions) / len(ob.data.polygons)

# a garden is seen through a window only: 1024 px a piece is enough
for ob in meshes:
    if ob.name.lower().startswith('garden'):
        for n in ob.active_material.node_tree.nodes:
            if n.type == 'TEX_IMAGE' and n.image and n.image.size[0] > 1024:
                n.image.scale(1024, 1024)

# 2. centre, floor at z = 0 (Blender z up)
def world_corners(ob):
    return [ob.matrix_world @ Vector(c) for c in ob.bound_box]

pts = [p for ob in meshes for p in world_corners(ob)]
lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
floors = [ob for ob in meshes if 'floor' in ob.name.lower()]
# the floor is the widest of them (a floor lamp is one by name only)
footprint = lambda ob: max(p.x for p in world_corners(ob)) - min(p.x for p in world_corners(ob)) + max(p.y for p in world_corners(ob)) - min(p.y for p in world_corners(ob))
floor_top = max(p.z for p in world_corners(max(floors, key=footprint))) if floors else lo.z
shift = Vector((-(lo.x + hi.x) / 2, -(lo.y + hi.y) / 2, -floor_top))
for ob in scene.objects:
    ob.animation_data_clear()  # the photo camera is keyframed; the exporter would put it back at its keyed pose
    if ob.parent is None:
        ob.location = ob.location + shift
bpy.context.view_layer.update()
lo, hi = lo + shift, hi + shift

def three(v):  # Blender (x, y, z) -> glTF / three.js (x, z, -y)
    return [round(v.x, 4), round(v.z, 4), round(-v.y, 4)]

meta = {'shift': list(shift), 'bounds': {'min': three(Vector((lo.x, hi.y, lo.z))), 'max': three(Vector((hi.x, lo.y, hi.z)))}}
cam = next((o for o in scene.objects if o.type == 'CAMERA'), None)
if cam:
    pos = cam.matrix_world.translation
    fwd = (cam.matrix_world.to_quaternion() @ Vector((0, 0, -1))).normalized()
    d = cam.data
    fov_y = d.angle_y if d.sensor_fit != 'HORIZONTAL' else 2 * math.atan(math.tan(d.angle_x / 2) / (scene.render.resolution_x / scene.render.resolution_y))
    tp, tf = three(pos), three(fwd)
    meta['camera'] = {
        'position': tp,
        'target': [round(tp[i] + 3 * tf[i], 4) for i in range(3)],
        'fov': round(math.degrees(fov_y), 2),
        # Aether yaw: degrees, 0 faces -Z, counter-clockwise from above
        'yaw': round(math.degrees(math.atan2(-tf[0], -tf[2])), 2),
    }
meta['triangles'] = sum(len(o.data.polygons) for o in meshes)
meta['meshes'] = len(meshes)

def export(objects, path):
    """Write the objects as a GLB with KHR_materials_unlit on every material (patched into its JSON chunk)."""
    bpy.ops.object.select_all(action='DESELECT')
    for o in objects:
        o.select_set(True)
    bpy.ops.export_scene.gltf(filepath=path, export_format='GLB', use_selection=True, use_active_scene=True, export_cameras=True,
                              export_lights=False, export_normals=False, export_image_format='WEBP', export_image_quality=88)
    with open(path, 'rb') as f:
        data = f.read()
    jlen = struct.unpack_from('<I', data, 12)[0]
    gltf = json.loads(data[20:20 + jlen])
    for m in gltf.get('materials', []):
        m.setdefault('extensions', {})['KHR_materials_unlit'] = {}
    # large plain surfaces first: the studio takes colliders in this order, up to a triangle limit
    spread = {o.name: o.get('spread', 0) for o in objects}
    gltf['scenes'][0]['nodes'].sort(key=lambda i: -spread.get(gltf['nodes'][i].get('name'), 0))
    used = gltf.setdefault('extensionsUsed', [])
    if 'KHR_materials_unlit' not in used:
        used.append('KHR_materials_unlit')
    js = json.dumps(gltf, separators=(',', ':')).encode()
    js += b' ' * (-len(js) % 4)
    rest = data[20 + jlen:]
    with open(path, 'wb') as f:
        f.write(struct.pack('<4sII', b'glTF', 2, 12 + 8 + len(js) + len(rest)) + struct.pack('<I4s', len(js), b'JSON') + js + rest)


if pieces:
    os.makedirs(os.path.join(os.path.dirname(dst), 'pieces'), exist_ok=True)
    meta['pieces'] = {}
    for name, piece in pieces.items():
        obs = [bpy.data.objects[n + '_baked'] for n in piece['objects']]
        meshes = [o for o in meshes if o not in obs]
        export(obs, os.path.join(os.path.dirname(dst), 'pieces', name + '.glb'))
        a3 = [three(p) for ob in obs for p in world_corners(ob)]
        meta['pieces'][name] = {'min': [min(p[i] for p in a3) for i in range(3)], 'max': [max(p[i] for p in a3) for i in range(3)]}
export(meshes + ([cam] if cam else []), dst)
outside = [o for o in scene.objects if o.name.startswith('WorldBackdrop')]
if outside:
    # its own file: the studio centres a model and stands it on its lowest point, so each needs its own bounds
    export(outside, os.path.join(os.path.dirname(dst), 'outside.glb'))
    ps = [p for ob in outside for p in world_corners(ob)]
    a3 = [three(p) for p in ps]
    meta['outside'] = {'min': [min(p[i] for p in a3) for i in range(3)], 'max': [max(p[i] for p in a3) for i in range(3)]}
with open(dst.rsplit('.', 1)[0] + '.json', 'w') as f:
    json.dump(meta, f, indent=2)
print('TESS', json.dumps(meta))
