#!/usr/bin/env bash
# One photoreal room from a text prompt, built in Blender by AHA-3D.
#
#   scripts/blender/aha3d/room.sh <room-id> "<room description>"
#
# Steps: Codex image tool -> photo; AHA-3D prep (Pi3X) -> geometry + appearance in Blender (Codex,
# high effort) -> Cycles bake of the full lighting into per-object textures -> tessellated GLB ->
# scripts/aha3d/publish_room.sh (adds the room to the studio, commits, pushes; Vercel deploys).
#
# Needs a local AHA-3D install (AHA3D_ROOT, default ~/Projects/Nitiz/aha-3d) with a working
# configs/runtime.local.json, Blender 5.2 (BLENDER), a signed-in `codex`, an NVIDIA GPU.
# Resumable: each finished step leaves its output and is skipped on a re-run.
set -euo pipefail
id="$1"; desc="${2:-}"
here="$(cd "$(dirname "$0")" && pwd)"
AHA3D_ROOT="${AHA3D_ROOT:-$HOME/Projects/Nitiz/aha-3d}"
BLENDER="${BLENDER:-$HOME/opt/blender-5.2.5-linux-x64/blender}"
AHA3D="${AHA3D:-$HOME/ssd/conda/envs/aha3d/bin/aha3d}"
PY="${AHA3D_PYTHON:-$HOME/ssd/conda/envs/aha3d/bin/python}"
GPU_LOCK="${AHA3D_GPU_LOCK:-/tmp/aha3d-gpu.lock}"
EFFORT="${AHA3D_EFFORT:-high}"
COVERAGE="${AHA3D_COVERAGE:-all}"
export PYTHONNOUSERSITE=1 PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True

data="$AHA3D_ROOT/data/rooms"; run="$AHA3D_ROOT/runs/$id"; out="$run/web"
mkdir -p "$data" "$run" "$out"
log() { printf '[%s %s] %s\n' "$(date +%H:%M:%S)" "$id" "$*"; }
gpu_free() { nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits | head -1; }
trap 'log "FAILED at line $LINENO (see the logs in $run)"' ERR
# one AHA-3D stage; when Codex reports its usage limit, wait and try again
stage() {
  until ( cd "$AHA3D_ROOT" && "$AHA3D" run --config "runs/$id/run.json" --stage "$1" ) > "$run/$1.log" 2>&1; do
    grep -rqsE "usage limit|usageLimit" "$run/$1.log" "$run/$1" --include='*.jsonl' --include='*.log' || { log "$1 failed"; return 1; }
    log "Codex usage limit reached during $1; trying again in 30 minutes"
    sleep 1800
    [ "$1" = appearance ] && mv "$run/appearance" "$run/.appearance_$(date +%s)"
  done
}

# 1. photo
photo="$data/$id.png"
if [ ! -s "$photo" ]; then
  [ -n "$desc" ] || { echo "no photo and no description for $id" >&2; exit 2; }
  log "generating the photo"
  bash "$here/gen_image.sh" "$desc" "$photo"
fi
[ -n "$desc" ] && printf '%s\n' "$desc" > "$run/prompt.txt"

# 2. Pi3X prep (GPU, shared lock)
if [ ! -s "$data/$id/pi3x/cameras.json" ]; then
  log "prep (Pi3X)"
  while [ "$(gpu_free)" -lt 8000 ]; do log "waiting: Pi3X needs 8000 MB of free GPU memory"; sleep 60; done
  rm -rf "$data/$id/pi3x"; mkdir -p "$data/$id"
  ( cd "$AHA3D_ROOT" && flock "$GPU_LOCK" "$AHA3D" prep --image "$photo" --out "$data/$id/pi3x" --runtime configs/runtime.local.json )
fi

# 3. run.json from the GPT-Astra 6.3 preset
if [ ! -s "$run/run.json" ]; then
  "$PY" - "$AHA3D_ROOT" "$id" "$EFFORT" "$COVERAGE" <<'EOF'
import json, sys
root, rid, effort, coverage = sys.argv[1:]
c = json.load(open(f'{root}/configs/run.gpt-6.3-astra.example.json'))
p = f'data/rooms/{rid}/pi3x'
c['name'] = rid; c['out'] = f'runs/{rid}'
c['input'].update(cameras=f'{p}/cameras.json', pi3x=p, reference=f'{p}/reference_samples.npz')
g = c['geometry']; g['object_coverage'] = coverage; g['coverage_mode'] = 'agent'
for k in ('reasoning_effort',): g[k] = effort; g['shell_stage'][k] = effort; c['appearance'][k] = effort
json.dump(c, open(f'{root}/runs/{rid}/run.json', 'w'), indent=2)
EOF
fi

# 4. geometry (Codex app-server, no sandbox needed)
geometry_done() {
  [ -s "$run/finish/authored.blend" ] || [ -s "$run/geometry/geometry_result.json" ] || grep -q '"review_complete": true' "$run/geometry/geometry_partial.json" 2>/dev/null
}
if ! geometry_done; then
  log "geometry (Codex, effort $EFFORT, coverage $COVERAGE)"
  stage geometry
fi

# 5. appearance (Codex exec in its workspace-write sandbox: needs unprivileged user namespaces)
scene=$("$PY" -c "import json,sys;print(json.load(open(sys.argv[1]))['scene'])" "$run/appearance/materials_result.json" 2>/dev/null || true)
[ -s "$run/finish/authored.blend" ] && scene="$run/finish/authored.blend"  # a scene authored outside AHA-3D (runs/<id>/finish)
if [ -z "$scene" ] || [ ! -s "$scene" ]; then
  while [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" != 0 ]; do
    log "waiting: run 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0' so the appearance sandbox can start"
    sleep 120
  done
  [ -d "$run/appearance" ] && mv "$run/appearance" "$run/.appearance_$(date +%s)"
  log "appearance (Codex, effort $EFFORT)"
  stage appearance
  scene=$("$PY" -c "import json,sys;print(json.load(open(sys.argv[1]))['scene'])" "$run/appearance/materials_result.json")
fi

# 6. Cycles bake and tessellation. A bake is mostly per-object setup on one CPU thread and holds ~2 GB of GPU memory, so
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

# 7. into the studio, commit, push
log "publishing"
bash "$here/publish_room.sh" "$id" "$out/room.glb" "$photo" "$run/prompt.txt"
log "done"
