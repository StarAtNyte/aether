"""Render every object of a room on its own, close up and in place, onto contact sheets.

blender -b SCENE.blend --python closeups.py -- OUT_DIR [NAME_REGEX] [SIZE_PX] [SAMPLES]

Writes OUT_DIR/<object>.png and OUT_DIR/sheet_<n>.png (4 x 3, in name order; the names are printed). Walls, floor and
ceiling are left out. The camera looks from the photo camera's side, moved round when something stands in the way.
"""
import math
import os
import re
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

a = sys.argv[sys.argv.index('--') + 1:]
out, pattern = a[0], re.compile(a[1] if len(a) > 1 else '.')
size, samples = int(a[2]) if len(a) > 2 else 480, int(a[3]) if len(a) > 3 else 48
os.makedirs(out, exist_ok=True)
scene = bpy.context.scene
photo = scene.camera.matrix_world.translation.copy()
cam = bpy.data.objects.new('closeup', bpy.data.cameras.new('closeup'))
cam.data.lens, cam.data.clip_start = 50, 0.02
scene.collection.objects.link(cam)
scene.camera = cam
r = scene.render
r.resolution_x = r.resolution_y = size
r.resolution_percentage = 100
r.image_settings.file_format = 'PNG'
scene.cycles.samples, scene.cycles.use_denoising = samples, True
dg = bpy.context.evaluated_depsgraph_get()

shots = []
for ob in sorted(scene.objects, key=lambda o: o.name):
    if ob.type not in {'MESH', 'CURVE'} or ob.hide_render or not pattern.search(ob.name) or re.search(r'wall|floor_|ceiling|pane|glazing', ob.name, re.I):
        continue
    box = [ob.matrix_world @ Vector(c) for c in ob.bound_box]
    mid = sum(box, Vector()) / 8
    radius = max((p - mid).length for p in box)
    # near enough to judge the surface: big things show their middle, not their whole outline
    dist = min(max(radius * 2.6, 0.25), 1.6)
    flat = photo - mid
    base = math.atan2(flat.y, flat.x)
    best = None
    for turn in (0, 0.5, -0.5, 1.0, -1.0, 1.8, -1.8, math.pi):
        d = Vector((math.cos(base + turn), math.sin(base + turn), 0.45)).normalized()
        hit, where, _, _, seen, _ = scene.ray_cast(dg, mid + d * dist, -d)
        free = (where - (mid + d * dist)).length if hit else dist
        if best is None or free > best[0] + 0.05:
            best = (free, d)
        if hit and seen.name == ob.name and free > dist * 0.4:
            best = (free, d)
            break
    eye = mid + best[1] * dist
    cam.matrix_world = Matrix.Translation(eye) @ (mid - eye).to_track_quat('-Z', 'Y').to_matrix().to_4x4()
    path = os.path.join(out, re.sub(r'\W+', '_', ob.name) + '.png')
    r.filepath = path
    bpy.ops.render.render(write_still=True)
    shots.append((ob.name, path))

for n in range(0, len(shots), 12):
    sheet = np.ones((3 * size, 4 * size, 4), np.float32)
    for k, (name, path) in enumerate(shots[n:n + 12]):
        im = bpy.data.images.load(path)
        px = np.empty(size * size * 4, np.float32)
        im.pixels.foreach_get(px)
        y, x = (2 - k // 4) * size, k % 4 * size
        sheet[y:y + size, x:x + size] = px.reshape(size, size, 4)
        bpy.data.images.remove(im)
    im = bpy.data.images.new('sheet', 4 * size, 3 * size)
    im.pixels.foreach_set(sheet.ravel())
    im.filepath_raw, im.file_format = os.path.join(out, f'sheet_{n // 12}.png'), 'PNG'
    im.save()
    print(f'CLOSEUPS sheet_{n // 12}:', ', '.join(s[0] for s in shots[n:n + 12]), flush=True)
