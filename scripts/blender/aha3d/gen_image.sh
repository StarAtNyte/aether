#!/usr/bin/env bash
# Generate one photoreal room photograph from a text prompt with Codex's built-in image tool.
# usage: gen_image.sh "<room description>" OUT.png
set -euo pipefail
desc="$1"; out="$2"
work=$(mktemp -d)
prompt="Use the built-in image generation tool exactly once to create ONE image. Do not run commands, write files or browse. When the image exists, reply with the single word: done.

Image to create (landscape, 1536 x 1024 px if the tool lets you choose):
A real interior photograph, not a render or illustration: ${desc}
Shot on a full-frame camera with a 24 mm lens at eye height (about 1.5 m), level, from one corner so that the floor, at least two walls, part of the ceiling and the whole furniture group are in frame. Natural light, realistic exposure, sharp focus everywhere, no people, no text, no watermark, no fisheye distortion, straight vertical lines."
log="$work/events.jsonl"
printf '%s' "$prompt" | codex exec --json --skip-git-repo-check --ignore-user-config --ignore-rules -s read-only -C "$work" \
  --enable image_generation -c 'web_search="disabled"' -c 'approval_policy="never"' - > "$log" 2>"$work/stderr.txt" || true
thread=$(grep -o '"thread_id":"[^"]*"' "$log" | head -1 | cut -d'"' -f4)
img=$(ls -t "${CODEX_HOME:-$HOME/.codex}/generated_images/$thread"/*.png 2>/dev/null | head -1 || true)
[ -z "$img" ] && img=$(grep -o 'generated_images/[^"]*\.\(png\|jpg\|webp\)' "$log" | head -1 | sed "s#^#${CODEX_HOME:-$HOME/.codex}/#")
if [ -z "${img:-}" ] || [ ! -f "$img" ]; then echo "no image (thread $thread); see $work" >&2; exit 1; fi
cp "$img" "$out"; echo "$out <- $img"
