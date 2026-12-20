#!/bin/bash
# ACTIONS_RUNNER_HOOK_JOB_COMPLETED hook: wipes the runner's isolated /tmp.
# GitHub runs hooks with `set -e`, so this script must always exit 0.
set +e
DIR="${GHAAR_CLEANUP_DIR:-/tmp}"
KEEP="${RUNNER_HOST_TMP:-}"
if [ -z "$DIR" ] || [ "$DIR" = "/" ] || [ ! -d "$DIR" ]; then
  echo "[ghaar] cleanup: refusing to clean '$DIR'"
  exit 0
fi

SUDO=""
if [ "$(id -u)" != "0" ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO="sudo -n"; fi

clean() {
  local d="$1" e
  shopt -s dotglob nullglob
  for e in "$d"/*; do
    # Skip the busy nested mountpoint created by `-v $T:/tmp -v $T:$T` and walk its ancestors.
    if [ -n "$KEEP" ] && [ "$e" = "$KEEP" ]; then continue; fi
    if [ -n "$KEEP" ] && [[ "$KEEP" == "$e"/* ]]; then
      clean "$e"
      continue
    fi
    rm -rf -- "$e" 2>/dev/null || { [ -n "$SUDO" ] && $SUDO rm -rf -- "$e"; } || echo "[ghaar] cleanup: could not remove $e"
  done
}
clean "${DIR%/}"
echo "[ghaar] cleanup: tmp wiped"
exit 0
