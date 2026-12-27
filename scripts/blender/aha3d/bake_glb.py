"""Bake a reconstructed AHA-3D scene into a lit, textured GLB for a simple three.js viewer.

blender -b SCENE.blend --python bake_glb.py -- OUT.glb [DENSITY_PX_PER_M] [SAMPLES] [BATCH]

Every visible mesh is copied with modifiers applied and its original transform, given a new
Smart-UV layer and its own texture, and baked (Cycles, GPU, many objects per bake call) with
all of its light: diffuse, glossy, transmission and emission. Glossy and transmission depend on
the view, so they are baked as seen from the scene camera (the photo's viewpoint): metal, mirrors
and glass look right from there and keep that reflection when the visitor walks. Textures are saved through the scene's colour management (exposure, white
balance, view transform), so the browser shows what a render shows. The copies get one material
each and are exported with the scene camera. The source .blend is never saved.
"""
import math
import os
import re
import sys
import tempfile
import time

import bmesh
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
scene.cycles.device = os.environ.get('BAKE_DEVICE', 'GPU')
scene.cycles.samples = SAMPLES
scene.cycles.use_denoising = False  # unused by baking, but it would hold GPU memory
scene.render.bake.margin = 6
scene.render.bake.margin_type = 'EXTEND'  # not the adjacent face: at a wall's edge that is its sunlit outside
scene.render.bake.use_pass_direct = True
scene.render.bake.use_pass_indirect = True
if scene.camera:
    scene.render.bake.view_from = 'ACTIVE_CAMERA'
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
if os.environ.get('BAKE_ONLY'):  # testing: bake only objects whose name matches; the rest still light the scene
    sources = [ob for ob in sources if re.search(os.environ['BAKE_ONLY'], ob.name)]
shard, shards = (int(v) for v in os.environ.get('BAKE_SHARD', '0/1').split('/'))  # i/n: bake every n-th object
sources = sorted(sources, key=lambda ob: ob.name)[shard::shards]
print(f'BAKE: {len(sources)} objects (shard {shard}/{shards})', flush=True)

def face_outward(mesh):
    """Turn a closed mesh's inward faces outward: a render hides them, a bake records the dark inside."""
    bm = bmesh.new()
    bm.from_mesh(mesh)
    if not any(e.is_boundary for e in bm.edges):
        before = [f.normal.copy() for f in bm.faces]
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
        if any(f.normal.dot(n) < 0 for f, n in zip(bm.faces, before)):
            bm.to_mesh(mesh)
    bm.free()


def clear_glass(mat):
    """True for a window pane's material: nothing but transparency and a reflection."""
    kinds = {n.type for n in (mat.node_tree.nodes if mat and mat.node_tree else ())}
    if 'BSDF_TRANSPARENT' in kinds:
        return not kinds & {'BSDF_PRINCIPLED', 'BSDF_DIFFUSE', 'BSDF_TRANSLUCENT', 'BSDF_GLASS', 'EMISSION'}
    return kinds & {'BSDF_PRINCIPLED'} and all(
        n.inputs['Alpha'].default_value < 0.2 and not n.inputs['Alpha'].is_linked for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')


def fill_gaps(rgb):
    """Give texels no face covered (islands smaller than a texel) their neighbours' colour, coarse to fine."""
    w = (rgb.max(2, keepdims=True) > 0).astype(np.float32)
    levels = [(rgb * w, w)]
    while levels[-1][0].shape[0] > 1:
        c, w = (v.reshape(v.shape[0] // 2, 2, v.shape[1] // 2, 2, -1).sum((1, 3)) for v in levels[-1])
        levels.append((c, w))
    c, w = levels.pop()
    out = c / np.maximum(w, 1e-9)
    for c, w in reversed(levels):
        up = out.repeat(2, 0).repeat(2, 1)
        out = np.where(w > 0, c / np.maximum(w, 1e-9), up)
    return out


# 1. copies, UVs, bake images and temporary materials
jobs = []
for ob in sources:
    mesh = bpy.data.meshes.new_from_object(ob.evaluated_get(depsgraph), preserve_all_data_layers=True, depsgraph=depsgraph)
    if not mesh.polygons:
        continue
    if mesh.materials and all(clear_glass(m) for m in mesh.materials):
        print('BAKE: left out clear glass', ob.name, flush=True)  # what is behind it shows instead
        continue
    face_outward(mesh)
    cp = bpy.data.objects.new(ob.name + '_baked', mesh)
    cp.matrix_world = ob.matrix_world.copy()
    out_col.objects.link(cp)
    sx, sy, sz = ob.matrix_world.to_scale()
    area = sum(p.area for p in mesh.polygons) * abs(sx * sy * sz) ** (2 / 3)
    # at least DENSITY, and room for every face of a small detailed object
    want = max(math.sqrt(area) * DENSITY, math.sqrt(len(mesh.polygons) * 24), 128)
    size = int(min(4096, 2 ** round(math.log2(want))))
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
    bpy.ops.object.bake(type='COMBINED', pass_filter={'DIRECT', 'INDIRECT', 'DIFFUSE', 'GLOSSY', 'TRANSMISSION', 'EMIT'}, use_clear=True)
    print(f'BAKE: baked {min(b + BATCH, len(jobs))}/{len(jobs)} at {time.time() - t0:.0f}s', flush=True)
    if os.environ.get('BAKE_DEBUG'):
        for cp, img, _, size in batch:
            a = np.empty(size * size * 4, np.float32); img.pixels.foreach_get(a)
            print("DBGMAX", cp.name, size, 'nan', int(np.isnan(a).sum()), 'mean', a.reshape(-1, 4)[:, :3].mean(0).round(3).tolist(), round(float((a.reshape(-1, 4)[:, :3].max(1) > 0).mean()), 3), len(cp.data.polygons), flush=True)

# A bake that ran out of GPU memory leaves its images black without raising.
black = 0
for cp, img, _, size in jobs:
    a = np.empty(size * size * 4, np.float32)
    img.pixels.foreach_get(a)
    black += not (a.reshape(-1, 4)[:, :3] > 0).any()
print(f'BAKE: {black}/{len(jobs)} textures fully black', flush=True)
if black > len(jobs) * 0.3:
    raise SystemExit('BAKE: most textures are black (out of GPU memory?), nothing written')

# 3. sample the scene's colour management (exposure, white balance, AgX / Filmic / Standard) into a 3D table
#    once, then apply it to every bake in numpy: save_render on many bake images wrote some as black.
N, LO, HI = 48, -12.0, 7.0  # table size and its range in stops; the first entry is pure black
axis = np.concatenate([[0.0], 2.0 ** np.linspace(LO, HI, N - 1)]).astype(np.float32)
grid = np.ones((N ** 3, 4), np.float32)
grid[:, 0] = np.tile(axis, N * N)
grid[:, 1] = np.tile(np.repeat(axis, N), N)
grid[:, 2] = np.repeat(axis, N * N)
probe = bpy.data.images.new('cm_probe', N * N, N, float_buffer=True)
probe.pixels.foreach_set(grid.ravel())
probe_path = os.path.join(TMP, 'probe.png')
probe.save_render(probe_path, scene=scene)
got = bpy.data.images.load(probe_path)  # 8-bit PNG: loads back as display values
q = np.empty(N ** 3 * 4, np.float32)
got.pixels.foreach_get(q)
LUT = q.reshape(-1, 4)[:, :3].copy()
bpy.data.images.remove(got)
bpy.data.images.remove(probe)
if LUT.max() < 0.5:
    raise SystemExit('BAKE: could not read the colour transform')


def to_display(rgb):
    """Scene-linear RGB (n, 3) to display values, trilinear in the table."""
    t = np.where(rgb < axis[1], np.clip(rgb, 0, None) / axis[1],
                 1 + (np.log2(np.maximum(rgb, axis[1])) - LO) / (HI - LO) * (N - 2))
    t = np.clip(t, 0, N - 1.0001)
    i = t.astype(np.int64)
    f = (t - i).astype(np.float32)
    out = np.zeros_like(rgb)
    for c in range(8):
        d = np.array([c & 1, c >> 1 & 1, c >> 2 & 1])
        w = np.prod(np.where(d, f, 1 - f), axis=1, keepdims=True)
        j = i + d
        out += w * LUT[j[:, 0] + N * j[:, 1] + N * N * j[:, 2]]
    return out


print('BAKE: colour transform', scene.view_settings.view_transform, '0.18 ->',
      to_display(np.full((1, 3), 0.18, np.float32)).round(3).tolist(), flush=True)

kept = []
for k, (cp, img, temp, size) in enumerate(jobs):
    a = np.empty(size * size * 4, np.float32)
    img.pixels.foreach_get(a)
    a = np.nan_to_num(a.reshape(-1, 4), nan=0.0, posinf=1.0, neginf=0.0)
    kept.append(cp)
    a[:, :3] = to_display(fill_gaps(a[:, :3].reshape(size, size, 3)).reshape(-1, 3))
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

def backdrop():
    """The scene's World as a sphere around the room, seen through the windows (inward faces, single-sided)."""
    for ob in scene.objects:
        ob.hide_render = True
    data = bpy.data.cameras.new('pano')
    data.type = 'PANO'
    (data if hasattr(data, 'panorama_type') else data.cycles).panorama_type = 'EQUIRECTANGULAR'
    pano = bpy.data.objects.new('pano', data)
    pano.rotation_euler = (math.pi / 2, 0, 0)  # looks along +Y, up +Z
    scene.collection.objects.link(pano)
    shot = scene.camera
    scene.camera = pano
    r = scene.render
    size = r.resolution_x, r.resolution_y, r.resolution_percentage
    r.resolution_x, r.resolution_y, r.resolution_percentage = 4096, 2048, 100
    r.use_border = False
    r.film_transparent = False
    scene.cycles.samples = 8
    r.filepath = os.path.join(TMP, 'world.png')
    bpy.ops.render.render(write_still=True)
    scene.camera = shot
    r.resolution_x, r.resolution_y, r.resolution_percentage = size  # the exported camera's field of view depends on it
    centre = shot.matrix_world.translation if shot else (0, 0, 0)
    cols, rows, radius = 64, 32, 40.0
    verts, uvs, faces = [], [], []
    for j in range(rows + 1):
        for i in range(cols + 1):
            lon, lat = (i / cols - 0.5) * 2 * math.pi, (j / rows - 0.5) * math.pi
            verts.append((centre[0] + radius * math.cos(lat) * math.sin(lon), centre[1] + radius * math.cos(lat) * math.cos(lon),
                          centre[2] + radius * math.sin(lat)))
            uvs.append((i / cols, j / rows))
    for j in range(rows):
        for i in range(cols):
            p = j * (cols + 1) + i
            faces.append((p, p + 1, p + cols + 2, p + cols + 1))
    mesh = bpy.data.meshes.new('WorldBackdrop')
    mesh.from_pydata(verts, [], faces)
    layer = mesh.uv_layers.new(name='BakeUV')
    for loop in mesh.loops:
        layer.data[loop.index].uv = uvs[loop.vertex_index]
    mid = mesh.polygons[len(faces) // 2]
    if mid.normal.dot(mid.center - (shot.matrix_world.translation if shot else mid.center * 0)) > 0:
        mesh.flip_normals()
    mat = bpy.data.materials.new('WorldBackdrop')
    mat.use_nodes = True
    mat.use_backface_culling = True
    tex = mat.node_tree.nodes.new('ShaderNodeTexImage')
    tex.image = bpy.data.images.load(r.filepath)
    tex.image.pack()
    mat.node_tree.links.new(tex.outputs['Color'], mat.node_tree.nodes.get('Principled BSDF').inputs['Base Color'])
    mesh.materials.append(mat)
    ob = bpy.data.objects.new('WorldBackdrop', mesh)
    out_col.objects.link(ob)
    return ob


if shard == 0 and scene.world:
    kept.append(backdrop())
bpy.ops.object.select_all(action='DESELECT')
for cp in kept:
    cp.select_set(True)
cam = scene.camera if shard == 0 else None
if cam:
    cam.select_set(True)
bpy.ops.export_scene.gltf(filepath=OUT, export_format='GLB', use_selection=True, export_cameras=True,
                          export_lights=False, export_apply=True, export_image_format='JPEG',
                          export_jpeg_quality=85)
print(f'BAKE: wrote {OUT} camera {cam.name if cam else None} in {time.time() - t0:.0f}s', flush=True)
