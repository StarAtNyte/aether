#!/usr/bin/env bash
# Look at a baked room as the studio shows it, repair what the bake spoiled, bake only that again, until it passes.
#
#   scripts/blender/aha3d/review_bake.sh <run-dir> <photo.png> <web-dir>
#
# Renders room.glb from the views in finish/shots.json by day and by night (show_bake.py) and the same views of the scene
# (shots.py). A fresh reviewer compares them and names the objects at fault; a builder repairs authored.blend and
# bake_room.sh bakes those objects again. At most BAKE_ROUNDS (2) repairs. Resumable.
set -euo pipefail
run="$(cd "$1" && pwd)"; photo="$(realpath "$2")"; web="$(cd "$3" && pwd)"
. "$(cd "$(dirname "$0")" && pwd)/settings.sh"
fin="$run/finish"; . "$here/ask.sh"
[ -s "$fin/shots.json" ] || { echo "no shots.json: the baked room was not reviewed"; exit 0; }
rounds="${BAKE_ROUNDS:-2}"

for ((n = 1; ; n++)); do
  look="$web/look_$n"; review="$look/review.json"; mkdir -p "$look"
  if [ ! -s "$review" ]; then
    "$BLENDER" -b --python-exit-code 1 --python "$here/show_bake.py" -- "$web/room.glb" "$fin/shots.json" "$look" > "$look/show.log" 2>&1
    ask "look_$n" '' "You are the reviewer of a baked Blender room someone else made. Its light is stored in textures, and baking spoils things that look right in the scene. Be exacting: no object may look computer-made or broken.
Guide: $here/MODELLING.md, and the table of faults in $here/../../../docs/BLENDER_ROOMS.md
$rules
Do not change the scene. The baked room as visitors see it: $look/<view>_day.png and <view>_night.png. Render the same views of the scene $fin/authored.blend with $here/shots.py into $look/scene (a few at a time) and compare each pair, whole and in enlarged crops. Look for dark lines and cracks, black or missing glass and water, specks, blurred patterns, unlit or burnt-out lamps, seams of light, wrong colours, and anything that looks flat or plastic.
Write $review: {\"pass\": true or false, \"objects\": [{\"name\": the exact object name in the scene, \"problem\", \"fix\"}]}, worst first. pass is true only when nothing in it would give the room away."
    [ -s "$review" ] || { echo "the reviewer wrote no $review" >&2; exit 1; }
  fi
  if passed "$review"; then echo "the baked room passed at look $n"; exit 0; fi
  if [ "$n" -gt "$rounds" ]; then echo "stopped after $rounds repairs of the bake; the open points are in $review"; exit 0; fi
  if [ ! -s "$look/again.txt" ]; then
    cp "$fin/authored.blend" "$fin/authored_look$n.blend"
    ask "mend_$n" "$(session_of "$run/build.json")" "A reviewer listed what is wrong with the baked room: $review. The pictures are beside it.
Guide: $here/MODELLING.md, and the table of faults in $here/../../../docs/BLENDER_ROOMS.md
$rules
Repair the causes in $fin/authored.blend, keeping every object's name. Try each repair with $here/bake_test.sh before you finish. Only the objects you name are baked again, so leave the lights and everything else as they are. Then write $look/again.txt: one line, a Python regular expression that matches exactly the names of the objects to bake again."
    [ -s "$look/again.txt" ] || { echo "the builder wrote no $look/again.txt" >&2; exit 1; }
  fi
  if [ ! -e "$look/.baked" ]; then
    BAKE_ONLY="$(head -n 1 "$look/again.txt")" bash "$here/bake_room.sh" "$fin/authored.blend" "$web"
    touch "$look/.baked"
  fi
done
