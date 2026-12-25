# Orchestrator image: Bun + docker CLI (talks to the host daemon via the mounted socket).
FROM docker:29-cli AS docker-cli

FROM oven/bun:1-debian
# tar/gzip extract the actions runner; coreutils provides cp --reflink and du; tini forwards signals.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tar gzip coreutils ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
# buildx: pre-warmed cache images are built with BuildKit (#79); docker commit is far slower on containerd
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

WORKDIR /app
# No runtime npm dependencies: Bun.build bundles the UI at boot.
COPY package.json ./
COPY src ./src
COPY ui ./ui
COPY hooks ./hooks
COPY bin ./bin
COPY kill-all.sh ./
# `docker exec ghaar ghaar status` (with GHAAR_TOKEN) uses the CLI against the local API.
RUN chmod +x hooks/*.sh kill-all.sh \
 && printf '#!/bin/sh\nexec bun /app/bin/ghaar.ts "$@"\n' > /usr/local/bin/ghaar && chmod +x /usr/local/bin/ghaar

ENV DATA_DIR=/data \
    HOOKS_DIR=/app/hooks \
    PORT=8080
EXPOSE 8080
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz'); process.exit(r.ok ? 0 : 1)"]

# tini as PID 1 so SIGTERM reaches Bun (1st signal = graceful drain, 2nd = force kill).
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "run", "src/main.ts"]
