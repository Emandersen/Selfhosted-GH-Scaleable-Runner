#!/usr/bin/env bun
// `ghaar` CLI entry point (#48); `ghaar agent …` runs a remote node (#15). Logic lives in src/.
import { runCli } from "../src/cli.ts";
import { startAgent } from "../src/main.ts";

const argv = process.argv.slice(2);
if (argv[0] === "agent") await startAgent(argv.slice(1), { env: process.env });
else process.exit(await runCli(argv, { fetch, env: process.env, out: (l) => console.log(l), lines: console }));
