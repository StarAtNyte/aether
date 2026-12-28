#!/usr/bin/env bash
# Bake only a scene's risky parts and show them by day and by night, before the full bake that takes hours.
#
#   scripts/blender/aha3d/bake_test.sh SCENE.blend OUT_DIR 'NAME_REGEX' [SHOTS.json]
#
# Take the glass, bulbs, shades, flames, water, plants and hanging cloth: what bakes wrong looks right in a render.
# Writes OUT_DIR/<shot>_day.png and _night.png; the parts float in front of the outdoor view. Compare them with shots.py's
# renders: black, white, speckled or unlit parts are faults. BAKE_DENSITY (400) and BAKE_SAMPLES (64) as in bake_room.sh.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/settings.sh"
scene="$1"; out="$2"; mkdir -p "$out"
BAKE_DEVICE=GPU BAKE_ONLY="$3" "$BLENDER" -b -t 6 "$scene" --python-exit-code 1 --python "$here/bake_glb.py" -- \
  "$out/test.glb" "${BAKE_DENSITY:-400}" "${BAKE_SAMPLES:-64}" 40 > "$out/bake.log" 2>&1
grep -E "BAKE: (projected|wrote|.*black)" "$out/bake.log" || true
"$BLENDER" -b --python-exit-code 1 --python "$here/show_bake.py" -- "$out/test.glb" "${4:-$(dirname "$scene")/shots.json}" "$out" > "$out/show.log" 2>&1
ls "$out"/*.png
