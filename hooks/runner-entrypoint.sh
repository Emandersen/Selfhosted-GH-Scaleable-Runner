#!/bin/bash
# Boots a runner container, waits for the orchestrator to drop a JIT config
# into /tmp/.jit, then hands the process over to the actions runner.
# The JIT config is never in the environment, so `docker commit` cannot bake it in.
set -u
cd "${GHR_RUNNER_DIR:-/workspace/actions-runner}" || { echo "[ghr] runner dir missing"; exit 1; }
if [ -n "${RUNNER_ENTRYPOINT:-}" ]; then
  echo "[ghr] running RUNNER_ENTRYPOINT"
  bash -c "$RUNNER_ENTRYPOINT" || echo "[ghr] RUNNER_ENTRYPOINT exited non-zero, continuing"
fi
# The .NET runner aborts without libicu (common in slim images); fall back to invariant globalization.
if [ -z "${DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:-}" ] && ! ldconfig -p 2>/dev/null | grep -q libicu; then
  echo "[ghr] libicu not found in image; running the runner with invariant globalization"
  export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
fi
JIT_FILE="${GHR_JIT_FILE:-/tmp/.jit}"
echo "[ghr] standby: waiting for JIT config"
while [ ! -s "$JIT_FILE" ]; do sleep "${GHR_POLL_SECONDS:-0.2}"; done
echo "[ghr] JIT config received, starting runner"
JIT="$(cat "$JIT_FILE")" && rm -f "$JIT_FILE" && exec ./run.sh --jitconfig "$JIT"
