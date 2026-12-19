# Orchestrator image: Bun + docker CLI (talks to the host daemon via the mounted socket).
FROM docker:cli AS docker-cli

FROM oven/bun:1-debian
# tar/gzip extract the actions runner; coreutils provides cp --reflink and du; tini forwards signals.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tar gzip coreutils ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app
# No runtime npm dependencies: Bun.build bundles the UI at boot.
COPY package.json ./
COPY src ./src
COPY ui ./ui
COPY hooks ./hooks
COPY kill-all.sh ./
RUN chmod +x hooks/*.sh kill-all.sh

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
