#!/bin/bash
# Mounted over /usr/local/bin/docker inside runner containers.
# - Rewrites bind-mount sources (e.g. /tmp) to their host paths via GHAAR_PATH_MAP
#   ("container=host;container=host", most specific first), so sibling
#   containers see the runner's isolated /tmp without workflow changes.
# - Labels sibling containers with ghaar.parent=$RUNNER_CONTAINER_NAME for reaping.
REAL="${GHAAR_REAL_DOCKER:-/usr/bin/docker}"
MAP="${GHAAR_PATH_MAP:-/tmp=${RUNNER_HOST_TMP:-/tmp}}"

map_path() {
  local p="$1" entry src dst
  IFS=';' read -ra entries <<<"$MAP"
  for entry in "${entries[@]}"; do
    src="${entry%%=*}"; dst="${entry#*=}"
    [ -z "$src" ] && continue
    if [ "$p" = "$src" ] || [[ "$p" == "$src"/* ]]; then
      printf '%s' "$dst${p#"$src"}"
      return
    fi
  done
  printf '%s' "$p"
}

map_volume() { # src:dst[:opts]; only absolute sources are host paths
  local v="$1"
  if [[ "$v" == /* && "$v" == *:* ]]; then
    printf '%s' "$(map_path "${v%%:*}"):${v#*:}"
  else
    printf '%s' "$v"
  fi
}

map_mount() { # type=bind,source=/tmp,target=/x
  local m="$1" out="" part
  IFS=',' read -ra parts <<<"$m"
  for part in "${parts[@]}"; do
    case "$part" in
      source=*|src=*) part="${part%%=*}=$(map_path "${part#*=}")" ;;
    esac
    out="${out:+$out,}$part"
  done
  printf '%s' "$out"
}

args=("$@")
out=()
i=0
sub=""
# Pass global options through until the subcommand.
while [ $i -lt ${#args[@]} ]; do
  a="${args[$i]}"
  if [ -z "$sub" ]; then
    out+=("$a")
    case "$a" in
      run|create) sub="$a" ;;
      container) ;;
      --config|--context|-c|--host|-H|--log-level|-l) i=$((i + 1)); out+=("${args[$i]}") ;;
      -*) ;;
      *) out+=("${args[@]:$((i + 1))}"); exec "$REAL" "${out[@]}" ;;
    esac
    if [ -n "$sub" ] && [ -n "${RUNNER_CONTAINER_NAME:-}" ]; then
      out+=(--label "ghaar.parent=$RUNNER_CONTAINER_NAME")
    fi
    if [ -n "$sub" ] && [ -n "${GHAAR_SIBLING_LIMITS:-}" ]; then
      # The profile's resource limits apply to siblings too, unless the command sets that flag itself.
      read -ra lim <<<"$GHAAR_SIBLING_LIMITS"
      for ((j = 0; j + 1 < ${#lim[@]}; j += 2)); do
        f="${lim[$j]}"
        set_already=""
        for x in "${args[@]}"; do [ "$x" = "$f" ] || [[ "$x" == "$f="* ]] && set_already=1; done
        [ -z "$set_already" ] && out+=("$f" "${lim[$((j + 1))]}")
      done
    fi
    i=$((i + 1))
    continue
  fi
  case "$a" in
    -v|--volume) i=$((i + 1)); out+=("$a" "$(map_volume "${args[$i]}")") ;;
    -v=*|--volume=*) out+=("${a%%=*}=$(map_volume "${a#*=}")") ;;
    --mount) i=$((i + 1)); out+=("$a" "$(map_mount "${args[$i]}")") ;;
    --mount=*) out+=("--mount=$(map_mount "${a#*=}")") ;;
    --) out+=("${args[@]:$i}"); break ;;
    --*=*) out+=("$a") ;;
    # Boolean flags (alone or bundled like -it); everything else takes a value, which must not be
    # mistaken for the image name (the runner passes --name/--label/--workdir before its -v mounts).
    --rm|--detach|--interactive|--tty|--init|--privileged|--publish-all|--read-only|--no-healthcheck|--oom-kill-disable|--quiet|--sig-proxy|--disable-content-trust|--help) out+=("$a") ;;
    -[ditP]|-[ditP][ditP]|-[ditP][ditP][ditP]) out+=("$a") ;;
    -*) i=$((i + 1)); out+=("$a" "${args[$i]}") ;;
    *) out+=("${args[@]:$i}"); break ;; # image: everything after belongs to the container command
  esac
  i=$((i + 1))
done
exec "$REAL" "${out[@]}"
