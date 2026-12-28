# Where this computer keeps Blender and AHA-3D. Sourced by the other scripts; not run on its own.
# Set BLENDER, AHA3D_ROOT, AHA3D and AHA3D_PYTHON in the environment or in local.env next to this file (git-ignored, see
# local.env.example). Without either: `blender` and `aha3d` from the PATH, and an aha-3d checkout beside this repository.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$here/local.env" ] && . "$here/local.env"
BLENDER="${BLENDER:-$(command -v blender || true)}"
AHA3D_ROOT="${AHA3D_ROOT:-$(cd "$here/../../../.." && pwd)/aha-3d}"
AHA3D="${AHA3D:-$(command -v aha3d || true)}"
PY="${AHA3D_PYTHON:-$(dirname "${AHA3D:-/usr/bin/x}")/python}"
[ -x "$PY" ] || PY="$(command -v python3 || true)"
