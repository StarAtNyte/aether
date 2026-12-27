#!/usr/bin/env bash
# One photoreal room from a text prompt, built in Blender by AHA-3D.
#
#   scripts/aha3d/room.sh <room-id> "<room description>"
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
  [ -s "$run/geometry/geometry_result.json" ] || grep -q '"review_complete": true' "$run/geometry/geometry_partial.json" 2>/dev/null
}
if ! geometry_done; then
  log "geometry (Codex, effort $EFFORT, coverage $COVERAGE)"
  ( cd "$AHA3D_ROOT" && "$AHA3D" run --config "runs/$id/run.json" --stage geometry ) > "$run/geometry.log" 2>&1
fi

# 5. appearance (Codex exec in its workspace-write sandbox: needs unprivileged user namespaces)
scene=$("$PY" -c "import json,sys;print(json.load(open(sys.argv[1]))['scene'])" "$run/appearance/materials_result.json" 2>/dev/null || true)
if [ -z "$scene" ] || [ ! -s "$scene" ]; then
  while [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" != 0 ]; do
    log "waiting: run 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0' so the appearance sandbox can start"
    sleep 120
  done
  [ -d "$run/appearance" ] && mv "$run/appearance" "$run/.appearance_$(date +%s)"
  log "appearance (Codex, effort $EFFORT)"
  ( cd "$AHA3D_ROOT" && "$AHA3D" run --config "runs/$id/run.json" --stage appearance ) > "$run/appearance.log" 2>&1
  scene=$("$PY" -c "import json,sys;print(json.load(open(sys.argv[1]))['scene'])" "$run/appearance/materials_result.json")
fi

# 6. Cycles bake (GPU, shared lock) and tessellation
if [ ! -s "$out/scene_final.glb" ]; then
  log "baking lighting in Cycles"
  cp "$scene" "$out/source.blend"
  flock "$GPU_LOCK" "$BLENDER" -b "$out/source.blend" --python "$here/bake_glb.py" -- "$out/scene_final.glb" \
    "${BAKE_DENSITY:-300}" "${BAKE_SAMPLES:-512}" "${BAKE_BATCH:-200}" > "$out/bake.log" 2>&1
fi
if [ ! -s "$out/room.glb" ]; then
  log "tessellating"
  "$BLENDER" -b --python "$here/tessellate_glb.py" -- "$out/scene_final.glb" "$out/room.glb" 0.6 > "$out/tess.log" 2>&1
fi

# 7. into the studio, commit, push
log "publishing"
bash "$here/publish_room.sh" "$id" "$out/room.glb" "$photo" "$run/prompt.txt"
log "done"
