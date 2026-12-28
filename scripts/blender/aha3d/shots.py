"""Render a room's shots.json by day and by night with Cycles.

blender -b SCENE.blend --python shots.py -- SHOTS.json OUT_DIR [NAME_REGEX] [HEIGHT_PX] [SAMPLES]

Night is what bake_glb.py makes of it: every light, the World and every glowing material times its `night` property.
"""
import json
import math
import os
import re
import sys

import bpy
from mathutils import Vector

shots, out, *rest = sys.argv[sys.argv.index('--') + 1:]
pattern = re.compile(rest[0] if rest else '.')
height, samples = int(rest[1]) if len(rest) > 1 else 1024, int(rest[2]) if len(rest) > 2 else 160
scene = bpy.context.scene
prefs = bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type = 'OPTIX'
prefs.get_devices()
for d in prefs.devices:
    d.use = d.type == 'OPTIX'
scene.render.engine, scene.cycles.device, scene.cycles.samples = 'CYCLES', 'GPU', samples
scene.cycles.use_denoising, scene.render.use_persistent_data = True, True
scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = height * 3 // 2, height, 100


def night():
    for lamp in {o.data for o in scene.objects if o.type == 'LIGHT'}:
        lamp.energy *= lamp.get('night', next((o['night'] for o in scene.objects if o.data is lamp and 'night' in o), 1))
    for owner in [*bpy.data.materials, scene.world]:
        k = owner.get('night', 1) if owner else 1
        if k == 1 or not owner.node_tree:
            continue
        nt = owner.node_tree
        for n in list(nt.nodes):
            sock = n.inputs.get('Emission Strength') if n.type == 'BSDF_PRINCIPLED' else n.inputs.get('Strength') if n.type in {'EMISSION', 'BACKGROUND'} else None
            if sock and sock.is_linked:
                mul = nt.nodes.new('ShaderNodeMath')
                mul.operation, mul.inputs[1].default_value = 'MULTIPLY', k
                nt.links.new(sock.links[0].from_socket, mul.inputs[0])
                nt.links.new(mul.outputs[0], sock)
            elif sock:
                sock.default_value *= k


camera = bpy.data.objects.new('shot', bpy.data.cameras.new('shot'))
scene.collection.objects.link(camera)
scene.camera = camera
camera.data.sensor_fit, camera.data.clip_start = 'VERTICAL', 0.05
for time in ('day', 'night'):
    if time == 'night':
        night()
    for shot in json.load(open(shots)):
        if pattern.search(shot['name']):
            at, to = Vector(shot['position']), Vector(shot['target'])
            camera.location, camera.rotation_euler = at, (to - at).to_track_quat('-Z', 'Y').to_euler()
            camera.data.angle_y = math.radians(shot['fov'])
            scene.render.filepath = os.path.join(os.path.abspath(out), f"{shot['name']}_{time}.png")
            bpy.ops.render.render(write_still=True)
            print('SHOT', shot['name'], time, flush=True)
