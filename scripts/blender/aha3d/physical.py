"""Find what cannot be physically true in a room's scene. Prints one line per finding; exits 1 if there are any.

  blender -b SCENE.blend --python-exit-code 1 --python physical.py -- [ALLOW_REGEX]

HIDDEN LIGHT  a lamp in the room with no visible source around it (glass, a bulb, a shade, a flame, a fitting)
OPEN SHELL    an object that lets light through because its shadow or diffuse visibility is off
FLOATING      an object that touches nothing: the nearest surface is more than 6 mm away
INTERSECTS    two objects that pass through each other by more than 8 mm
Objects whose names match ALLOW_REGEX are left out of FLOATING and INTERSECTS (say why in the report).
"""
import re
import sys

import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
allow = re.compile(argv[0]) if argv and argv[0] else None
scene, graph = bpy.context.scene, bpy.context.evaluated_depsgraph_get()
SOURCE = re.compile(r'glass|pane|bulb|shade|lamp|lantern|flame|fire|candle|light|led|sconce|chandelier|pendant|globe|ember|log', re.I)
SOLID, MAX_POINTS = 0.008, 1500
found = []


def report(kind, text):
    found.append(kind)
    print(f'{kind:13} {text}')


class Part:
    def __init__(self, ob):
        ev = ob.evaluated_get(graph)
        me = ev.to_mesh()
        self.name, m = ob.name, ob.matrix_world
        self.points = [m @ v.co for v in me.vertices]
        self.tree = BVHTree.FromPolygons(self.points, [tuple(p.vertices) for p in me.polygons]) if me.polygons else None
        ev.to_mesh_clear()
        self.lo = Vector([min(p[i] for p in self.points) for i in range(3)]) if self.points else None
        self.hi = Vector([max(p[i] for p in self.points) for i in range(3)]) if self.points else None

    def near(self, other, gap):
        return all(self.lo[i] - gap <= other.hi[i] and other.lo[i] - gap <= self.hi[i] for i in range(3))

    def sample(self):
        return self.points[::max(1, len(self.points) // MAX_POINTS)]


meshes = [o for o in scene.objects if o.type == 'MESH' and not o.hide_render]
for ob in meshes:
    if not (ob.visible_shadow and ob.visible_diffuse) and not SOURCE.search(ob.name):
        report('OPEN SHELL', ob.name)
parts = [p for p in map(Part, meshes) if p.tree]
# the room itself: without the outdoor view
room = [p for p in parts if re.search(r'floor|ceiling|wall', p.name, re.I)]
lo = Vector([min(p.lo[i] for p in room) for i in range(3)]) if room else None
hi = Vector([max(p.hi[i] for p in room) for i in range(3)]) if room else None

for ob in scene.objects:
    if ob.type != 'LIGHT' or ob.hide_render or ob.data.type == 'SUN' or not room:
        continue
    at = ob.matrix_world.translation
    if not all(lo[i] < at[i] < hi[i] for i in range(3)):
        continue
    reach = 0.35 + max(getattr(ob.data, 'size', 0), getattr(ob.data, 'size_y', 0)) * 0.1 if ob.data.type == 'AREA' else 0.35
    if not any((hit := p.tree.find_nearest(at, reach))[0] is not None for p in parts if SOURCE.search(p.name)):
        report('HIDDEN LIGHT', f'{ob.name} ({ob.data.type}, {ob.data.energy:g} W) at {tuple(round(v, 2) for v in at)}')

listed = [p for p in parts if not (allow and allow.search(p.name))]
for p in listed:
    if p in room or not room or not all(lo[i] - 0.5 < p.lo[i] and p.hi[i] < hi[i] + 0.5 for i in range(3)):
        continue
    gap = 1.0
    for q in parts:
        if q is p or not p.near(q, min(gap, 0.3)):
            continue
        if p.tree.overlap(q.tree):
            gap = 0.0
            break
        for a, b in ((p, q), (q, p)):
            for v in a.sample():
                d = b.tree.find_nearest(v, min(gap, 0.3))[3]
                if d is not None and d < gap:
                    gap = d
    if gap > 0.006:
        report('FLOATING', f'{p.name}: nearest surface {"over 300" if gap >= 0.3 else round(gap * 1000)} mm away')

for i, p in enumerate(listed):
    for q in listed[i + 1:]:
        if not p.near(q, 0) or not p.tree.overlap(q.tree):
            continue
        deep = 0.0
        for a, b in ((p, q), (q, p)):
            for v in a.sample():
                at, normal, _, dist = b.tree.find_nearest(v, 0.3)
                if at is None or dist <= deep or (v - at).dot(normal) >= 0:
                    continue
                # inside for certain only if rays leave through the back of a face in opposite directions
                if all((h := b.tree.ray_cast(v, d))[0] is not None and h[1].dot(d) > 0 for d in (Vector((0.31, 0.2, 0.93)), Vector((-0.52, 0.7, -0.49)), Vector((0.8, -0.58, 0.12)))):
                    deep = dist
        if deep > SOLID:
            report('INTERSECTS', f'{p.name} and {q.name}: {round(deep * 1000)} mm deep')

print(f'PHYSICAL: {len(found)} findings ' + ', '.join(f'{k} {found.count(k)}' for k in sorted(set(found))))
sys.stdout.flush()
if found:
    sys.exit(1)
