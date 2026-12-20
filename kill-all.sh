#!/bin/bash
# Emergency stop: force-kills every ghaar-* runner and ghaar.parent=* sibling
# container (plus legacy ghr-* ones from before the rename), then wipes the
# isolated tmp dirs. Run on the Docker host.
set -u
DOCKER="${DOCKER:-docker}"
TMP_ROOT="${HOST_TMP_DIR:-/tmp/ghaar}"
ids="$(
  for f in "label=ghaar.parent" "label=ghaar.managed=1" "name=^ghaar-" "label=ghr.parent" "label=ghr.managed=1" "name=^ghr-"; do
    "$DOCKER" ps -aq --filter "$f"
  done | sort -u
)"
if [ -n "$ids" ]; then
  # shellcheck disable=SC2086
  "$DOCKER" rm -f $ids >/dev/null && echo "removed $(echo "$ids" | wc -l) container(s)"
else
  echo "no ghaar containers running"
fi
if [ -d "$TMP_ROOT" ]; then
  rm -rf "$TMP_ROOT"/ghaar-* "$TMP_ROOT"/ghr-* 2>/dev/null ||
    "$DOCKER" run --rm -v "$TMP_ROOT:/wipe" alpine:3 sh -c 'rm -rf /wipe/ghaar-* /wipe/ghr-*'
fi
echo "done"
