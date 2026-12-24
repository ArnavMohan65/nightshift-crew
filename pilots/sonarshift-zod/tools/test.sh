#!/bin/sh
set -eu
tools=$(dirname "$(realpath "$0")")
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME="$home" CI=true NO_COLOR=1 node "$tools/node_modules/vitest/vitest.mjs" run --config "$tools/vitest.config.mjs" "$@"
