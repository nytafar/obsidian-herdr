#!/bin/sh
# Runs a rig script in its own user and network namespace: loopback only, so
# Codex reaches nothing but the Responses stub. Usage:
#   scripts/codex/run-isolated.sh scripts/codex/s-codex.mjs --codex <path> [...]
set -eu
exec unshare -rn sh -c 'ip link set lo up && GJETR_RIG_NETNS=1 exec node "$@"' sh "$@"
