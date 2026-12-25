#!/usr/bin/env bash
# Fail when apps/api/openapi.yaml breaks clients of the version this branch
# started from. OPENAPI_BASE_REF overrides the default base, origin/main.
set -euo pipefail

SPEC="apps/api/openapi.yaml"
BASE_REF="${OPENAPI_BASE_REF:-origin/main}"

if ! command -v oasdiff >/dev/null 2>&1; then
  echo "ERROR: oasdiff is required: go install github.com/oasdiff/oasdiff@v1.46.0" >&2
  exit 1
fi

# The merge base keeps newer changes on the base branch out of the comparison.
BASE_SHA="$(git merge-base "$BASE_REF" HEAD)"
oasdiff breaking --fail-on ERR "$BASE_SHA:$SPEC" "$SPEC"
