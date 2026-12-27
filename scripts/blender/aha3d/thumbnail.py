"""Render a room GLB from its photo camera (the baked textures as they are), 1280x720 PNG.

blender -b --python thumbnail.py -- ROOM.glb OUT.png
"""
import os
import sys

import bpy

a = sys.argv[sys.argv.index('--') + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
for f in (a[0], os.path.join(os.path.dirname(a[0]), 'outside.glb')):
    if os.path.exists(f):
        bpy.ops.import_scene.gltf(filepath=f)
scene = bpy.context.scene
scene.camera = next(o for o in scene.objects if o.type == 'CAMERA')
scene.render.engine = 'BLENDER_EEVEE'
scene.render.resolution_x, scene.render.resolution_y = 1280, 720
scene.render.film_transparent = False
scene.view_settings.view_transform = 'Standard'
scene.view_settings.look = 'None'
scene.eevee.taa_render_samples = 16
if scene.world is None:
    scene.world = bpy.data.worlds.new('World')
scene.world.color = (0, 0, 0)
scene.render.image_settings.file_format = 'PNG'
scene.render.filepath = a[1]
bpy.ops.render.render(write_still=True)
