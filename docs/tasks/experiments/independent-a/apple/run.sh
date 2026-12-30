#!/bin/bash
set -euo pipefail
: "${LUMIO_ROOT:?Set LUMIO_ROOT to absolute path of clean Lumio checkout with bun dependencies}"
cd "$(dirname "$0")"
mkdir -p out
typst compile --root fixtures fixtures/report.typ out/report.pdf
bun baseline.ts | tee out/web.json
bash build.sh
export HOME=$PWD/.home XDG_CACHE_HOME=$PWD/.cache CFFIXED_USER_HOME=$PWD/.home
.build/release/AppleProbe "$@"
if [[ "${1:-}" != "--show" ]]; then
  cmp out/codemirror.md out/roundtrip.md
fi
