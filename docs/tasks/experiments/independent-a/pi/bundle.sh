#!/bin/bash
set -euo pipefail
root=${1:?absolute Lumio path}
cd "$(dirname "$0")"
test "$(bun --version)" = 1.4.4
bun install --frozen-lockfile --ignore-scripts
for m in assistant-model assistant-web-search; do
  bun build "$root/apps/hub/src/$m.ts" --target=bun --outfile="$m.mjs"
done
bun build "$root/packages/assistant/test/memory-store.ts" --target=bun --outfile=memory.mjs
bun build "$root/packages/assistant/src/index.ts" --target=bun --outfile=service.mjs
bun probe.mjs
bun faults.mjs
echo 'console.log("empty")' >empty.mjs
for kind in probe empty; do
  bun build --compile "$kind.mjs" --outfile="mac-$kind"
  bun build --compile --target=bun-linux-x64-baseline "$kind.mjs" --outfile="linux-$kind"
done
bun build --compile --target=bun-linux-x64-baseline experiment.mjs --outfile=linux-live
python3 bench.py mac - "$(command -v bun)"
