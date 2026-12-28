"""Show a baked GLB from the room's shots, by day and by night, as the studio does (no lights, only the textures).

blender -b --python show_bake.py -- BAKED.glb SHOTS.json OUT_DIR [NAME_REGEX]
"""
import json
import math
import os
import re
import struct
import sys
import tempfile

import bpy
from mathutils import Vector

glb, shots, out, *rest = sys.argv[sys.argv.index('--') + 1:]
pattern = re.compile(rest[0] if rest else '.')
bpy.ops.wm.read_factory_settings(use_empty=True)


def load(path):
    """Import a GLB with its night textures: the importer drops them from materials marked unlit, as a finished room's are."""
    raw = open(path, 'rb').read()
    n = struct.unpack('<I', raw[12:16])[0]
    doc = json.loads(raw[20:20 + n])
    for mat in doc['materials']:
        mat.get('extensions', {}).pop('KHR_materials_unlit', None)
    head = json.dumps(doc).encode()
    head += b' ' * (-len(head) % 4)
    with tempfile.NamedTemporaryFile(suffix='.glb') as f:
        f.write(struct.pack('<4sII', b'glTF', 2, len(raw) - n + len(head)) + struct.pack('<I4s', len(head), b'JSON') + head + raw[20 + n:])
        f.flush()
        bpy.ops.import_scene.gltf(filepath=f.name)


load(glb)
# a finished room.glb stands on the origin (its room.json says how far it moved) and has its outdoor view beside it
side, outside = os.path.splitext(glb)[0] + '.json', os.path.join(os.path.dirname(os.path.abspath(glb)), 'outside.glb')
shift = Vector(json.load(open(side))['shift'] if os.path.exists(side) else (0, 0, 0))
if os.path.exists(side) and os.path.exists(outside):
    load(outside)
scene = bpy.context.scene
scene.render.engine = 'BLENDER_EEVEE'
scene.view_settings.view_transform = 'Standard'
scene.render.resolution_x, scene.render.resolution_y = 960, 640

surfaces = []
for mat in bpy.data.materials:
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED'), None) if nt else None
    if not bsdf:
        continue
    source = lambda name: bsdf.inputs[name].links[0].from_socket if bsdf.inputs[name].links else None
    glow = nt.nodes.new('ShaderNodeEmission')
    shown = glow
    if source('Alpha'):  # glass and flames
        shown, clear = nt.nodes.new('ShaderNodeMixShader'), nt.nodes.new('ShaderNodeBsdfTransparent')
        nt.links.new(source('Alpha'), shown.inputs[0])
        nt.links.new(clear.outputs[0], shown.inputs[1])
        nt.links.new(glow.outputs[0], shown.inputs[2])
    nt.links.new(shown.outputs[0], next(n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL').inputs[0])
    surfaces.append((nt, glow, {'day': source('Base Color'), 'night': source('Emission Color')}))

camera = bpy.data.objects.new('shot', bpy.data.cameras.new('shot'))
scene.collection.objects.link(camera)
scene.camera = camera
camera.data.sensor_fit, camera.data.clip_start = 'VERTICAL', 0.02
for time in ('day', 'night'):
    for nt, glow, picture in surfaces:
        if picture[time]:
            nt.links.new(picture[time], glow.inputs[0])
    for shot in json.load(open(shots)):
        if pattern.search(shot['name']):
            at, to = Vector(shot['position']) + shift, Vector(shot['target']) + shift
            camera.location, camera.rotation_euler = at, (to - at).to_track_quat('-Z', 'Y').to_euler()
            camera.data.angle_y = math.radians(shot['fov'])
            scene.render.filepath = os.path.join(os.path.abspath(out), f"{shot['name']}_{time}.png")
            bpy.ops.render.render(write_still=True)
