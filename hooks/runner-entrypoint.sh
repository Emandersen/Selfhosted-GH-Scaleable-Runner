#!/bin/bash
# Boots a runner container, waits for the orchestrator to drop a JIT config
# into /tmp/.jit, then hands the process over to the actions runner.
# The JIT config is never in the environment, so `docker commit` cannot bake it in.
set -u
cd "${GHAAR_RUNNER_DIR:-/workspace/actions-runner}" || { echo "[ghaar] runner dir missing"; exit 1; }
if [ -n "${RUNNER_ENTRYPOINT:-}" ]; then
  echo "[ghaar] running RUNNER_ENTRYPOINT"
  bash -c "$RUNNER_ENTRYPOINT" || echo "[ghaar] RUNNER_ENTRYPOINT exited non-zero, continuing"
fi
# The .NET runner aborts without libicu (common in slim images); fall back to invariant globalization.
if [ -z "${DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:-}" ] && ! ldconfig -p 2>/dev/null | grep -q libicu; then
  echo "[ghaar] libicu not found in image; running the runner with invariant globalization"
  export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
fi
# Host-network runners inherit the host's hostname, which the image's /etc/hosts doesn't list:
# every sudo then waits on a DNS lookup (minutes per job). Map it to loopback.
HOSTS="${GHAAR_HOSTS_FILE:-/etc/hosts}" HN="$(hostname 2>/dev/null)"
if [ -n "$HN" ] && ! grep -qE "[[:space:]]$HN([[:space:]]|$)" "$HOSTS" 2>/dev/null; then
  { printf '127.0.0.1\t%s\n' "$HN" >> "$HOSTS"; } 2>/dev/null || printf '127.0.0.1\t%s\n' "$HN" | sudo -n tee -a "$HOSTS" >/dev/null 2>&1 || echo "[ghaar] could not map hostname $HN in $HOSTS"
fi
JIT_FILE="${GHAAR_JIT_FILE:-/tmp/.jit}"
echo "[ghaar] standby: waiting for JIT config"
while [ ! -s "$JIT_FILE" ]; do sleep "${GHAAR_POLL_SECONDS:-0.2}"; done
echo "[ghaar] JIT config received, starting runner"
# Private tool cache seeded with links to every complete version in the shared one: concurrent jobs
# installing the same version would otherwise delete each other's files mid-copy (cleanup-tmp.sh promotes new ones).
S="${GHAAR_SHARED_TOOLCACHE:-}" T="${RUNNER_TOOL_CACHE:-}"
if [ -n "$S" ] && [ -n "$T" ] && [ -d "$S" ]; then
  shopt -s nullglob
  for c in "$S"/*/*/*.complete; do
    rel="${c#"$S"/}" && base="${rel%.complete}"
    [ -d "$S/$base" ] || continue
    mkdir -p "$T/${base%/*}" && ln -sfn "$S/$base" "$T/$base" && touch "$T/$rel"
  done
  shopt -u nullglob
fi
JIT="$(cat "$JIT_FILE")" && rm -f "$JIT_FILE" && exec ./run.sh --jitconfig "$JIT"
