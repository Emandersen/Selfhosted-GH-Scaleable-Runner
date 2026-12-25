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

# Promote tool versions this job installed into the shared cache: copy aside, then an atomic rename,
# so other runners never see a half-written version and a concurrent promotion of the same one just loses.
S="${GHAAR_SHARED_TOOLCACHE:-}" T="${RUNNER_TOOL_CACHE:-}"
if [ -n "$S" ] && [ -n "$T" ] && [ -d "$S" ] && [ -d "$T" ]; then
  shopt -s nullglob
  for c in "$T"/*/*/*.complete; do
    rel="${c#"$T"/}" && base="${rel%.complete}"
    if [ -L "$T/$base" ] || [ ! -d "$T/$base" ] || [ -e "$S/$rel" ]; then continue; fi
    part="$S/${base%/*}/.ghaar-$-${base##*/}"
    if mkdir -p "$S/${base%/*}" && cp -a "$T/$base" "$part" && mv -T "$part" "$S/$base" 2>/dev/null; then
      touch "$S/$rel" && echo "[ghaar] toolcache: shared $base"
    else
      rm -rf -- "$part"
    fi
  done
fi
exit 0
