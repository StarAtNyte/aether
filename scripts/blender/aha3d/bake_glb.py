"""Bake a reconstructed AHA-3D scene into a lit, textured GLB for a simple three.js viewer.

blender -b SCENE.blend --python bake_glb.py -- OUT.glb [DENSITY_PX_PER_M] [SAMPLES] [BATCH]

Every visible mesh is copied with modifiers applied and its original transform, given a new
Smart-UV layer and its own texture, and baked (Cycles, GPU, many objects per bake call) with
diffuse direct+indirect light and emission. Glossy and transmission are left out because they
depend on the view. Textures are saved through the scene's colour management (exposure, white
balance, view transform), so the browser shows what a render shows. The copies get one material
each and are exported with the scene camera. The source .blend is never saved.
"""
import math
import os
import sys
import tempfile
import time

import bpy
import numpy as np

argv = sys.argv[sys.argv.index('--') + 1:]
OUT = argv[0]
DENSITY = float(argv[1]) if len(argv) > 1 else 220.0
SAMPLES = int(argv[2]) if len(argv) > 2 else 192
BATCH = int(argv[3]) if len(argv) > 3 else 200
GEOM = {'MESH', 'CURVE', 'SURFACE', 'META', 'FONT'}
TMP = tempfile.mkdtemp(prefix='bakeglb_')
t0 = time.time()

scene = bpy.context.scene
scene.render.engine = 'CYCLES'
prefs = bpy.context.preferences.addons['cycles'].preferences
for kind in ('OPTIX', 'CUDA'):
    try:
        prefs.compute_device_type = kind
        prefs.get_devices()
        for d in prefs.devices:
            d.use = d.type == kind
        break
    except TypeError:
        continue
scene.cycles.device = 'GPU'
scene.cycles.samples = SAMPLES
scene.render.bake.margin = 6
scene.render.bake.use_pass_direct = True
scene.render.bake.use_pass_indirect = True
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.render.image_settings.color_depth = '8'

bpy.ops.object.select_all(action='DESELECT')
for ob in scene.objects:
    if ob.instance_type != 'NONE' and ob.visible_get():
        ob.select_set(True)
if bpy.context.selected_objects:
    bpy.ops.object.duplicates_make_real()

depsgraph = bpy.context.evaluated_depsgraph_get()
out_col = bpy.data.collections.new('BakedExport')
scene.collection.children.link(out_col)
sources = [ob for ob in scene.objects if ob.type in GEOM and ob.visible_get() and not ob.hide_render]
if os.environ.get('BAKE_LIMIT'):
    sources = sources[:int(os.environ['BAKE_LIMIT'])]
print(f'BAKE: {len(sources)} objects', flush=True)

# 1. copies, UVs, bake images and temporary materials
jobs = []
for ob in sources:
    mesh = bpy.data.meshes.new_from_object(ob.evaluated_get(depsgraph), preserve_all_data_layers=True, depsgraph=depsgraph)
    if not mesh.polygons:
        continue
    cp = bpy.data.objects.new(ob.name + '_baked', mesh)
    cp.matrix_world = ob.matrix_world.copy()
    out_col.objects.link(cp)
    sx, sy, sz = ob.matrix_world.to_scale()
    area = sum(p.area for p in mesh.polygons) * abs(sx * sy * sz) ** (2 / 3)
    size = int(min(2048, max(64, 2 ** round(math.log2(max(1.0, math.sqrt(area) * DENSITY))))))
    render_uv = next((u.name for u in mesh.uv_layers if u.active_render), None)
    uv = mesh.uv_layers.new(name='BakeUV')
    mesh.uv_layers.active = uv
    if render_uv:
        mesh.uv_layers[render_uv].active_render = True
    img = bpy.data.images.new(cp.name, size, size, float_buffer=True)
    if not mesh.materials:
        mesh.materials.append(bpy.data.materials.new('blank'))
    temp = []
    for i, mat in enumerate(mesh.materials):
        m = (mat or bpy.data.materials.new('blank')).copy()
        m.use_nodes = True
        node = m.node_tree.nodes.new('ShaderNodeTexImage')
        node.image = img
        m.node_tree.nodes.active = node
        mesh.materials[i] = m
        temp.append(m)
    jobs.append((cp, img, temp, size))

# Smart UV project each copy on its own: a multi-object edit session packs every object's
# islands into one shared 0-1 space, leaving small objects sub-pixel in their own texture.
for cp, *_ in jobs:
    bpy.ops.object.select_all(action='DESELECT')
    cp.select_set(True)
    bpy.context.view_layer.objects.active = cp
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.01)
    bpy.ops.object.mode_set(mode='OBJECT')
print(f'BAKE: prepared {len(jobs)} copies in {time.time() - t0:.0f}s', flush=True)

# hide sources from rendering so copies do not double-occlude; copies stand in for them
for ob in sources:
    ob.hide_render = True

# 2. bake in batches
for b in range(0, len(jobs), BATCH):
    batch = jobs[b:b + BATCH]
    bpy.ops.object.select_all(action='DESELECT')
    for cp, *_ in batch:
        cp.select_set(True)
    bpy.context.view_layer.objects.active = batch[0][0]
    bpy.ops.object.bake(type='COMBINED', pass_filter={'DIRECT', 'INDIRECT', 'DIFFUSE', 'EMIT'}, use_clear=True)
    print(f'BAKE: baked {min(b + BATCH, len(jobs))}/{len(jobs)} at {time.time() - t0:.0f}s', flush=True)
    if os.environ.get('BAKE_DEBUG'):
        import numpy as np
        for cp, img, _, size in batch:
            a = np.empty(size * size * 4, np.float32); img.pixels.foreach_get(a)
            print("DBGMAX", cp.name, size, float(a.reshape(-1, 4)[:, :3].max()), round(float((a.reshape(-1, 4)[:, :3].max(1) > 0).mean()), 3), len(cp.data.polygons), flush=True)

# 3. measure the scene's colour transform once (exposure, white balance, view) on a probe image,
#    then apply it to every bake in numpy: save_render on many bake images wrote some as black.
def srgb_decode(v):
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)

def srgb_encode(v):
    v = np.clip(v, 0.0, 1.0)
    return np.where(v <= 0.0031308, v * 12.92, 1.055 * v ** (1 / 2.4) - 0.055)

PROBE = 0.2
probe = bpy.data.images.new('cm_probe', 3, 1, float_buffer=True)
probe.pixels.foreach_set(np.array([PROBE, 0, 0, 1, 0, PROBE, 0, 1, 0, 0, PROBE, 1], np.float32))
probe_path = os.path.join(TMP, 'probe.png')
probe.save_render(probe_path, scene=scene)  # 8-bit: loads back as sRGB byte values
got = bpy.data.images.load(probe_path)
q = np.empty(12, np.float32); got.pixels.foreach_get(q)
# loaded PNG pixels are sRGB-encoded display values; columns of M map linear R,G,B to display-linear
M = srgb_decode(q.reshape(3, 4)[:, :3]).T / PROBE
print('BAKE: colour transform', np.round(M, 3).tolist(), flush=True)
if not np.isfinite(M).all() or M.max() <= 0:
    M = np.eye(3) * 2 ** scene.view_settings.exposure
bpy.data.images.remove(got); bpy.data.images.remove(probe)

for k, (cp, img, temp, size) in enumerate(jobs):
    a = np.empty(size * size * 4, np.float32)
    img.pixels.foreach_get(a)
    a = a.reshape(-1, 4)
    a[:, :3] = srgb_encode(a[:, :3] @ M.T)
    a[:, 3] = 1.0
    png = bpy.data.images.new(cp.name + '_tex', size, size)  # 8-bit image, values stored as sRGB
    png.pixels.foreach_set(a.ravel())
    png.filepath_raw = os.path.join(TMP, f'{k:05d}.png')
    png.file_format = 'PNG'
    png.save()
    png.pack()
    bpy.data.images.remove(img)
    final = bpy.data.materials.new(cp.name + '_mat')
    final.use_nodes = True
    nt = final.node_tree
    bsdf = nt.nodes.get('Principled BSDF')
    tex = nt.nodes.new('ShaderNodeTexImage')
    tex.image = png
    uvn = nt.nodes.new('ShaderNodeUVMap')
    uvn.uv_map = 'BakeUV'
    nt.links.new(uvn.outputs['UV'], tex.inputs['Vector'])
    nt.links.new(tex.outputs['Color'], bsdf.inputs['Base Color'])
    mesh = cp.data
    mesh.materials.clear()
    mesh.materials.append(final)
    for m in temp:
        bpy.data.materials.remove(m)
    for u in [u for u in mesh.uv_layers if u.name != 'BakeUV']:
        mesh.uv_layers.remove(u)

bpy.ops.object.select_all(action='DESELECT')
for cp, *_ in jobs:
    cp.select_set(True)
cam = scene.camera
if cam:
    cam.select_set(True)
bpy.ops.export_scene.gltf(filepath=OUT, export_format='GLB', use_selection=True, export_cameras=True,
                          export_lights=False, export_apply=True, export_image_format='JPEG',
                          export_jpeg_quality=85)
print(f'BAKE: wrote {OUT} camera {cam.name if cam else None} in {time.time() - t0:.0f}s', flush=True)
