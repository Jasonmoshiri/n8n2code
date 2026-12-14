#!/usr/bin/env node
// Runs the built copy when installed from npm or git (Node won't strip types inside node_modules),
// and the TypeScript source in a clone.
import { existsSync } from "node:fs";
import process from "node:process";

const built = new URL("../dist/cli.js", import.meta.url);
const { main } = await import(existsSync(built) ? built.href : new URL("../src/cli.ts", import.meta.url).href);
process.exitCode = await main(process.argv.slice(2));
