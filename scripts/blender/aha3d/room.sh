#!/usr/bin/env bash
# One photoreal room from a text prompt or a picture, built in Blender by Claude Code and published to the studio.
#
#   scripts/blender/aha3d/room.sh <room-id> "<room description>"
#   ROOM_PHOTO=picture.jpg scripts/blender/aha3d/room.sh <room-id> ["<room description>"]     from your own picture
#   scripts/blender/aha3d/room.sh --refine <room-id> ["<what should be better>"]     more rounds on a finished room
#   scripts/blender/aha3d/room.sh --check     what is missing on this computer, if anything
#
# Steps: photo (Codex's image tool, or your own picture, ROOM_PHOTO) ->
# camera and 3D points (AHA-3D's Pi3X prep) -> author.sh: Claude builds the scene and refines it object by object until a
# separate reviewer passes it -> Cycles bake of all light into per-object textures -> light GLB -> review_bake.sh: the
# baked room is reviewed and repaired as well -> publish_room.sh
# (adds the room to the studio, commits, pushes; Vercel deploys. NO_PUSH=1 only writes the files).
#
# Needs a local AHA-3D install (AHA3D_ROOT) with a working configs/runtime.local.json, Blender 5.2 (BLENDER), a signed-in
# `claude`, an NVIDIA GPU, and `codex` only when it must make the photo. Model and rounds: see author.sh.
# Resumable: each finished step leaves its output and is skipped on a re-run.
set -euo pipefail
if [ "$1" = --refine ]; then export ROOM_REFINE=1 ROOM_WISH="${3:-}"; set -- "${2:?room id}"; fi
id="$1"; desc="${2:-}"
. "$(cd "$(dirname "$0")" && pwd)/settings.sh"
GPU_LOCK="${AHA3D_GPU_LOCK:-/tmp/aha3d-gpu.lock}"
if [ "$id" = --check ]; then
  missing=()
  [ -s "$AHA3D_ROOT/configs/runtime.local.json" ] || missing+=("AHA-3D (AHA3D_ROOT)")
  [ -x "$BLENDER" ] || missing+=("Blender 5.2 (BLENDER)")
  [ -x "$AHA3D" ] && [ -x "$PY" ] || missing+=("the AHA-3D Python environment (AHA3D, AHA3D_PYTHON)")
  command -v claude > /dev/null || missing+=("Claude Code")
  command -v nvidia-smi > /dev/null || missing+=("an NVIDIA GPU")
  [ ${#missing[@]} -eq 0 ] && exit 0
  (IFS=';'; echo "${missing[*]}"); exit 3
fi
export PYTHONNOUSERSITE=1 PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True

data="$AHA3D_ROOT/data/rooms"; run="$AHA3D_ROOT/runs/$id"; out="$run/web"
if [ -n "${ROOM_REFINE:-}" ]; then  # the finished bake stays; a refinement that was interrupted goes on
  [ -s "$run/finish/authored.blend" ] || { echo "no finished scene in $run/finish" >&2; exit 2; }
  k=1; while [ -e "$run/web_refined$k/.done" ]; do k=$((k + 1)); done; out="$run/web_refined$k"
fi
mkdir -p "$data" "$run" "$out"
log() { printf '[%s %s] %s\n' "$(date +%H:%M:%S)" "$id" "$*"; }
gpu_free() { nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits | head -1; }
trap 'log "FAILED at line $LINENO (see the logs in $run)"' ERR

# 1. photo
photo="$data/$id.png"
if [ ! -s "$photo" ] && [ -n "${ROOM_PHOTO:-}" ]; then
  "$PY" -c "import sys; from PIL import Image, ImageOps; im = ImageOps.exif_transpose(Image.open(sys.argv[1])).convert('RGB'); im.thumbnail((1536, 1536)); im.save(sys.argv[2])" "$ROOM_PHOTO" "$photo"
fi
if [ ! -s "$photo" ]; then
  [ -n "$desc" ] || { echo "no photo and no description for $id" >&2; exit 2; }
  log "generating the photo"
  bash "$here/gen_image.sh" "$desc" "$photo"
fi
[ -s "$run/prompt.txt" ] && [ -z "$desc" ] || printf '%s\n' "${desc:-the room in the picture}" > "$run/prompt.txt"

# 2. Pi3X prep (GPU, shared lock)
if [ ! -s "$data/$id/pi3x/cameras.json" ]; then
  log "prep (Pi3X)"
  while [ "$(gpu_free)" -lt 8000 ]; do log "waiting: Pi3X needs 8000 MB of free GPU memory"; sleep 60; done
  rm -rf "$data/$id/pi3x"; mkdir -p "$data/$id"
  ( cd "$AHA3D_ROOT" && flock "$GPU_LOCK" "$AHA3D" prep --image "$photo" --out "$data/$id/pi3x" --runtime configs/runtime.local.json )
fi

# 3. the scene: built, reviewed close up and refined by Claude Code. A room already in the studio is not refined again.
scene="$run/finish/authored.blend"
if [ ! -s "$out/room.glb" ]; then
  log "building and refining the scene (${ROOM_MODEL:-opus}, effort ${ROOM_EFFORT:-high})"
  bash "$here/author.sh" "$run" "$photo" "$data/$id/pi3x" > "$run/author.log" 2>&1
  log "$(tail -n 1 "$run/author.log")"
fi

# 4. the light, by day and by night, baked into the room's textures
if [ ! -s "$out/room.glb" ]; then
  log "baking the light"
  bash "$here/bake_room.sh" "$scene" "$out"
fi
if [ ! -e "$out/.reviewed" ]; then
  log "reviewing the baked room"
  bash "$here/review_bake.sh" "$run" "$photo" "$out" > "$run/review_bake.log" 2>&1
  log "$(tail -n 1 "$run/review_bake.log")"
  touch "$out/.reviewed"
fi

# 5. into the studio, commit, push
log "publishing"
bash "$here/publish_room.sh" "$id" "$out/room.glb" "$photo" "$run/prompt.txt"
touch "$out/.done"
log "done"
