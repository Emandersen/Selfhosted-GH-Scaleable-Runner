#!/usr/bin/env bun
// `ghaar` CLI entry point (#48); all logic lives in src/cli.ts.
import { runCli } from "../src/cli.ts";

process.exit(await runCli(process.argv.slice(2), { fetch, env: process.env, out: (l) => console.log(l) }));
