#!/usr/bin/env bash
# Bake a finished Blender scene into the room the studio shows: OUT_DIR/room.glb, outside.glb and room.json.
#
#   scripts/blender/aha3d/bake_room.sh SCENE.blend OUT_DIR [ENTITIES.json]     day and night
#   NIGHT_OF=OLD_DIR scripts/blender/aha3d/bake_room.sh OUT_DIR                only the night of an earlier bake again
#
#   BAKE_ONLY=REGEX scripts/blender/aha3d/bake_room.sh SCENE.blend OUT_DIR [ENTITIES.json]     some objects again, after repairs
#
# ENTITIES.json names objects that stay separate in the world (tessellate_glb.py). NIGHT_OF keeps the day of OLD_DIR and is
# for a fault that shows only at night. A bake is mostly per-object setup on one CPU thread, so it is cut into BAKE_PARTS
# parts, baked by as many Blender processes at once as the free GPU memory, RAM and BAKE_JOBS allow. Every
# BAKE_BATCH objects the textures are saved in OUT_DIR/unfinished: run the same command again after a failure and it goes on
# from there. One bake runs at a time.
# BAKE_DENSITY (texels per metre, 400), BAKE_SAMPLES (400), BAKE_BATCH (objects per call, 40), BAKE_PARTS (4), BAKE_JOBS (at most, 6).
# BAKE_BACKDROP: width of the picture of the World behind the windows (4096; 8192 where trees fill them).
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/settings.sh"
if [ -n "${NIGHT_OF:-}" ]; then out="$1"; scene="$NIGHT_OF/source.blend"; entities=; name=night; export BAKE_NIGHT_ONLY=1
else scene="$1"; out="$2"; entities="${3:-}"; name=part; fi
source=source.blend
if [ -n "${BAKE_ONLY:-}" ]; then  # in tessellate_glb.py an object of a later part replaces the earlier one
  k=1; while [ -s "$out/part_fix$k.glb" ]; do k=$((k + 1)); done
  name="part_fix$k"; source="fix$k.blend"; BAKE_PARTS=1; rm -rf "$out/unfinished"
fi
mkdir -p "$out"; log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
gpu_free() { nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits | head -1; }

exec 8>"${AHA3D_GPU_LOCK:-/tmp/aha3d-gpu.lock}.bake"; flock 8  # one room's bake at a time, using the whole GPU
while gpu=$(gpu_free); [ "$gpu" -lt 3000 ]; do log "waiting: the bake needs 3000 MB of free GPU memory ($gpu MB free)"; sleep 60; done
ram=$(awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo)
n=$(( (gpu - 500) / 2500 )); m=$(( (ram - 4000) / 10000 ))  # a quarter of a large room grows to about 10 GB of RAM
[ "$m" -lt "$n" ] && n=$m; [ "$n" -gt "${BAKE_JOBS:-6}" ] && n=${BAKE_JOBS:-6}; [ "$n" -lt 1 ] && n=1
parts=${BAKE_PARTS:-4}
log "baking $scene in $parts parts, $n at a time"
[ -n "${BAKE_ONLY:-}" ] && cp "$scene" "$out/$source"
[ -n "${BAKE_ONLY:-}" ] || cmp -s "$scene" "$out/source.blend" || { rm -rf "$out"/part_*.glb "$out"/night_*.glb "$out/unfinished"; cp "$scene" "$out/source.blend"; }  # another scene: start again
bake_part() {
  local file="$out/${name}_$1.glb"
  [ -s "$file" ] && return
  mkdir -p "$out/unfinished"
  BAKE_DEVICE=GPU BAKE_SHARD=$1/$parts nice -n 5 "$BLENDER" -b -t 12 "$out/$source" --python-exit-code 1 --python "$here/bake_glb.py" -- \
    "$out/unfinished/${name}_$1.glb" "${BAKE_DENSITY:-400}" "${BAKE_SAMPLES:-400}" "${BAKE_BATCH:-40}" > "$out/bake_$1.log" 2>&1 || true
  [ -s "$out/unfinished/${name}_$1.glb" ] && mv "$out/unfinished/${name}_$1.glb" "$file" || true
}
for ((i = 0; i < parts; i++)); do
  while [ "$(jobs -rp | wc -l)" -ge "$n" ]; do wait -n || true; done
  bake_part "$i" &
done
wait
for ((i = 0; i < parts; i++)); do
  [ -s "$out/${name}_$i.glb" ] || { log "part $i failed, see $out/bake_$i.log; run the same command again, after running out of memory with BAKE_JOBS=1"; exit 1; }
done
rm -rf "$out/unfinished"
flock -u 8
[ -n "${BAKE_ONLY:-}" ] && mv "$out/${name}_0.glb" "$out/$name.glb"
if [ -n "${NIGHT_OF:-}" ]; then
  for old in "$NIGHT_OF"/part_*.glb; do "$PY" "$here/merge_night.py" "$old" "$out/$(basename "$old")" "$out"/night_*.glb; done
  rm "$out"/night_*.glb
fi
log "splitting long edges and separating the outdoor view"
"$BLENDER" -b --python-exit-code 1 --python "$here/tessellate_glb.py" -- "$out/part_*.glb" "$out/room.glb" 0.6 ${entities:+"$entities"} > "$out/tess.log" 2>&1
log "done: $out/room.glb"
