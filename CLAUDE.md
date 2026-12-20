# CLAUDE.md

- E2E: `bun run e2e` (Playwright; needs Node.js; uses system Chrome on NixOS). Specs in e2e/, fixture e2e/server.ts.
- Run tests: `bun test` (enforces 100% lines + functions; `tests/**` excluded). Typecheck: `bun x tsc --noEmit`.
- Every src/ui file must be imported by some test or it silently drops out of the coverage table.
- Bun coverage gotchas:
  - `class X extends Error {}` without an explicit constructor counts as an uncovered function — write `constructor(m) { super(m); }`.
  - Never-called placeholder lambdas (`let f = () => {}`, `opts.x ?? (() => ...)`) are uncovered functions. Use `undefined` + `?.()` or `.bind(...)`.
  - `/* c8 ignore */` is not honoured; make code injectable instead (e.g. `autoStart(w)` in `ui/app.ts`, `startApp({ exec, fetch, exit, stdout })`).
- Bun's `fs.chmod` drops the sticky bit (0o1000); the orchestrator shells out to `chmod 1777`.
- UI tests use a standalone happy-dom `Window` (not GlobalRegistrator) so other test files keep real `fetch`.
- Bash hooks: test via `bash <script>` with stub `docker`/`sudo` on PATH (`tests/hooks.test.ts`). Don't rely on `#!/bin/bash` existing (NixOS).
- Orchestrator container name must not start with `ghaar-` (hygiene and kill-all reap `name=^ghaar-`).
