// n8n2code compile <workflow.json> [-o dir] [--recording execution.json]
// n8n2code check <workflow.json>

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { compileWorkflow, type CompileResult, unwrapWorkflow } from "./compile.ts";

export const VERSION = "0.1.0";

const HELP = `n8n2code ${VERSION}: turn an n8n workflow into plain TypeScript that behaves the same.

Usage:
  n8n2code compile <workflow.json> [-o <folder>] [--recording <execution.json>] [--force]
  n8n2code check <workflow.json>

compile   writes the folder: workflow.ts, code.js, runtime/, run.ts, REPORT.md, .env.example,
          and with --recording, recording.json and parity.test.ts ("node --test" replays it).
check     prints what would be translated, and writes nothing.

The workflow is n8n's JSON export (Download, or copy the nodes). A recording is an execution with its
data: GET /api/v1/executions/{id}?includeData=true.`;

function arg(argv: string[], ...names: string[]): string | undefined {
  for (const n of names) {
    const i = argv.indexOf(n);
    if (i >= 0) return argv[i + 1];
  }
  return undefined;
}

function summary(result: CompileResult): string {
  const total = result.nodes.length;
  const stubs = result.nodes.filter((n) => n.status === "stub");
  const lines = [`${total - stubs.length} of ${total} nodes translated` + (stubs.length ? `; not translated: ${stubs.map((s) => `"${s.name}" (${s.type})`).join(", ")}` : "")];
  for (const n of result.nodes) for (const note of n.notes) lines.push(`  ${n.name}: ${note}`);
  for (const w of result.warnings) lines.push(`  ${w}`);
  return lines.join("\n");
}

export async function main(argv: string[]): Promise<number> {
  const [command, file] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(HELP);
    return command ? 0 : 2;
  }
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    return 0;
  }
  if (command !== "compile" && command !== "check") {
    console.error(`Unknown command "${command}".\n\n${HELP}`);
    return 2;
  }
  if (!file) {
    console.error(`Give the workflow file: n8n2code ${command} <workflow.json>`);
    return 2;
  }
  let workflow;
  try {
    workflow = unwrapWorkflow(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    console.error(`Could not read ${file}: ${(e as Error).message}`);
    return 1;
  }
  const recordingFile = arg(argv, "--recording", "-r");
  const recording = recordingFile ? readFileSync(recordingFile, "utf8") : undefined;
  const result = compileWorkflow(workflow, { version: VERSION, recording });
  if (command === "check") {
    console.log(summary(result));
    return 0;
  }
  const out = resolve(arg(argv, "-o", "--out") ?? join(dirname(file), basename(file).replace(/\.json$/i, "") + "-ts"));
  if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, "workflow.ts")) && !argv.includes("--force")) {
    console.error(`${out} is not empty and was not written by n8n2code; pick another folder or pass --force`);
    return 1;
  }
  for (const [path, text] of Object.entries(result.files)) {
    const target = join(out, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  // Paths inside the current folder are shown relative to it.
  const rel = relative(process.cwd(), out);
  const shown = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : out;
  console.log(`Wrote ${shown}\n${summary(result)}`);
  console.log(`Next: cd "${shown}" && node run.ts${recording ? " && node --test" : ""}`);
  return 0;
}
