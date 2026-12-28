"""Put a baked hall and its separate pieces into the world of the Rug Exhibition Hall, keeping its shop, guide and voices.

    python hall_world.py ROOM.json SHOTS.json META.json

ROOM.json comes from tessellate_glb.py run with the hall's entities.json: room.glb and pieces/ID.glb lie beside it. The world
keeps its own coordinates (the guide's stops stand where they stood); every piece keeps its entity id, name, tags and product.
"""
import json
import os
import re
import shutil
import sys

SLUG = 'rug-exhibition-hall'
repo = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../..'))
pub = f'{repo}/apps/studio/public/templates'
room_path, shots_path, meta_path = sys.argv[1:4]
src = os.path.dirname(os.path.abspath(room_path))
room, shots, about = (json.load(open(p)) for p in (room_path, shots_path, meta_path))
file = f'{pub}/worlds/{SLUG}.json'
doc = json.load(open(file))
world, old = doc['world'], doc['world']['entities']

models = f'{pub}/models/{SLUG}'
shutil.rmtree(models, ignore_errors=True)
os.makedirs(models)
for name in ['room', 'outside'] + [f'pieces/{k}' for k in room['pieces']]:
    if os.path.exists(f'{src}/{name}.glb'):
        shutil.copy(f'{src}/{name}.glb', f'{models}/{os.path.basename(name)}.glb')

sx, sy, sz = room['shift']  # Blender axes; the bake was moved by this, the world was not
back = (-sx, -sz, sy)
world_of = lambda v: [round(v[0], 4), round(v[2], 4), round(-v[1], 4)]
# the studio centres a loaded model in x / z and stands it on its lowest point
place = lambda b: [round((b['min'][0] + b['max'][0]) / 2 + back[0], 4), round(b['min'][1] + back[1], 4), round((b['min'][2] + b['max'][2]) / 2 + back[2], 4)]
solid = lambda how: {'body': 'static', 'collider': how}


def model(eid, name, tags, bounds, was=None, physics=None):
    e = {'id': eid, 'name': name, 'parent': None, 'template': False, 'visible': True, 'castShadow': False, 'receiveShadow': False,
         'tags': tags, 'behaviors': [], 'state': {}, 'shape': {'kind': 'model', 'url': f'./templates/models/{SLUG}/{eid}.glb'},
         'transform': {'position': place(bounds), 'rotation': [0, 0, 0], 'scale': [1, 1, 1]}}
    if was and was.get('product'):
        e['product'] = was['product']
    if physics:
        e['physics'] = physics
    return e


entities = {'room': model('room', about['title'], ['scenery', 'aha3d', 'interior'], room['bounds'], physics=solid('trimesh'))}
if 'outside' in room:
    entities['outside'] = model('outside', 'Outdoor view', ['scenery', 'aha3d', 'nocollide', 'backdrop'], room['outside'])
for eid, bounds in room['pieces'].items():
    was = old[eid]
    tags = [t for t in was['tags'] if t not in ('arch', 'furniture', 'placed')] + ['aha3d']
    entities[eid] = model(eid, was['name'], tags, bounds, was, None if eid.startswith(('wall-rug', 'rug-')) else solid('trimesh'))
world['entities'] = entities

name = lambda s: re.sub(r'^\d+[_ -]*', '', s).replace('_', ' ').replace('-', ' ').capitalize()[:60]
world['views'] = [{'name': name(s['name']), 'position': world_of(s['position']), 'target': world_of(s['target']), 'fov': max(20, min(100, s['fov']))} for s in shots[:12]]
first = world['views'][0]
world['opening'] = {k: first[k] for k in ('position', 'target', 'fov')}
world['description'] = about['description']
world['environment'] = json.load(open(f'{pub}/worlds/sage-hotel-bedroom.json'))['world']['environment']  # as every baked room
world['tests'] = []
cam = room['camera']
world['player'] |= {'spawn': [first['position'][0], 0.05, first['position'][2]], 'yaw': cam['yaw'], 'moveSpeed': 2.8}
json.dump(doc, open(file, 'w'), indent=1)
missing = [s if isinstance(s, str) else s['at'] for s in world['guide']['tour'] if (s if isinstance(s, str) else s['at']) not in entities]
print(len(entities), 'entities,', sum('product' in e for e in entities.values()), 'products; tour stops missing:', missing)
