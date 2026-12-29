"""Bake a reconstructed AHA-3D scene into a lit, textured GLB for a simple three.js viewer.

blender -b SCENE.blend --python bake_glb.py -- OUT.glb [DENSITY_PX_PER_M] [SAMPLES] [BATCH]

Every visible mesh is copied with modifiers applied and its original transform, given a new
Smart-UV layer and its own texture, and baked (Cycles, GPU, many objects per bake call) with
all of its light: diffuse, glossy, transmission and emission. Glossy and transmission depend on
the view, so they are baked as seen from the scene camera (the photo's viewpoint): metal, mirrors
and glass look right from there and keep that reflection when the visitor walks; what faces away from
that camera loses its shine instead (fade_far_side). Textures are saved through the scene's colour management (exposure, white
balance, view transform), so the browser shows what a render shows. The copies get one material
each and are exported with the scene camera. The source .blend is never saved.
"""
import math
import os
import re
import shutil
import sys
import tempfile
import time
import zlib

import bmesh
import bpy
import mathutils
import numpy as np

argv = sys.argv[sys.argv.index('--') + 1:]
OUT = argv[0]
DENSITY = float(argv[1]) if len(argv) > 1 else 220.0
SAMPLES = int(argv[2]) if len(argv) > 2 else 192
BATCH = int(argv[3]) if len(argv) > 3 else 200
MAX_TRIS = 60000  # per object
NIGHT_ONLY = bool(os.environ.get('BAKE_NIGHT_ONLY'))  # leave the day black: merge_night.py keeps that of an earlier bake
DENOISE = float(os.environ.get('BAKE_DENOISE', '1'))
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
scene.cycles.sample_clamp_indirect /= 2 ** max(scene.view_settings.exposure, 0)  # the limit on stray bright samples counts before the exposure: unscaled, a room exposed by 4 stops speckles
scene.cycles.use_denoising = False  # unused by baking, but it would hold GPU memory
scene.render.bake.margin = 0  # fill_gaps goes on past the edges: Blender's margin draws the noise there out into streaks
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

def volume(part, o):
    """Signed volume of the faces seen from `o`: negative when they point inward."""
    vol = 0.0
    for f in part:
        c = [v.co - o for v in f.verts]
        vol += sum(c[0].dot(c[i].cross(c[i + 1])) for i in range(1, len(c) - 1)) / 6
    return vol


def inside_out(part):
    """True when an open shell, such as a brick without a back, bulges away from its normals."""
    rim = [e.verts[0].co for f in part for e in f.edges if e.is_boundary]
    return volume(part, sum(rim, mathutils.Vector()) / len(rim)) < -0.01 * sum(f.calc_area() for f in part) ** 1.5


def faces_wall(part, world):
    """True when a part looks into what it lies on and has the room behind it. A door or chimney in front of a small share
    of a room's wall does not count: bricks laid the wrong way touch with a third of their area or more."""
    turn = world.to_3x3().inverted_safe().transposed()
    wrong = right = total = 0.0
    for f in sorted(part, key=lambda f: -f.calc_area())[:100]:
        at, out, area = world @ f.calc_center_median(), (turn @ f.normal).normalized(), f.calc_area()
        front, back = (scene.ray_cast(depsgraph, at + d * 0.0005, d, distance=0.25) for d in (out, -out))
        close = lambda hit: hit[0] and (hit[1] - at).length < 0.05
        wrong += area * bool(close(front) and not back[0])
        right += area * bool(close(back) and not front[0])
        total += area
    return wrong > max(2 * right, 0.2 * total)


def face_outward(mesh, world):
    """Turn a mesh's parts that face inward outward: a render hides them, a bake records the dark inside."""
    bm = bmesh.new()
    bm.from_mesh(mesh)
    inward, seen, shells = [], set(), []
    for first in bm.faces:
        if first in seen:
            continue
        seen.add(first)
        part, stack = [], [first]
        while stack:
            f = stack.pop()
            part.append(f)
            for g in {g for e in f.edges for g in e.link_faces} - seen:
                seen.add(g)
                stack.append(g)
        if any(e.is_boundary for f in part for e in f.edges):
            if inside_out(part):
                shells.append(part)
            continue
        if volume(part, first.verts[0].co.copy()) < 0:
            inward += part
    # a wall's bricks were all made alike: something close in front of a few of them does not count
    facing = [part for part in shells if faces_wall(part, world)]
    opened = sum(shells if len(facing) > 0.5 * len(shells) else facing, [])
    inward += opened
    if inward:
        bmesh.ops.reverse_faces(bm, faces=inward)
        bm.to_mesh(mesh)
    bm.free()
    return len(opened)


def cap_triangles(mesh):
    """Collapse a mesh denser than MAX_TRIS, before it is unwrapped: the bake then paints the lighter surface."""
    tris = sum(len(p.vertices) - 2 for p in mesh.polygons)
    if tris <= MAX_TRIS:
        return mesh
    ob = bpy.data.objects.new('cap', mesh)
    out_col.objects.link(ob)
    ob.modifiers.new('cap', 'DECIMATE').ratio = MAX_TRIS / tris
    dg = bpy.context.evaluated_depsgraph_get()
    light = bpy.data.meshes.new_from_object(ob.evaluated_get(dg), preserve_all_data_layers=True, depsgraph=dg)
    bpy.data.objects.remove(ob)
    print('BAKE: capped', mesh.name, tris, '->', sum(len(p.vertices) - 2 for p in light.polygons), flush=True)
    return light


def glow_mix(mat):
    """A flame-like material's (mix node, emission socket, index of the glow): glow mixed with transparency."""
    out = mat and mat.node_tree and next((n for n in mat.node_tree.nodes if n.type == 'OUTPUT_MATERIAL' and n.is_active_output), None)
    mix = out and out.inputs['Surface'].is_linked and out.inputs['Surface'].links[0].from_node
    if mix and mix.type == 'MIX_SHADER':
        ends = [i.links[0].from_socket if i.is_linked else None for i in mix.inputs[1:3]]
        kinds = [e and e.node.type for e in ends]
        if set(kinds) == {'EMISSION', 'BSDF_TRANSPARENT'}:
            k = kinds.index('EMISSION')
            return out, mix, ends[k], k


def bake_glow(cp, img, mats, size):
    """Bake a flame's own colour into img, and return how opaque it is per texel."""
    bpy.ops.object.select_all(action='DESELECT')
    cp.select_set(True)
    bpy.context.view_layer.objects.active = cp
    found = [(m, *glow_mix(m)) for m in mats]
    for m, out, mix, glow, k in found:
        m.node_tree.links.new(glow, out.inputs['Surface'])
    bpy.ops.object.bake(type='EMIT', use_clear=True)
    colour = np.empty(size * size * 4, np.float32)
    img.pixels.foreach_get(colour)
    for m, out, mix, glow, k in found:
        nt = m.node_tree
        em = nt.nodes.new('ShaderNodeEmission')
        fac = mix.inputs[0]
        if fac.is_linked:
            nt.links.new(fac.links[0].from_socket, em.inputs['Color'])
        else:
            em.inputs['Color'].default_value = (fac.default_value,) * 3 + (1,)
        nt.links.new(em.outputs[0], out.inputs['Surface'])
    bpy.ops.object.bake(type='EMIT', use_clear=True)
    for m, out, mix, glow, k in found:  # the flame lights the night bake too
        m.node_tree.links.new(mix.outputs[0], out.inputs['Surface'])
    a = np.empty(size * size * 4, np.float32)
    img.pixels.foreach_get(a)
    img.pixels.foreach_set(colour)
    a = a.reshape(-1, 4)[:, 0].clip(0, 1)
    return a if found[0][4] == 1 else 1 - a


def glass_surface(ob, mats):
    """Glass that is seen through in the browser too. A material's property `glass` = (r, g, b, opacity): its copy is a
    glossy surface of that tint, laid over what stands behind it. The copy must not shade the room as a solid would."""
    for m in mats:
        nt, tint = m.node_tree, tuple(m['glass'])[:3]
        bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
        bsdf.inputs['Base Color'].default_value = (*tint, 1)
        bsdf.inputs['Roughness'].default_value = 0.04
        nt.links.new(bsdf.outputs[0], next(n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL' and n.is_active_output).inputs['Surface'])
    for k in ('visible_diffuse', 'visible_glossy', 'visible_transmission', 'visible_shadow'):
        setattr(ob, k, False)


def bake_opacity(cp, img, mats, size):
    """How opaque each texel of a see-through glass is: rims, shoulders and the base, seen edge on, show more than the wall."""
    bpy.ops.object.select_all(action='DESELECT')
    cp.select_set(True)
    bpy.context.view_layer.objects.active = cp
    back = []
    for m in mats:
        nt = m.node_tree
        out = next(n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL' and n.is_active_output)
        back.append((nt, out.inputs['Surface'].links[0].from_socket, out))
        geo, split, up, ramp, em = (nt.nodes.new('ShaderNode' + k) for k in ('NewGeometry', 'SeparateXYZ', 'Math', 'MapRange', 'Emission'))
        up.operation = 'ABSOLUTE'
        nt.links.new(geo.outputs['Normal'], split.inputs[0])
        nt.links.new(split.outputs['Z'], up.inputs[0])
        nt.links.new(up.outputs[0], ramp.inputs['Value'])
        ramp.inputs['From Min'].default_value, ramp.inputs['From Max'].default_value = 0.3, 1.0
        ramp.inputs['To Min'].default_value, ramp.inputs['To Max'].default_value = m['glass'][3], min(1, m['glass'][3] * 3)
        nt.links.new(ramp.outputs[0], em.inputs['Color'])
        nt.links.new(em.outputs[0], out.inputs['Surface'])
    bpy.ops.object.bake(type='EMIT', use_clear=True)
    for nt, surface, out in back:
        nt.links.new(surface, out.inputs['Surface'])
    a = np.empty(size * size * 4, np.float32)
    img.pixels.foreach_get(a)
    return fill_gaps(a.reshape(size, size, 4)[:, :, :3])[:, :, 0].ravel().clip(0, 1)


def clear_glass(mat):
    """True for a window pane's material: nothing but transparency and a reflection."""
    kinds = {n.type for n in (mat.node_tree.nodes if mat and mat.node_tree else ())}
    if 'BSDF_TRANSPARENT' in kinds:
        return not kinds & {'BSDF_PRINCIPLED', 'BSDF_DIFFUSE', 'BSDF_TRANSLUCENT', 'BSDF_GLASS', 'BSDF_REFRACTION', 'EMISSION'}
    return kinds & {'BSDF_PRINCIPLED'} and all(
        n.inputs['Alpha'].default_value < 0.2 and not n.inputs['Alpha'].is_linked for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')


def fill_gaps(rgb, covered=None):
    """Give texels no face covered their neighbours' colour, coarse to fine and smooth: a hard edge beside an island would
    pass for detail when the noise is taken out."""
    w = ((rgb.max(2) > 0) if covered is None else covered)[:, :, None].astype(np.float32)
    levels = [(rgb * w, w)]
    while levels[-1][0].shape[0] > 1:
        c, w = (v.reshape(v.shape[0] // 2, 2, v.shape[1] // 2, 2, -1).sum((1, 3)) for v in levels[-1])
        levels.append((c, w))
    c, w = levels.pop()
    out = c / np.maximum(w, 1e-9)
    for c, w in reversed(levels):
        out = out.repeat(2, 0).repeat(2, 1)
        for axis in (0, 1):
            out = (np.roll(out, 1, axis) + out + np.roll(out, -1, axis)) / 3
        out = np.where(w > 0, c / np.maximum(w, 1e-9), out)
    return out


_dn = {}


def denoise(rgb):
    """Open Image Denoise on a scene-linear (h, w, 3) image, through a compositor-only scene."""
    h, w = rgb.shape[:2]
    if not _dn:
        sc = bpy.data.scenes.new('denoise')
        ng = bpy.data.node_groups.new('denoise', 'CompositorNodeTree')
        ng.interface.new_socket('Image', in_out='OUTPUT', socket_type='NodeSocketColor')
        src, dn, out = (ng.nodes.new(k) for k in ('CompositorNodeImage', 'CompositorNodeDenoise', 'NodeGroupOutput'))
        ng.links.new(src.outputs[0], dn.inputs['Image'])
        ng.links.new(dn.outputs[0], out.inputs[0])
        sc.compositing_node_group = ng
        sc.render.engine = 'BLENDER_WORKBENCH'
        sc.camera = bpy.data.objects.new('denoise', bpy.data.cameras.new('denoise'))
        sc.collection.objects.link(sc.camera)
        sc.render.image_settings.file_format = 'OPEN_EXR'
        sc.render.image_settings.color_depth = '32'
        sc.render.resolution_percentage = 100
        _dn.update(scene=sc, src=src)
    sc = _dn['scene']
    im = bpy.data.images.new('dn_src', w, h, float_buffer=True)
    im.pixels.foreach_set(np.concatenate([rgb, np.ones((h, w, 1), np.float32)], 2).astype(np.float32).ravel())
    _dn['src'].image = im
    sc.render.resolution_x, sc.render.resolution_y = w, h
    sc.render.filepath = os.path.join(TMP, 'dn.exr')
    bpy.ops.render.render(write_still=True, scene=sc.name)
    got = bpy.data.images.load(sc.render.filepath)
    a = np.empty(w * h * 4, np.float32)
    got.pixels.foreach_get(a)
    bpy.data.images.remove(got)
    bpy.data.images.remove(im)
    return a.reshape(h, w, 4)[:, :, :3]


def fade_far_side(mat, eye):
    """Take the shine off what faces away from the camera at `eye`: seen from behind, every surface is a mirror for the
    sky, and the bake would keep that as white tile edges and rusty cutlery."""
    nt = mat.node_tree
    new, link = nt.nodes.new, nt.links.new
    for bsdf in [n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED']:
        geo, to_eye, unit, dot, fade = (new(f'ShaderNode{k}') for k in ('NewGeometry', 'VectorMath', 'VectorMath', 'VectorMath', 'MapRange'))
        to_eye.operation, unit.operation, dot.operation = 'SUBTRACT', 'NORMALIZE', 'DOT_PRODUCT'
        to_eye.inputs[0].default_value = eye
        link(geo.outputs['Position'], to_eye.inputs[1])
        link(to_eye.outputs[0], unit.inputs[0])
        link(unit.outputs[0], dot.inputs[0])
        link(geo.outputs['Normal'], dot.inputs[1])
        fade.interpolation_type = 'SMOOTHSTEP'
        fade.inputs['From Max'].default_value = 0.2
        link(dot.outputs['Value'], fade.inputs['Value'])
        for name in ('Specular IOR Level', 'Coat Weight', 'Metallic'):
            sock, mul = bsdf.inputs[name], new('ShaderNodeMath')
            mul.operation = 'MULTIPLY'
            mul.inputs[0].default_value = sock.default_value
            if sock.is_linked:
                link(sock.links[0].from_socket, mul.inputs[0])
            link(fade.outputs[0], mul.inputs[1])
            link(mul.outputs[0], sock)


# 1. copies, UVs, bake images and temporary materials
jobs = []
for ob in sources:
    mesh = bpy.data.meshes.new_from_object(ob.evaluated_get(depsgraph), preserve_all_data_layers=True, depsgraph=depsgraph)
    if not mesh.polygons:
        continue
    glass = mesh.materials and all(m and 'glass' in m for m in mesh.materials)
    if mesh.materials and not glass and all(clear_glass(m) for m in mesh.materials):
        print('BAKE: left out clear glass', ob.name, flush=True)  # what is behind it shows instead
        continue
    mesh = cap_triangles(mesh)
    turned = face_outward(mesh, ob.matrix_world)
    if turned:
        print(f'BAKE: turned {turned} faces of open parts outward on {ob.name}', flush=True)
    cp = bpy.data.objects.new(ob.name + '_baked', mesh)
    cp.matrix_world = ob.matrix_world.copy()
    if 'bake_px' in ob:
        cp['bake_px'] = ob['bake_px']
    for k in ('visible_camera', 'visible_diffuse', 'visible_glossy', 'visible_transmission', 'visible_shadow'):
        setattr(cp, k, getattr(ob, k))  # a bulb's glass that casts no shadow must not start to block its lamp
    out_col.objects.link(cp)
    sx, sy, sz = ob.matrix_world.to_scale()
    area = sum(p.area for p in mesh.polygons) * abs(sx * sy * sz) ** (2 / 3)
    # at least DENSITY, and room for every face of a small detailed object
    want = max(math.sqrt(area) * DENSITY, math.sqrt(len(mesh.polygons) * 24), 128)
    size = int(min(4096, 2 ** round(math.log2(want))))
    size = int(ob.get('bake_px', size))  # small print and fine weave can ask for more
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
        if scene.camera and not glass:
            fade_far_side(m, scene.camera.matrix_world.translation)
        m.node_tree.nodes.active = node
        mesh.materials[i] = m
        temp.append(m)
    if glass:
        glass_surface(cp, temp)
    jobs.append((cp, img, temp, size))

def uv_areas(me):
    """Per triangle: signed area in the bake UVs, and area on the mesh."""
    me.calc_loop_triangles()
    uv = np.empty(len(me.loops) * 2, np.float32)
    me.uv_layers['BakeUV'].data.foreach_get('uv', uv)
    tri = np.empty(len(me.loop_triangles) * 3, np.int32)
    me.loop_triangles.foreach_get('loops', tri)
    real = np.empty(len(me.loop_triangles), np.float32)
    me.loop_triangles.foreach_get('area', real)
    a, b, c = uv.reshape(-1, 2)[tri.reshape(-1, 3)].transpose(1, 0, 2)
    return ((b - a)[:, 0] * (c - a)[:, 1] - (b - a)[:, 1] * (c - a)[:, 0]) / 2, real


def uv_overlap(me, cells=128, samples=4_000_000):
    """Share of the bake UVs that lie on top of each other, such as a cloth's front on its lining."""
    flat, _ = uv_areas(me)
    flat = np.abs(flat)
    if flat.sum() <= 0:
        return 0.0
    uv = np.empty(len(me.loops) * 2, np.float32)
    me.uv_layers['BakeUV'].data.foreach_get('uv', uv)
    tri = np.empty(len(me.loop_triangles) * 3, np.int32)
    me.loop_triangles.foreach_get('loops', tri)
    # points spread evenly over the triangles' area: a cell covered once gets its own share, one covered twice gets double
    rng = np.random.default_rng(0)
    t = np.repeat(np.arange(len(flat)), rng.multinomial(samples, flat / flat.sum(dtype=np.float64)))
    a, b = rng.random((2, len(t)), np.float32)
    a, b = np.where(a + b > 1, 1 - a, a), np.where(a + b > 1, 1 - b, b)
    p, q, r = uv.reshape(-1, 2)[tri.reshape(-1, 3)[t]].transpose(1, 0, 2)
    x, y = np.clip((p + a[:, None] * (q - p) + b[:, None] * (r - p)) * cells, 0, cells - 1).astype(int).T
    cover = np.bincount(y * cells + x, minlength=cells ** 2) * (flat.sum() * cells ** 2 / samples)
    return float(np.maximum(cover - 1.25, 0).sum() / cover.sum())


def lies_flat(me):
    """True when the bake UVs keep every part about its real size, nothing lies on top of anything else, and most corners
    are whole: an orange cut into a patch per face lies flat too, but bleeds at every border."""
    flat, real = uv_areas(me)
    ok = real > 1e-12
    if not ok.any():
        return False
    vert = np.empty(len(me.loops), np.int32)
    me.loops.foreach_get('vertex_index', vert)
    uv = np.empty(len(me.loops) * 2, np.float32)
    me.uv_layers['BakeUV'].data.foreach_get('uv', uv)
    if len(np.unique(np.column_stack([vert, uv.reshape(-1, 2).round(5)]), axis=0)) > 2 * len(np.unique(vert)):
        return False
    k = flat[ok] / real[ok]
    mid = np.median(np.abs(k))
    good = np.sign(np.median(k)) * k > mid * 0.4
    return bool(np.abs(flat).sum() > 0.05 and real[ok][good].sum() > 0.985 * real[ok].sum() and uv_overlap(me) < 0.02)


def lay_flat(cp, size, hard):
    """Unwrap cloth as whole sheets, cut only at edges sharper than `hard` degrees: a projection cuts every fold into
    strips a texel wide, which speckle. False when the shape does not lie flat (closed or strongly curved)."""
    me = cp.data
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.mesh.mark_seam(clear=True)
    bpy.ops.mesh.select_all(action='DESELECT')
    bpy.ops.mesh.select_mode(type='EDGE')
    bpy.ops.mesh.edges_select_sharp(sharpness=math.radians(hard))
    bpy.ops.mesh.mark_seam(clear=False)
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.unwrap(method='ANGLE_BASED', fill_holes=False, margin_method='ADD', margin=3 / size)
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.pack_islands(rotate=True, margin_method='ADD', margin=3 / size)
    bpy.ops.object.mode_set(mode='OBJECT')
    return lies_flat(me)


def own_layout(cp, size):
    """Use the layout the object was modelled with, such as a cloth's pattern or a turned shape unrolled: a shape that
    closes on itself has no edge to cut at. A lining is its front mirrored, so mirrored faces move beside the others."""
    me = cp.data
    own = next((u for u in me.uv_layers if u.name != 'BakeUV'), None)
    if own is None:
        return False
    uv = np.empty(len(me.loops) * 2, np.float32)
    own.data.foreach_get('uv', uv)
    uv = uv.reshape(-1, 2)
    me.uv_layers['BakeUV'].data.foreach_set('uv', uv.ravel())
    flat, _ = uv_areas(me)
    face = np.empty(len(me.loop_triangles), np.int32)
    me.loop_triangles.foreach_get('polygon_index', face)
    count = np.empty(len(me.polygons), np.int32)
    me.polygons.foreach_get('loop_total', count)
    mirrored = np.repeat(np.bincount(face, flat, len(me.polygons)) < 0, count)
    uv[mirrored] = uv[mirrored] * (-1, 1) + (2 * uv[:, 0].max() + 1, 0)
    me.uv_layers['BakeUV'].data.foreach_set('uv', uv.ravel())
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.pack_islands(rotate=True, margin_method='ADD', margin=3 / size)
    bpy.ops.object.mode_set(mode='OBJECT')
    return lies_flat(me)


def unwrap(cp, size):
    """Unwrap one object; returns the share of its texture that is used, and whether it lies flat."""
    bpy.ops.object.select_all(action='DESELECT')
    cp.select_set(True)
    bpy.context.view_layer.objects.active = cp
    # a rounded hem has no sharp edge: cut at gentler ones until front and lining come apart
    flat = len(cp.data.polygons) > 200 and (any(lay_flat(cp, size, hard) for hard in (60, 40, 25)) or own_layout(cp, size))
    if not flat:
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        bpy.ops.mesh.mark_seam(clear=True)  # those of lay_flat
        # a gap of a few texels, added rather than scaled: scaled gaps let fringe threads crowd out the rug
        bpy.ops.uv.smart_project(angle_limit=math.radians(66), margin_method='ADD', island_margin=3 / size)
    bpy.ops.object.mode_set(mode='OBJECT')
    used = float(np.abs(uv_areas(cp.data)[0]).sum())
    if len(cp.data.polygons) > 2000:
        print(f'BAKE: {"laid flat" if flat else "projected"} {cp.name}, texture used {used:.0%}', flush=True)
    return used, flat


def cut_lengths(mesh, step=1.0):
    """Cut a mesh apart on a grid: a skirting board round a room unwraps to a ring that is mostly empty texture."""
    bm = bmesh.new()
    bm.from_mesh(mesh)
    for axis in range(3):
        at = [v.co[axis] for v in bm.verts]
        no = mathutils.Vector((axis == 0, axis == 1, axis == 2))
        for k in range(1, int((max(at) - min(at)) / step) + 1):
            r = bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=no * (min(at) + k * step + 0.0137), plane_no=no, dist=1e-6)
            bmesh.ops.split_edges(bm, edges=[e for e in r['geom_cut'] if isinstance(e, bmesh.types.BMEdge)])
    bm.to_mesh(mesh)
    bm.free()


# Smart UV project each copy on its own: a multi-object edit session packs every object's
# islands into one shared 0-1 space, leaving small objects sub-pixel in their own texture.
for k, (cp, img, temp, size) in enumerate(jobs):
    used, flat = unwrap(cp, size)
    if used < 0.4 and (flat or len(cp.data.polygons) < 5000) and max(cp.dimensions) > 1.5:
        cut_lengths(cp.data)
        before, (used, _) = used, unwrap(cp, size)
        print(f'BAKE: cut {cp.name}, texture used {before:.0%} -> {used:.0%}', flush=True)
    area = sum(p.area for p in cp.data.polygons) * abs(math.prod(cp.matrix_world.to_scale())) ** (2 / 3)
    sharp = DENSITY * 0.6 * min(max(2 / max(cp.dimensions), 1), 8)  # small things are looked at from close by
    new = size
    while new < 2048 and 'bake_px' not in cp and new * math.sqrt(used / max(area, 1e-9)) < sharp:  # folds and gaps left it blurred
        new *= 2
    if new > size:
        img.scale(new, new)
        jobs[k] = (cp, img, temp, new)
print(f'BAKE: prepared {len(jobs)} copies in {time.time() - t0:.0f}s', flush=True)

# hide sources from rendering so copies do not double-occlude; copies stand in for them
for ob in sources:
    ob.hide_render = True

# Every bake goes to disk batch by batch and leaves memory: a run that was cut off goes on from there, and a large room fits.
# The name holds what the picture depends on, so another layout, size or sample count is not taken for this one.
SAVED = os.path.splitext(OUT)[0] + '_saved'
os.makedirs(SAVED, exist_ok=True)


def saved(what, k):
    cp, _, _, size = jobs[k]
    uv = np.empty(len(cp.data.loops) * 2, np.float32)
    cp.data.uv_layers['BakeUV'].data.foreach_get('uv', uv)
    key = zlib.crc32(cp.name.encode(), zlib.crc32(uv.round(4).tobytes()))
    return os.path.join(SAVED, f'{what}_{k:05d}_{size}_{SAMPLES}_{key:08x}.npy')


def save(what, k):
    """Write object k's bake image (scene-linear, half floats) and free its memory."""
    _, img, _, size = jobs[k]
    a = np.empty(size * size * 4, np.float32)
    img.pixels.foreach_get(a)
    path = saved(what, k)
    with open(path + '.tmp', 'wb') as f:
        np.save(f, a.reshape(size, size, 4)[:, :, :3].astype(np.float16))
    os.replace(path + '.tmp', path)
    img.buffers_free()
    img.generated_width = img.generated_height = size  # it comes back blank, and at its first size if it was scaled


def bake_all(what, step=BATCH, **kind):
    """Bake every copy that is not saved yet, in the light the scene has now or its bare colour."""
    todo = [k for k in range(len(jobs)) if not os.path.exists(saved(what, k))]
    if len(todo) < len(jobs):
        print(f'BAKE: {what} {len(jobs) - len(todo)}/{len(jobs)} kept from the last run', flush=True)
    for b in range(0, len(todo), step):
        bpy.ops.object.select_all(action='DESELECT')
        for k in todo[b:b + step]:
            jobs[k][0].select_set(True)
        bpy.context.view_layer.objects.active = jobs[todo[b]][0]
        bpy.ops.object.bake(use_clear=True, **kind)
        for k in todo[b:b + step]:
            save(what, k)
        print(f'BAKE: {what} {len(jobs) - len(todo) + min(b + step, len(todo))}/{len(jobs)} at {time.time() - t0:.0f}s', flush=True)


def bake_buried():
    """Which texels lie inside something large. A wall is often a shell without a bottom: daylight floods the floor under
    it, and that white would show as a line along the wall's foot. Here nothing gives light but the large surfaces, red on
    their back and green on their front, so a buried texel comes out red."""
    glow = bpy.data.materials.new('buried')
    glow.use_nodes = True
    nt = glow.node_tree
    nt.nodes.clear()
    geo, tint, emit, matte, both, out = (nt.nodes.new(f'ShaderNode{k}') for k in ('NewGeometry', 'Mix', 'Emission', 'BsdfDiffuse', 'AddShader', 'OutputMaterial'))
    tint.data_type = 'RGBA'
    tint.inputs[6].default_value, tint.inputs[7].default_value = (0, 1, 0, 1), (1, 0, 0, 1)
    matte.inputs['Color'].default_value = (1, 1, 1, 1)
    for a, b in ((geo.outputs['Backfacing'], tint.inputs[0]), (tint.outputs[2], emit.inputs['Color']), (emit.outputs[0], both.inputs[0]),
                 (matte.outputs[0], both.inputs[1]), (both.outputs[0], out.inputs['Surface'])):
        nt.links.new(a, b)
    room = bpy.data.scenes.new('buried')
    room.render.engine = 'CYCLES'
    room.cycles.device = scene.cycles.device
    room.cycles.samples = 64
    room.cycles.use_denoising = False
    room.cycles.max_bounces = room.cycles.diffuse_bounces = 1
    room.render.bake.margin = scene.render.bake.margin
    names = {cp.name for cp, *_ in jobs}
    for ob in [ob for ob in scene.objects if ob.type in GEOM and ob.visible_get() and not ob.hide_render and ob.name not in names]:
        if max(ob.dimensions) < 1.5:
            continue
        mesh = bpy.data.meshes.new_from_object(ob.evaluated_get(depsgraph), depsgraph=depsgraph)  # a wall of another part
        face_outward(mesh, ob.matrix_world)
        mesh.materials.clear()
        mesh.materials.append(glow)
        stand = bpy.data.objects.new('stand', mesh)
        stand.matrix_world = ob.matrix_world.copy()
        room.collection.objects.link(stand)
    for cp, img, temp, _ in jobs:
        mat = glow.copy()
        mat.node_tree.nodes.active = node = mat.node_tree.nodes.new('ShaderNodeTexImage')
        node.image = img
        for i in range(len(temp)):
            cp.data.materials[i] = mat
        cp['seen'] = [cp.visible_diffuse, cp.visible_shadow]
        cp.visible_diffuse = cp.visible_shadow = max(cp.dimensions) >= 1.5  # not a lampshade around its bulb
        room.collection.objects.link(cp)
    bpy.context.window.scene = room
    bake_all('buried', type='DIFFUSE', pass_filter={'DIRECT', 'INDIRECT'})
    bpy.context.window.scene = scene
    for cp, _, temp, _ in jobs:
        for i, m in enumerate(temp):
            cp.data.materials[i] = m
        cp.visible_diffuse, cp.visible_shadow = (bool(v) for v in cp['seen'])
        del cp['seen']
    for ob in [ob for ob in room.objects if ob.name not in names]:
        bpy.data.meshes.remove(ob.data)
    bpy.data.scenes.remove(room)


LIT = dict(type='COMBINED', pass_filter={'DIRECT', 'INDIRECT', 'DIFFUSE', 'GLOSSY', 'TRANSMISSION', 'EMIT'})
opacities = {cp.name: bake_opacity(cp, img, temp, size) for cp, img, temp, size in jobs if all('glass' in m for m in temp)}

bake_buried()

# 2. bake in batches
if not NIGHT_ONLY:
    bake_all('day', **LIT)


def night():
    """Switch the scene to night: multiply every light, World and glow by its `night` property. False when none has one."""
    found = False
    for lamp in {o.data for o in scene.objects if o.type == 'LIGHT'}:
        k = lamp.get('night', next((o['night'] for o in scene.objects if o.data is lamp and 'night' in o), None))
        if k is not None:
            lamp.energy *= k
            found = True
    owners = [(m, m.get('night', m.original.get('night') if m.original else None)) for m in bpy.data.materials]
    if scene.world:
        owners.append((scene.world, scene.world.get('night')))
    for owner, k in owners:
        if k is None or not owner.node_tree:
            continue
        found = True
        nt = owner.node_tree
        for n in list(nt.nodes):
            sock = n.inputs.get('Emission Strength') if n.type == 'BSDF_PRINCIPLED' else n.inputs.get('Strength') if n.type in {'EMISSION', 'BACKGROUND'} else None
            if sock is None:
                continue
            if sock.is_linked:
                mul = nt.nodes.new('ShaderNodeMath')
                mul.operation = 'MULTIPLY'
                mul.inputs[1].default_value = k
                nt.links.new(sock.links[0].from_socket, mul.inputs[0])
                nt.links.new(mul.outputs[0], sock)
            else:
                sock.default_value *= k
    return found


def bake_colours():
    """The bare colour of every copy, in a scene that holds only the copies: Cycles loads the whole scene for each object."""
    bare = bpy.data.scenes.new('colours')
    bare.render.engine = 'CYCLES'
    bare.cycles.device = 'CPU'
    bare.cycles.samples = 16
    bare.cycles.use_denoising = False
    bare.render.bake.margin = scene.render.bake.margin
    for cp, *_ in jobs:
        bare.collection.objects.link(cp)
    bpy.context.window.scene = bare
    bake_all('colour', type='DIFFUSE', pass_filter={'COLOR'})
    bpy.context.window.scene = scene
    bpy.data.scenes.remove(bare)


flames = {cp.name: bake_glow(cp, img, temp, size) for cp, img, temp, size in jobs if all(glow_mix(m) for m in temp)}
alphas = flames | opacities
for k, (cp, *_) in enumerate(jobs):
    if cp.name in flames:
        save('day', k)

# A bake that ran out of GPU memory leaves its images black without raising.
black = 0 if NIGHT_ONLY else sum(not (np.load(saved('day', k)) > 0).any() for k in range(len(jobs)))
print(f'BAKE: {black}/{len(jobs)} textures fully black', flush=True)
if black > len(jobs) * 0.3:
    shutil.rmtree(SAVED)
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

def add_night(nt, image, uv=None):
    """The night bake travels in the emissive slot of the glTF material (packages/render baked-hours.ts reads it)."""
    tex = nt.nodes.new('ShaderNodeTexImage')
    tex.image = image
    if uv:
        nt.links.new(uv, tex.inputs['Vector'])
    bsdf = nt.nodes.get('Principled BSDF')
    nt.links.new(tex.outputs['Color'], bsdf.inputs['Emission Color'])
    bsdf.inputs['Emission Strength'].default_value = 1


def backdrop(name):
    """A picture of the scene's World as it is lit now, all round (equirectangular)."""
    hidden = [ob for ob in scene.objects if not ob.hide_render]
    samples = scene.cycles.samples
    for ob in hidden:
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
    width = int(os.environ.get('BAKE_BACKDROP', 4096))  # 8192 where trees fill the windows
    r.resolution_x, r.resolution_y, r.resolution_percentage = width, width // 2, 100
    r.use_border = False
    r.film_transparent = False
    scene.cycles.samples = 8
    r.filepath = os.path.join(TMP, name + '.png')
    bpy.ops.render.render(write_still=True)
    scene.camera = shot
    r.resolution_x, r.resolution_y, r.resolution_percentage = size  # the exported camera's field of view depends on it
    scene.cycles.samples = samples
    for ob in hidden:
        ob.hide_render = False
    im = bpy.data.images.load(r.filepath)
    im.pack()
    return im


def backdrop_sphere(day, dark):
    """The World as a sphere around the room, seen through the windows (inward faces, single-sided)."""
    shot = scene.camera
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
    tex.image = day
    mat.node_tree.links.new(tex.outputs['Color'], mat.node_tree.nodes.get('Principled BSDF').inputs['Base Color'])
    if dark:
        add_night(mat.node_tree, dark)
    mesh.materials.append(mat)
    ob = bpy.data.objects.new('WorldBackdrop', mesh)
    out_col.objects.link(ob)
    return ob


def to_texture(name, rgb, colour, covered, behind, alpha=None):
    """A packed 8-bit display-encoded texture from a scene-linear (size, size, 3) bake and the surface's bare colour.
    `covered`: the texels on a face; `behind`: how much of what each one sees is the back of a wall or floor. From half on it
    is buried and takes its neighbours' light; one partly buried is at most as bright as they are, for light only leaks in."""
    size = rgb.shape[0]
    rgb, colour = (np.nan_to_num(a.astype(np.float32), nan=0.0, posinf=1.0, neginf=0.0) for a in (rgb, colour))
    # the light alone is smooth: without the grain and weave of the colour all that is left to take out is noise
    colour = np.maximum(fill_gaps(colour, covered), 0.02).astype(np.float32)
    light = rgb / colour
    near = fill_gaps(light, covered & (behind <= 0.05))
    light = np.where((covered & (behind <= 0.5))[:, :, None], np.where((behind > 0.05)[:, :, None], np.minimum(light, near), light), near)
    clean = light = light.astype(np.float32)
    if DENOISE > 0:  # below 1: keep a share of the raw bake
        clean = DENOISE * np.maximum(denoise(light), 0) + (1 - DENOISE) * light
    clean = clean * colour
    a = np.ones((size * size, 4), np.float32)
    a[:, :3] = to_display(clean.reshape(-1, 3))
    if alpha is not None:
        a[:, 3] = alpha
    png = bpy.data.images.new(name, size, size, alpha=alpha is not None)
    png.pixels.foreach_set(a.ravel())
    png.filepath_raw = os.path.join(TMP, name.replace('/', '_') + '.png')
    png.file_format = 'PNG'
    png.save()
    png.pack()
    return png


scene_day = backdrop('world') if shard == 0 and scene.world else None
bake_colours()
night_found = night()
if night_found:
    bake_all('night', **LIT)

kept = []
for k, (cp, img, temp, size) in enumerate(jobs):
    kept.append(cp)
    day, colour, late = (np.load(f) if os.path.exists(f) else None for f in (saved(what, k) for what in ('day', 'colour', 'night')))
    back, front = np.moveaxis(np.load(saved('buried', k)), 2, 0)[:2].astype(np.float32)
    seen = back + front
    covered = (seen > 0) | (colour.max(2) > 0) | (day is not None and day.max(2) > 0)
    behind = np.where(covered & (cp.name not in alphas), back / np.maximum(seen, 1e-6), 0)
    if cp.name not in alphas and (seen > 0).any() and np.percentile(seen[seen > 0], 75) > 1.8:
        behind[covered & (seen < 0.05)] = 1  # a part of the room that sees nothing but sky: a beam's top above the ceiling
    hidden = covered & (behind > 0.5)  # light leaks one texel past such an edge
    for way in (0, 1):
        hidden = hidden | np.roll(hidden, 1, way) | np.roll(hidden, -1, way)
    behind[hidden & (behind <= 0.05)] = 0.06
    if not (covered & (behind <= 0.05)).any():  # nothing of it lies open: no neighbour to go by
        behind[:] = 0
    png = to_texture(f'{k:05d}', np.zeros_like(colour) if day is None else day, colour, covered, behind, alphas.get(cp.name))
    dark = png if cp.name in flames else to_texture(f'{k:05d}_night', late, colour, covered, behind) if night_found else None  # a flame burns alike day and night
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
    if cp.name in alphas:
        nt.links.new(tex.outputs['Alpha'], bsdf.inputs['Alpha'])
    if dark:
        add_night(nt, dark, uvn.outputs['UV'])
    mesh = cp.data
    mesh.materials.clear()
    mesh.materials.append(final)
    for m in temp:
        bpy.data.materials.remove(m)
    for u in [u for u in mesh.uv_layers if u.name != 'BakeUV']:
        mesh.uv_layers.remove(u)

if scene_day:
    kept.append(backdrop_sphere(scene_day, backdrop('world_night') if night_found else None))
bpy.ops.object.select_all(action='DESELECT')
for cp in kept:
    cp.select_set(True)
cam = scene.camera if shard == 0 else None
if cam:
    # glTF has no lens shift: tilt the exported camera to the shifted picture's centre instead
    d = cam.data
    if d.shift_x or d.shift_y:
        k = d.sensor_width / d.lens
        cam.animation_data_clear()
        cam.matrix_world = cam.matrix_world @ mathutils.Euler((math.atan(d.shift_y * k), -math.atan(d.shift_x * k), 0)).to_matrix().to_4x4()
        d.shift_x = d.shift_y = 0
    cam.select_set(True)
bpy.ops.export_scene.gltf(filepath=OUT, export_format='GLB', use_selection=True, use_active_scene=True, export_cameras=True,
                          export_lights=False, export_apply=True, export_image_format='JPEG',
                          export_jpeg_quality=85)
print(f'BAKE: wrote {OUT} camera {cam.name if cam else None} in {time.time() - t0:.0f}s', flush=True)
shutil.rmtree(SAVED)
shutil.rmtree(TMP)
