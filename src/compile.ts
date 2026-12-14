// An n8n workflow (its JSON export) in, a folder of plain TypeScript out.

import { existsSync, readFileSync } from "node:fs";
import { type CodeFunction, type Emitted, type Json, type N8nNode, NodeEmitter, type Status } from "./emit.ts";
import { Secrets } from "./secrets.ts";

export interface N8nConnection {
  node: string;
  type?: string;
  index?: number;
}

export interface N8nWorkflow {
  name?: string;
  id?: string;
  nodes: N8nNode[];
  connections?: Record<string, Record<string, Array<N8nConnection[] | null> | undefined>>;
  settings?: { executionOrder?: string; timezone?: string };
  pinData?: Record<string, Array<{ json: Json }>>;
}

export interface NodeReport {
  name: string;
  type: string;
  version: number;
  status: Status;
  notes: string[];
}

export interface CompileResult {
  /** Path inside the output folder → file contents. */
  files: Record<string, string>;
  nodes: NodeReport[];
  /** Workflow-level things a person should check. */
  warnings: string[];
  start: string | null;
}

export interface CompileOptions {
  version: string;
  /** A recorded n8n execution (its JSON) to check the result against. */
  recording?: string;
}

const RUNTIME_FILES = ["index.ts", "engine.ts", "nodes.ts", "expr.ts", "core.ts", "datetime.ts", "parity.ts"];

function runtimeSource(name: string): string {
  for (const dir of ["./runtime/", "../src/runtime/"]) {
    const url = new URL(dir + name, import.meta.url);
    if (existsSync(url)) return readFileSync(url, "utf8");
  }
  throw new Error(`n8n2code is missing its runtime file ${name}`);
}

export function isN8nWorkflow(value: unknown): value is N8nWorkflow {
  return !!value && typeof value === "object" && Array.isArray((value as N8nWorkflow).nodes);
}

/** A workflow export can be the workflow itself, or wrapped (API responses, `n8n export:workflow` arrays). */
export function unwrapWorkflow(value: unknown): N8nWorkflow {
  if (Array.isArray(value) && value.length === 1) return unwrapWorkflow(value[0]);
  if (isN8nWorkflow(value)) return value;
  const inner = value && typeof value === "object" ? ((value as Json).workflowData ?? (value as Json).data) : undefined;
  if (isN8nWorkflow(inner)) return inner;
  throw new Error("This doesn't look like an n8n workflow: there is no \"nodes\" list");
}

const isTriggerType = (t: string) => /trigger$/i.test(t) || t === "n8n-nodes-base.webhook" || t === "n8n-nodes-base.start";

function indent(text: string, by: string): string {
  return text.split("\n").map((l, k) => (k === 0 || !l ? l : by + l)).join("\n");
}

function literal(value: unknown): string {
  if (Array.isArray(value) && value.every((v) => typeof v === "number")) return `[${value.join(", ")}]`;
  return JSON.stringify(value);
}

export function compileWorkflow(workflow: N8nWorkflow, options: CompileOptions): CompileResult {
  const name = workflow.name ?? "Untitled workflow";
  const nodes = workflow.nodes.filter((n) => n.type !== "n8n-nodes-base.stickyNote");
  const secrets = new Secrets();
  const codeFns: CodeFunction[] = [];
  const warnings: string[] = [];
  const reports: NodeReport[] = [];
  const helpers = new Set<string>();

  const order = workflow.settings?.executionOrder;
  if (order !== "v1") {
    warnings.push(`The workflow uses n8n's ${order ?? "legacy (v0)"} execution order; n8n2code runs every workflow with the v1 order (the default since n8n 1.0). Branches may run in a different order.`);
  }
  const usesParams = /\$parameter|\.params\b/.test(JSON.stringify(nodes.map((n) => n.parameters ?? {})));

  const blocks: string[] = [];
  for (const node of nodes) {
    let out: Emitted;
    const emitter = new NodeEmitter(node, secrets, codeFns);
    try {
      out = emitter.emit();
    } catch (e) {
      out = emitter.stub(`could not be translated: ${(e as Error).message}`);
    }
    for (const h of out.helpers) helpers.add(h);
    const meta: Json = { type: node.type, version: node.typeVersion ?? 1, position: node.position ?? [0, 0] };
    if (node.disabled) meta.disabled = true;
    if (node.executeOnce) meta.executeOnce = true;
    if (node.alwaysOutputData) meta.alwaysOutputData = true;
    const onError = node.onError ?? (node.continueOnFail ? "continueRegularOutput" : undefined);
    if (onError && onError !== "stopWorkflow") meta.onError = onError;
    if (node.retryOnFail) {
      meta.retryOnFail = true;
      if (node.maxTries !== undefined) meta.maxTries = node.maxTries;
      if (node.waitBetweenTries !== undefined) meta.waitBetweenTries = node.waitBetweenTries;
    }
    Object.assign(meta, out.meta);
    if (out.status === "stub") meta.external = true;
    if (usesParams && node.parameters) meta.parameters = secrets.scrub(node.parameters, `"${node.name}"`);
    const metaCode = "{ " + Object.entries(meta).map(([k, v]) => `${k}: ${literal(v)}`).join(", ") + " }";
    const oneLine = `wf.node(${literal(node.name)}, ${metaCode}, ${out.code});`;
    blocks.push(oneLine.length <= 110 && !out.code.includes("\n")
      ? oneLine
      : `wf.node(\n  ${literal(node.name)},\n  ${metaCode},\n  ${indent(out.code, "  ")},\n);`);
    reports.push({ name: node.name, type: node.type, version: node.typeVersion ?? 1, status: out.status, notes: out.notes });
  }

  // Connections: only "main" ones carry items. AI sub-node links (ai_tool, ai_languageModel, ...) are not translated.
  const wires: string[] = [];
  const names = new Set(nodes.map((n) => n.name));
  for (const [from, types] of Object.entries(workflow.connections ?? {})) {
    if (!names.has(from)) continue;
    for (const type of Object.keys(types ?? {})) {
      if (type !== "main") warnings.push(`"${from}" has ${type} connections (AI sub-nodes); they are not translated`);
    }
    const outputs = (types?.main ?? []).map((list) => (list ?? []).filter((c) => names.has(c.node)).map((c) => (c.index ? `[${literal(c.node)}, ${c.index}]` : literal(c.node))));
    while (outputs.length && !outputs[outputs.length - 1].length) outputs.pop();
    if (outputs.length) wires.push(`  ${literal(from)}: [${outputs.map((o) => `[${o.join(", ")}]`).join(", ")}],`);
  }

  const triggers = nodes.filter((n) => isTriggerType(n.type));
  const hasInput = new Set(Object.values(workflow.connections ?? {}).flatMap((t) => (t?.main ?? []).flatMap((l) => (l ?? []).map((c) => c.node))));
  const roots = nodes.filter((n) => !hasInput.has(n.name) && Object.hasOwn(workflow.connections ?? {}, n.name));
  const start = (triggers.find((t) => Object.hasOwn(workflow.connections ?? {}, t.name)) ?? triggers[0] ?? roots[0] ?? nodes[0])?.name ?? null;
  if (triggers.length > 1) warnings.push(`The workflow has ${triggers.length} triggers; run.ts starts from "${start}" (pass --from to pick another)`);

  const timezone = workflow.settings?.timezone && workflow.settings.timezone !== "DEFAULT" ? workflow.settings.timezone : undefined;
  const runtimeImports = ["n", "Workflow", ...[...helpers].filter((h) => h !== "code").sort()];
  const header = [
    `// ${name}`,
    `// Compiled from an n8n workflow by n8n2code ${options.version}. REPORT.md lists what was translated.`,
    "",
    `import { ${runtimeImports.join(", ")} } from "./runtime/index.ts";`,
    ...(codeFns.length ? ['import * as code from "./code.js";'] : []),
    "",
    `export const wf = new Workflow({ name: ${literal(name)}${workflow.id ? `, id: ${literal(workflow.id)}` : ""}${timezone ? `, timezone: ${literal(timezone)}` : ""} });`,
    "",
    "/** The node a run starts from. */",
    `export const start = ${literal(start)};`,
    "",
  ];
  const workflowTs = [...header, blocks.join("\n\n"), "", `wf.wire({\n${wires.join("\n")}\n});`, ""].join("\n");

  const files: Record<string, string> = { "workflow.ts": workflowTs };
  for (const f of RUNTIME_FILES) files[`runtime/${f}`] = runtimeSource(f);
  if (codeFns.length) files["code.js"] = codeJs(name, codeFns);
  files["run.ts"] = RUN_TS;
  // Running needs nothing installed. The two dev packages are only for type checking (npm run typecheck).
  files["package.json"] = JSON.stringify({
    name: slug(name), private: true, type: "module", engines: { node: ">=22.18" },
    scripts: { start: "node run.ts", test: "node --test", typecheck: "tsc -p ." },
    devDependencies: { "@types/node": "^22.18.0", typescript: "^5.9.3" },
  }, null, 2) + "\n";
  files["tsconfig.json"] = JSON.stringify({
    compilerOptions: {
      // n8n expressions are untyped JavaScript, so their arrow parameters stay untyped: noImplicitAny is off.
      target: "es2023", lib: ["es2023"], module: "nodenext", moduleResolution: "nodenext", strict: true, noImplicitAny: false, noEmit: true,
      allowImportingTsExtensions: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true, allowJs: true, skipLibCheck: true, types: ["node"],
    },
  }, null, 2) + "\n";
  if (secrets.uses.length) files[".env.example"] = secrets.envExample(name);
  if (options.recording !== undefined) {
    files["recording.json"] = options.recording;
    files["parity.test.ts"] = PARITY_TEST;
  }
  warnings.push(...secrets.warnings);
  files["REPORT.md"] = report(name, options.version, reports, warnings, secrets, options.recording !== undefined);
  return { files, nodes: reports, warnings, start };
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "workflow";
}

function codeJs(workflowName: string, fns: CodeFunction[]): string {
  const parts = [
    `// The Code nodes of "${workflowName}", as written in n8n.`,
    "// Each function gets the variables n8n gives a Code node ($input, $json, $(\"Node\"), items, ...)",
    "// and returns what the node returns.",
    "",
  ];
  for (const f of fns) {
    parts.push(`/** ${JSON.stringify(f.node)} (${f.mode === "all" ? "Run Once for All Items" : "Run Once for Each Item"}) */`);
    parts.push(`export async function ${f.name}(${f.params.length ? `{ ${f.params.join(", ")} }` : ""}) {`);
    parts.push(f.body.replace(/\s+$/, ""));
    parts.push("}", "");
  }
  return parts.join("\n");
}

function report(name: string, version: string, nodes: NodeReport[], warnings: string[], secrets: Secrets, parity: boolean): string {
  const count = (s: Status) => nodes.filter((n) => n.status === s).length;
  const label: Record<Status, string> = { translated: "translated", external: "translated, reaches outside", stub: "**not translated**" };
  const lines = [
    `# ${name}: compile report`,
    "",
    `n8n2code ${version} turned ${nodes.length} node${nodes.length === 1 ? "" : "s"} into TypeScript: ${count("translated")} translated, ` +
      `${count("external")} that reach outside the workflow (triggers, HTTP calls, waits), ${count("stub")} not translated.`,
    "",
    "A node that is not translated fails when it runs, with a message naming it, unless a parity test replays its recorded output.",
    "",
    "| Node | Type | Result | Notes |",
    "| --- | --- | --- | --- |",
    ...nodes.map((n) => `| ${n.name.replace(/\|/g, "\\|")} | ${n.type.replace(/^n8n-nodes-base\./, "")} v${n.version} | ${label[n.status]} | ${n.notes.join("<br>").replace(/\|/g, "\\|")} |`),
    "",
  ];
  if (warnings.length) lines.push("## Check these", "", ...warnings.map((w) => `- ${w}`), "");
  if (secrets.uses.length) {
    lines.push("## Keys", "", "Credentials and keys are read from environment variables; `.env.example` lists them, empty. No key value was copied into these files.", "");
    for (const u of secrets.uses) lines.push(`- \`${u.name}\`: ${u.where}, ${u.why}`);
    lines.push("");
  }
  lines.push("## Run it", "", "Node 22.18 or later runs these files as they are, with no install step:", "", "```sh",
    "node run.ts input.json      # input.json: the items the trigger emits",
    ...(parity ? ["node --test                 # replays recording.json and compares every node"] : []),
    "```", "");
  return lines.join("\n");
}

const RUN_TS = `// Runs the workflow once and prints the result.
//
//   node run.ts [input.json] [--from "Node name"] [--now 2026-03-16T08:00:00Z]
//
// input.json holds what the trigger (or the --from node) receives: one object, a list of objects,
// or n8n items ({ "json": ... }). --now fixes $now and $today, to repeat a run from another day.
// The result goes to stdout as JSON: the webhook response if the workflow sends one, otherwise
// the outputs of the node that ran last.
import { readFileSync } from "node:fs";
import { start, wf } from "./workflow.ts";
import { WorkflowError } from "./runtime/index.ts";

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const from = option("--from") ?? start;
const at = option("--now");
const now = at === undefined ? undefined : Date.parse(at);
if (now !== undefined && Number.isNaN(now)) throw new Error(\`--now needs a date and time, such as 2026-03-16T08:00:00Z (got "\${at}")\`);
const file = args.find((a, k) => !a.startsWith("--") && args[k - 1] !== "--from" && args[k - 1] !== "--now");
const data: unknown = file ? JSON.parse(readFileSync(file, "utf8")) : {};
const items = (Array.isArray(data) ? data : [data]).map((x) => (x && typeof x === "object" && "json" in x ? x : { json: x }));

try {
  const result = await wf.run(from!, items, { now });
  if (result.response) {
    console.log(JSON.stringify(result.response, null, 2));
  } else {
    const last = result.lastNodeExecuted ? result.runData[result.lastNodeExecuted]?.at(-1) : undefined;
    console.error(\`"\${result.lastNodeExecuted}" ran last; its outputs:\`);
    console.log(JSON.stringify(last?.data.main.map((output) => output.map((item) => item.json)) ?? [], null, 2));
  }
} catch (e) {
  console.error(e instanceof WorkflowError ? e.message : e);
  process.exitCode = 1;
}
`;

const PARITY_TEST = `// Replays recording.json (an n8n execution of this workflow) and compares every node's output
// with what n8n produced. Nodes that reach outside (triggers, HTTP calls) are replayed from the
// recording; everything else runs here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkParity } from "./runtime/parity.ts";
import { wf } from "./workflow.ts";

test("every node gives what n8n gave", async (t) => {
  const recording = JSON.parse(readFileSync(new URL("./recording.json", import.meta.url), "utf8"));
  const result = await checkParity(wf, recording);
  for (const line of result.text.split("\\n")) t.diagnostic(line);
  assert.equal(result.failures.length, 0, result.text);
});
`;

/** Every runtime file name, for the build script and tests. */
export const RUNTIME = RUNTIME_FILES;
