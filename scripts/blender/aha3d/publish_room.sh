#!/usr/bin/env bash
# Add a finished AHA-3D room to the studio's Rooms gallery, commit it and push (Vercel deploys main).
#
#   scripts/blender/aha3d/publish_room.sh <room-id> <room.glb> <photo.png> <prompt.txt>
#
# Writes apps/studio/public/templates/models/<slug>/room.glb, templates/worlds/<slug>.json, the two card thumbnails,
# a manifest entry (origin 'room', featured) and a WALK publish row. <room.glb> comes from tessellate_glb.py, with its
# camera / bounds sidecar <room>.json next to it.
set -euo pipefail
id="$1"; glb="$2"; photo="$3"; promptf="$4"
here="$(cd "$(dirname "$0")" && pwd)"; repo="$(cd "$here/../../.." && pwd)"
BLENDER="${BLENDER:-$HOME/opt/blender-5.2.5-linux-x64/blender}"
PY="${AHA3D_PYTHON:-$HOME/ssd/conda/envs/aha3d/bin/python}"

hour="${ROOM_HOUR:-}"  # a room that opens in the evening: its hour (19 to 24)
case "$id" in
  living)  slug=sunlit-living-room;  title='Sunlit Living Room';  desc='A Scandinavian living room in late-afternoon sun: oak floor, linen curtains, a grey sofa, a walnut table and a leather lounge chair.';;
  bedroom) slug=sage-hotel-bedroom;  title='Sage Hotel Bedroom';  desc='A boutique-hotel bedroom in soft morning light: sage walls, herringbone oak, a mustard velvet bed and a cane armchair.';;
  kitchen) slug=golden-hour-kitchen; title='Golden Hour Kitchen'; desc='A modern kitchen and dining room at golden hour: green cabinets, a marble island with stools and an oak table by the garden window.';;
  library) hour=19.5; slug=winter-library;      title='Winter Library';      desc='A home library on a winter evening: walnut bookshelves, a fire in the stone hearth, a Chesterfield sofa and a wingback chair.';;
  *)       slug="$id-room"; meta="$(dirname "$promptf")/finish/meta.json"  # the builder names its room
           title="$("$PY" -c "import json,sys; print(json.load(open(sys.argv[1]))['title'])" "$meta")"
           desc="$("$PY" -c "import json,sys; print(json.load(open(sys.argv[1]))['description'])" "$meta")";;
esac
# one room at a time: the edits, commit, rebase and push are serialised across parallel runs
exec 9>"${TMPDIR:-/tmp}/aether-publish.lock"; flock 9
prompt="$(cat "$promptf" 2>/dev/null || echo "$title")"
pub="$repo/apps/studio/public/templates"
mkdir -p "$pub/models/$slug"
cp "$glb" "$pub/models/$slug/room.glb"
[ -s "$(dirname "$glb")/outside.glb" ] && cp "$(dirname "$glb")/outside.glb" "$pub/models/$slug/"

# thumbnails: the baked GLB from the photo camera
png="$(dirname "$glb")/thumb.png"
"$BLENDER" -b --python "$here/thumbnail.py" -- "$glb" "$png" ${hour:+night} > "$(dirname "$glb")/thumb.log" 2>&1
# then compress what the studio serves (Blender cannot read the compressed files back)
( cd "$repo" && npx tsx "$here/compress_glb.ts" "$pub/models/$slug"/*.glb )

"$PY" - "$repo" "$slug" "$title" "$desc" "$prompt" "${glb%.*}.json" "$png" "$promptf" "$hour" <<'EOF'
import json, os, re, sys
from PIL import Image
repo, slug, title, desc, prompt, meta_path, png, prompt_file, hour = sys.argv[1:]
pub = f'{repo}/apps/studio/public/templates'
meta = json.load(open(meta_path))
cam = meta['camera']
# thumbnails within the gallery budgets (640 px <= 40 KB, 1280 px <= 110 KB)
im = Image.open(png).convert('RGB')
for path, width, budget in ((f'{pub}/{slug}@2x.webp', 1280, 110 * 1024), (f'{pub}/{slug}.webp', 640, 40 * 1024)):
    t = im.resize((width, width * 9 // 16), Image.LANCZOS)
    for q in range(86, 20, -4):
        t.save(path, 'WEBP', quality=q, method=6)
        if os.path.getsize(path) <= budget: break

# the builder's shots (Blender axes, z up) become the stops of the studio's Tour
shots_path = os.path.join(os.path.dirname(prompt_file), 'finish', 'shots.json')
up = lambda v: [round(v[0] + meta['shift'][0], 4), round(v[2] + meta['shift'][2], 4), round(-v[1] - meta['shift'][1], 4)]
shots = json.load(open(shots_path)) if os.path.exists(shots_path) else []
tour = [{'name': re.sub(r'^\d+[_ -]*', '', s['name']).replace('_', ' ').replace('-', ' ').capitalize()[:60], 'position': up(s['position']), 'target': up(s['target']), 'fov': max(20, min(100, s['fov']))} for s in shots[:12]]
lo, hi = meta['bounds']['min'], meta['bounds']['max']
inside = lambda v, i: max(lo[i] + 0.4, min(hi[i] - 0.4, v))
# the studio centres a loaded model in x / z and stands it on its lowest point: put it back where it was
place = lambda b: [round((b['min'][0] + b['max'][0]) / 2, 4), b['min'][1], round((b['min'][2] + b['max'][2]) / 2, 4)]
def model(eid, name, file, bounds, **more):
    return {'id': eid, 'name': name, 'parent': None, 'template': False, 'visible': True, 'castShadow': False, 'receiveShadow': False,
            'tags': ['scenery', 'aha3d'], 'behaviors': [], 'state': {},
            'shape': {'kind': 'model', 'url': f'./templates/models/{slug}/{file}'},
            'transform': {'position': place(bounds), 'rotation': [0, 0, 0], 'scale': [1, 1, 1]}, **more}
entities = {'room': model('room', title, 'room.glb', meta['bounds'], physics={'body': 'static', 'collider': 'trimesh'})}
if 'outside' in meta:
    entities['outside'] = model('outside', 'Outdoor view', 'outside.glb', meta['outside'])
    entities['outside']['tags'] += ['nocollide', 'backdrop']
entities['room']['tags'].append('interior')  # the walk page and the tour stay inside
world = {
    'id': 'world', 'name': title, 'description': desc, 'version': 1, 'seed': 1,
    'entities': entities,
    'environment': {
        'ambientIntensity': 0, 'sunIntensity': 0, 'bloom': 0.25, 'exposure': 1, 'fog': None, 'ground': None,
        'gravity': [0, -9.81, 0], 'weather': 'clear', 'sky': 'day', **({'timeOfDay': float(hour)} if hour else {}), 'lightBake': {'quality': 'off'},
        # The textures carry the Cycles lighting: 'anime' is the renderer's baked-colour path (linear tone curve, neutral
        # grade, no auto exposure, no screen-space shading); the compositing extras are turned down to a trace.
        'look': {'style': 'anime', 'vignette': 0.1, 'satsuei': {'diffusion': 0.12, 'godRays': 0, 'flare': 0, 'dust': 0, 'grain': 0.06, 'chroma': 0}},
    },
    'player': {'mode': 'firstPerson', 'spawn': [inside(cam['position'][0], 0), 0.05, inside(cam['position'][2], 2)],
               'yaw': cam['yaw'], 'moveSpeed': 2.4, 'jumpSpeed': 4},
    'opening': {'position': cam['position'], 'target': cam['target'], 'fov': max(20, min(100, cam['fov']))},
    **({'views': tour} if tour else {}),
    'startMode': 'walkthrough', 'profile': 'walkthrough',
    'meshes': {}, 'generators': {}, 'scripts': {}, 'rules': [], 'hud': [], 'state': {}, 'tests': [],
}
json.dump({'format': 'aether-world', 'version': 1, 'world': world}, open(f'{pub}/worlds/{slug}.json', 'w'), indent=1)

def put(path, marker, line):
    s = open(path).read()
    if f"'{slug}'" in s: return
    i = s.index(marker)
    open(path, 'w').write(s[:i] + line + s[i:])

q = lambda v: v.replace('\\', '\\\\').replace("'", "\\'")
put(f'{repo}/apps/studio/src/showcase/manifest.ts', '  // --- Photoreal rooms from a prompt',
    f"  {{ slug: '{slug}', title: '{q(title)}', kind: 'architecture', curation: 'featured', origin: 'room', description: '{q(desc)}', prompt: '{q(prompt)}' }},\n")
s = open(f'{repo}/apps/studio/src/showcase/publish.ts').read()
m = '  // Photoreal rooms (scripts/blender/aha3d/publish_room.sh)\n'
if f"'{slug}'" not in s:
    open(f'{repo}/apps/studio/src/showcase/publish.ts', 'w').write(s.replace(m, m + f"  '{slug}': WALK,\n"))
print(slug)
EOF

[ -n "${NO_PUSH:-}" ] && exit 0  # dry run: files written, nothing committed
cd "$repo"
git add "apps/studio/public/templates/models/$slug" "apps/studio/public/templates/worlds/$slug.json" \
  "apps/studio/public/templates/$slug.webp" "apps/studio/public/templates/$slug@2x.webp" \
  apps/studio/src/showcase/manifest.ts apps/studio/src/showcase/publish.ts
git commit -q -m "feat(rooms): add $title, a photoreal room built in Blender by AHA-3D"
git pull -q --rebase origin main
git push -q origin HEAD:main
git log -1 --format='%h %s'
