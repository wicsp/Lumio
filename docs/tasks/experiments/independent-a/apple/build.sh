#!/bin/bash
set -eu
cd "$(dirname "$0")"
export HOME=$PWD/.home XDG_CACHE_HOME=$PWD/.cache CLANG_MODULE_CACHE_PATH=$PWD/.cache/clang
export CFFIXED_USER_HOME=$HOME
mkdir -p "$HOME" "$XDG_CACHE_HOME" out
swift build -c release --cache-path "$PWD/.cache/swift" --config-path "$PWD/.config" --security-path "$PWD/.sec" -j 4
