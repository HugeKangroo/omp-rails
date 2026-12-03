#!/bin/sh
# Explicit opt-in. This suite never contacts a model or uses an existing Flow.
set -eu
cd "$(dirname "$0")"
command -v bun >/dev/null || { echo "Bun is required" >&2; exit 2; }
# Isolate the harness' temporary projects even on interruption.
root=$(mktemp -d "${TMPDIR:-/tmp}/omp-swarm-replay.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
trap 'exit 2' HUP INT TERM
TMPDIR="$root" bun probes/run.ts
