#!/bin/bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/target"
[[ $(git rev-parse HEAD) == ea22baf5c8560df7eb03fbdf83ee66329d98be55 && -z $(git status --porcelain) ]] || { echo 'Expected clean Zod baseline.' >&2; exit 1; }
key=ArnavMohan65_zod-pilot
args=(-Dsonar.host.url=https://sonarcloud.io -Dsonar.organization=arnavmohan65 "-Dsonar.projectKey=$key"
      -Dsonar.sources=src/v4 -Dsonar.tests=src/v4 '-Dsonar.test.inclusions=src/v4/**/tests/**'
      "-Dsonar.working.directory=$root/scanner" -Dsonar.projectVersion=4.6.7)
if [[ ${1:-} == --preview ]]; then printf '%s\n' "${args[@]}"; exit; fi
[[ ${1:-} == --upload ]] || { echo "Use --preview or --upload"; exit 1; }
if command -v sonar-scanner >/dev/null; then
  scanner=(sonar-scanner)
else
  scanner=(npx @sonar/scan)
fi
export SONAR_TOKEN=$(node --env-file="$root/../nightshift-crew/.env" -p 'process.env.SONAR_TOKEN || ""')
: "${SONAR_TOKEN:?Missing SONAR_TOKEN}"
"${scanner[@]}" "${args[@]}"
