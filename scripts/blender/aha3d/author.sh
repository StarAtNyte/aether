#!/usr/bin/env bash
# Build and refine one room's Blender scene with Claude Code, until a separate reviewer passes every object.
#
#   scripts/blender/aha3d/author.sh <run-dir> <photo.png> <pi3x-dir>
#
# Round 1 builds the scene from the photo (MODELLING.md). Each later round starts with a fresh reviewer, who sees only the
# scene, the photo and the rubric, renders every object close up (closeups.py) and writes review_<n>.json; the builder then
# fixes what it lists. Stops when the reviewer passes the room, or after ROOM_ROUNDS reviews.
#
# ROOM_ROUNDS  most review rounds (default 5); ROOM_MODEL, ROOM_EFFORT and ROOM_WISH: see ask.sh
# ROOM_REFINE=1  the scene is finished already: go on with new reviews after its last one
#
# Claude runs unattended with its file and shell tools allowed: run it on a machine where that is acceptable.
# Resumable: a finished round is not repeated.
set -euo pipefail
run="$(cd "$1" && pwd)"; photo="$(realpath "$2")"; pi3x="$(realpath "$3")"
. "$(cd "$(dirname "$0")" && pwd)/settings.sh"
rounds="${ROOM_ROUNDS:-5}"
fin="$run/finish"; mkdir -p "$fin/closeups"
. "$here/ask.sh"

context="Guide (read it first, it is binding): $here/MODELLING.md
Photo to match: $photo
Prompt the photo came from: $run/prompt.txt
Camera and coloured 3D points recovered from the photo: $pi3x (cameras.json is OpenCV camera-to-world, world Z up, scale uncalibrated; reference_samples.npz has vertices, colors, pixel_yx)
$rules"

if [ ! -s "$fin/authored.blend" ]; then
  ask build '' "Build this room as a photoreal Blender scene.
$context
Deliver authored.blend (images packed), review.png (the photo's camera, 1536 px wide), walk1.png, walk2.png, night.png, your build scripts, shots.json (the twelve views of the guide), and meta.json: {\"title\": two or three words, \"description\": one sentence naming what is in the room}. Refine it yourself object by object with closeups.py before you finish."
fi

first=1
if [ -n "${ROOM_REFINE:-}" ]; then  # an unrepaired review is finished first
  while [ -s "$fin/review_$first.json" ] && { [ -e "$fin/.fixed_$first" ] || passed "$fin/review_$first.json"; }; do first=$((first + 1)); done
fi
last=$((first + rounds - 1))
for ((n = first; n <= last; n++)); do
  if [ ! -s "$fin/review_$n.json" ]; then
    ask "review_$n" '' "You are the reviewer of a Blender room someone else built. Be exacting: the bar is that no object looks computer-made or cartoonish, seen alone from close by.
$context
Do not change the scene. Render every object with closeups.py from $fin/authored.blend into $fin/closeups/$n (a name pattern at a time) and look at every sheet; look at review.png, walk1.png, walk2.png and night.png beside the photo, whole and in enlarged crops. Judge shape, surface, edges, scale, light, repeats, floating or intersecting parts, small objects as strictly as large ones.
Write $fin/review_$n.json: {\"pass\": true or false, \"objects\": [{\"name\", \"problem\", \"fix\"}], \"room\": [{\"problem\", \"fix\"}]}, worst first. pass is true only when nothing in it would give the room away."
    [ -s "$fin/review_$n.json" ] || { echo "the reviewer wrote no review_$n.json" >&2; exit 1; }
  fi
  if passed "$fin/review_$n.json"; then echo "passed at review $n"; exit 0; fi
  if [ ! -e "$fin/.fixed_$n" ]; then
    cp "$fin/authored.blend" "$fin/authored_r$n.blend"
    builder=$(session_of "$run/build.json")
    ask "fix_$n" "$builder" "A reviewer listed what still looks fake in this room: $fin/review_$n.json.
$context
Fix every entry in authored.blend, worst first. After each fix render the same close-up again and go on until that object looks photographic alone; then render review.png, walk1.png, walk2.png and night.png again."
    touch "$fin/.fixed_$n"
  fi
done
echo "stopped after $rounds reviews; the last open points are in $fin/review_$last.json"
