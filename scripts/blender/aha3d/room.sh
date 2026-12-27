#!/usr/bin/env bash
# One photoreal room from a text prompt or a picture, built in Blender by Claude Code and published to the studio.
#
#   scripts/blender/aha3d/room.sh <room-id> "<room description>"
#   ROOM_PHOTO=picture.jpg scripts/blender/aha3d/room.sh <room-id> ["<room description>"]     from your own picture
#   scripts/blender/aha3d/room.sh --check     what is missing on this computer, if anything
#
# Steps: photo (Codex's image tool, or your own picture, ROOM_PHOTO) ->
# camera and 3D points (AHA-3D's Pi3X prep) -> author.sh: Claude builds the scene and refines it object by object until a
# separate reviewer passes it -> Cycles bake of all light into per-object textures -> light GLB -> publish_room.sh
# (adds the room to the studio, commits, pushes; Vercel deploys. NO_PUSH=1 only writes the files).
#
# Needs a local AHA-3D install (AHA3D_ROOT) with a working configs/runtime.local.json, Blender 5.2 (BLENDER), a signed-in
# `claude`, an NVIDIA GPU, and `codex` only when it must make the photo. Model and rounds: see author.sh.
# Resumable: each finished step leaves its output and is skipped on a re-run.
set -euo pipefail
id="$1"; desc="${2:-}"
here="$(cd "$(dirname "$0")" && pwd)"
AHA3D_ROOT="${AHA3D_ROOT:-$HOME/Projects/Nitiz/aha-3d}"
BLENDER="${BLENDER:-$HOME/opt/blender-5.2.5-linux-x64/blender}"
AHA3D="${AHA3D:-$HOME/ssd/conda/envs/aha3d/bin/aha3d}"
PY="${AHA3D_PYTHON:-$HOME/ssd/conda/envs/aha3d/bin/python}"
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

# 4. Cycles bake and tessellation. A bake is mostly per-object setup on one CPU thread and holds ~2 GB of GPU memory, so
#    it runs as several Blender processes, as many as the free GPU memory, RAM and BAKE_JOBS allow.
if [ ! -s "$out/room.glb" ]; then
  exec 8>"$GPU_LOCK.bake"; flock 8  # one room's bake at a time, using the whole GPU
  while gpu=$(gpu_free); [ "$gpu" -lt 3000 ]; do
    log "waiting: the bake needs 3000 MB of free GPU memory ($gpu MB free)"; sleep 60
  done
  ram=$(awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo)
  n=$(( (gpu - 500) / 2500 )); m=$(( (ram - 4000) / 6000 )); [ "$m" -lt "$n" ] && n=$m
  [ "$n" -gt "${BAKE_JOBS:-6}" ] && n=${BAKE_JOBS:-6}; [ "$n" -lt 1 ] && n=1
  g=$n; [ "$n" -lt 3 ] && n=$((n + 1))  # little GPU memory free: one more process on the CPU
  log "baking lighting in Cycles ($g GPU and $((n - g)) CPU processes)"
  cp "$scene" "$out/source.blend"; rm -f "$out"/part_*.glb
  pids=()
  for ((i = 0; i < n; i++)); do
    [ "$i" -lt "$g" ] && dev=GPU || dev=CPU
    BAKE_DEVICE=$dev BAKE_SHARD=$i/$n CUDA_VISIBLE_DEVICES=$([ $dev = GPU ] && echo 0) nice -n 5 "$BLENDER" -b -t 24 "$out/source.blend" --python-exit-code 1 --python "$here/bake_glb.py" -- "$out/part_$i.glb" \
      "${BAKE_DENSITY:-600}" "${BAKE_SAMPLES:-256}" "${BAKE_BATCH:-200}" > "$out/bake_$i.log" 2>&1 &
    pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p"; done
  for ((i = 0; i < n; i++)); do [ -s "$out/part_$i.glb" ]; done
  if grep -liE "out of (GPU )?memory" "$out"/bake_*.log; then log "the bake ran out of GPU memory; run room.sh again"; false; fi
  flock -u 8
  log "tessellating"
  "$BLENDER" -b --python-exit-code 1 --python "$here/tessellate_glb.py" -- "$out/part_*.glb" "$out/room.glb" 0.6 > "$out/tess.log" 2>&1
fi

# 5. into the studio, commit, push
log "publishing"
bash "$here/publish_room.sh" "$id" "$out/room.glb" "$photo" "$run/prompt.txt"
log "done"
