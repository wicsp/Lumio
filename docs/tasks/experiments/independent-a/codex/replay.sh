#!/bin/bash
# macOS only. This opt-in experiment uses real ChatGPT quota.
set -euo pipefail
umask 077
if [ "${1:-}" != "--real-codex" ]; then
    echo 'To spend real Codex quota run bash replay.sh --real-codex' >&2
    exit 2
fi
root="$(cd "$(dirname "$0")" && pwd -P)"
cli="$(command -v codex)"
auth="${CODEX_HOME:-$HOME/.codex}/auth.json"
test -f "$auth" && test ! -L "$auth" || exit 1
private="$(cd "$(dirname "$auth")" && pwd -P)"
lab="$(mktemp -d /private/tmp/lumio-a4.XXXXXXXX)"
trap 'if [[ "$lab" == /private/tmp/lumio-a4.???????? ]]; then /bin/rm -rf -- "$lab"; fi' EXIT
cd "$lab"
cp "$root/run.mjs" .
printf '{"private":true,"type":"module"}\n' >package.json
npm install --no-audit --no-fund --ignore-scripts --omit=optional --save-exact --cache "$lab/npmcache" @openai/codex-sdk@0.177.1 >&2
rev=cfbdbdcc4a6308425c91e70d30fca332f1bdd530
curl -fsSL --max-time 120 "https://codeload.github.com/openai/codex/tar.gz/$rev" |
    tar -xz "codex-$rev/sdk/typescript" "codex-$rev/LICENSE"
bun build --target=node --format=esm "codex-$rev/sdk/typescript/src/index.ts" --outfile upstream.mjs >&2

run_isolated() (
    state="$(mktemp -d "$lab/state.XXXXXXXX")"
    trap 'if [ -L "$state/auth.json" ]; then unlink "$state/auth.json"; fi' EXIT
    mkdir "$state/fixtures"
    ln -s "$private/auth.json" "$state/auth.json"
    cd "$state/fixtures"
    /usr/bin/sandbox-exec -p "(version 1)(allow default)(deny file-write* (subpath \"$private\"))" \
       /usr/bin/env -i PATH="$PATH" HOME="$state" CODEX_HOME="$state" TMPDIR="$state" LANG=en_US.UTF-8 BIN="$cli" \
       node "$lab/run.mjs" "$@"
)
for engine in sdk rpc source; do run_isolated "$engine"; done
for engine in rpc source sdk; do run_isolated "$engine" stream; done
