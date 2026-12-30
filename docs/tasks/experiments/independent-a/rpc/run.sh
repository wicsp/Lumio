#!/bin/bash
set -euo pipefail
umask 077
lumio=$(cd "${1:?supply path to Lumio root}" && pwd)
cd "$(dirname "$0")"
test "$(bun --version)" = 1.4.4
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cp lab.ts orca.sha256 "$scratch"
mkdir -p "$scratch/fixtures" "$scratch/state"
cp fixtures/peer.py "$scratch/fixtures/"
for file in rpc.ts process-scope.ts isolation.ts; do
  cp "$lumio/apps/runtime/src/native/$file" "$scratch/"
done
ref=8f436573163765ba71687359a1c8d9bcdd8f01b7
while read -r digest path; do
  mkdir -p "$scratch/$(dirname "$path")"
  if [ -f "$path" ]; then cp "$path" "$scratch/$path"
  else curl -fsS "https://raw.githubusercontent.com/stablyai/orca/$ref/${path#vendor/}" -o "$scratch/$path"
  fi
done < orca.sha256
cp candidate.patch "$scratch"
cd "$scratch"
echo '5584538da54567b6cec33d52f71c7a91bbfa1490d3d542a5bc4011f47d757945  rpc.ts' | shasum -a 256 -c - >&2
cp rpc.ts candidate.ts
patch -s candidate.ts <candidate.patch
shasum -a 256 -c orca.sha256 >&2
env -i HOME="$scratch/state" TMPDIR="$scratch/state" CODEX_HOME="$scratch/state" PATH="$PATH" LANG=en_US.UTF-8 bun lab.ts
