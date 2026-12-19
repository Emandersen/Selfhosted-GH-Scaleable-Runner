#!/bin/bash
# Emergency stop: force-kills every ghr-* runner and ghr.parent=* sibling
# container, then wipes the isolated tmp dirs. Run on the Docker host.
set -u
DOCKER="${DOCKER:-docker}"
TMP_ROOT="${HOST_TMP_DIR:-/tmp/ghr}"
ids="$( { "$DOCKER" ps -aq --filter "label=ghr.parent"; "$DOCKER" ps -aq --filter "label=ghr.managed=1"; "$DOCKER" ps -aq --filter "name=^ghr-"; } | sort -u)"
if [ -n "$ids" ]; then
  # shellcheck disable=SC2086
  "$DOCKER" rm -f $ids >/dev/null && echo "removed $(echo "$ids" | wc -l) container(s)"
else
  echo "no ghr containers running"
fi
if [ -d "$TMP_ROOT" ]; then
  rm -rf "$TMP_ROOT"/ghr-* 2>/dev/null || "$DOCKER" run --rm -v "$TMP_ROOT:/wipe" alpine:3 sh -c 'rm -rf /wipe/ghr-*'
fi
echo "done"
