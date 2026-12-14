// Runs n8n's own node-test workflows (packages/nodes-base/nodes/*/test/*.json in github.com/n8n-io/n8n)
// through n8n2code, and checks every pinned node's output the way n8n's test harness does.
//
//   node bench/fixtures.ts --fetch          # first run: downloads the workflow files (~330 KB)
//   node bench/fixtures.ts [--out file.md]  # later runs use the copies in bench/.cache
//
// Each file is a workflow whose pinData holds the output n8n's test expects from that node. As in
// n8n's harness (packages/core/nodes-testing/node-test-harness.ts), the pins are taken out, the
// workflow runs from its start node, and each pinned node must have run once with exactly the pinned
// items (pairedItem and binary data aside). The files stay in bench/.cache, which git ignores.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compileWorkflow, unwrapWorkflow } from "../src/compile.ts";
import type { Workflow } from "../src/runtime/index.ts";

// n8n runs these tests with TZ=UTC (packages/nodes-base/vite.config.ts).
process.env.TZ = "UTC";

const N8N_COMMIT = "bbef3dbcaaac982227786489c558a78b0a8a3fbd";
const BASE = "packages/nodes-base/nodes";

// Every test workflow at that commit for the nodes n8n2code translates. Left out: HTTP Request's
// (their replies are mocked in the test code, not in the files) and Summarize's (not translated).
const FILES = [
  "Code/test/Code.workflow.json",
  "Code/test/workflow.do_not_obfuscate_validation_error.json",
  "Filter/test/workflow_v1.json",
  "Filter/test/workflow_v2.json",
  "If/test/v1/IF.boolean.json",
  "If/test/v1/IF.date-time.json",
  "If/test/v1/IF.number.json",
  "If/test/v1/IF.string.json",
  "If/test/v2/IfV2.boolean.json",
  "If/test/v2/IfV2.date-time.json",
  "If/test/v2/IfV2.number.json",
  "If/test/v2/IfV2.other.json",
  "If/test/v2/IfV2.string.json",
  "Merge/test/node/workflow.append.json",
  "Merge/test/node/workflow.chooseBranch.empty.paired.items.json",
  "Merge/test/node/workflow.chooseBranch.json",
  "Merge/test/node/workflow.combine.mergeByFields.json",
  "Merge/test/node/workflow.combine.mergeByPosition.json",
  "Merge/test/node/workflow.combine.multiplex.json",
  "Merge/test/node/workflow.keep_non_matches.json",
  "Merge/test/node/workflow.mixed.forceInputNodeExecution.json",
  "Merge/test/node/workflow.mixed.not.forceInputNodeExecution.json",
  "Merge/test/node/workflow.update_2_1.json",
  "Set/test/Set.v3.workflow.json",
  "Set/test/Set.v3_3.workflow.json",
  "Set/test/Set.workflow.json",
  "Set/test/Set.workflow.null_values.json",
  "Set/test/Set.workflow.number.json",
  "SplitInBatches/test/SplitInBatches.combineData.json",
  "SplitInBatches/test/SplitInBatches.workflow_v1.json",
  "SplitInBatches/test/SplitInBatches.workflow_v2.json",
  "SplitInBatches/test/SplitInBatches.workflow_v2_done_variable.json",
  "Switch/V1/test/switch.expression.workflow.json",
  "Switch/V1/test/switch.regex.workflow.json",
  "Switch/V1/test/switch.rules.workflow.json",
  "Switch/V2/test/switch.expression.workflow.json",
  "Switch/V2/test/switch.regex.workflow.json",
  "Switch/V2/test/switch.rules.workflow.json",
  "Switch/V3/test/switch.expression.workflow.json",
  "Switch/V3/test/switch.regex.workflow.json",
  "Switch/V3/test/switch.rules.workflow.json",
  "Transform/Aggregate/test/workflow.aggregate.json",
  "Transform/Limit/test/workflow.limit.json",
  "Transform/RemoveDuplicates/test/workflow.removeDuplicates.json",
  "Transform/SplitOut/test/workflow.splitOut.json",
  "Transform/SplitOut/test/workflow.splitOutObject.json",
  "Wait/test/Wait.workflow.json",
];

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const cache = flag("--cache") ?? fileURLToPath(new URL("./.cache/", import.meta.url));

async function source(path: string): Promise<string> {
  const file = join(cache, N8N_COMMIT.slice(0, 12), BASE, path);
  if (existsSync(file)) return readFileSync(file, "utf8");
  if (!args.includes("--fetch")) {
    throw new Error(`${path} is not in ${cache}. Run with --fetch to download n8n's test workflows (${FILES.length} files, ~330 KB) from github.com/n8n-io/n8n at ${N8N_COMMIT.slice(0, 12)}.`);
  }
  const url = `https://raw.githubusercontent.com/n8n-io/n8n/${N8N_COMMIT}/${BASE}/${path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return text;
}

type Json = Record<string, unknown>;
type Pinned = Record<string, Array<Json>>;

// n8n's harness compares with Jest's toEqual: properties that are undefined don't count.
const plain = (x: unknown): unknown => JSON.parse(JSON.stringify(x ?? null));

function firstDifference(expected: unknown, actual: unknown, path: string): string | null {
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) return `${path}: expected ${show(expected)}, got ${show(actual)}`;
    if (expected.length !== actual.length) return `${path}: expected ${expected.length} entries, got ${actual.length}`;
    for (let i = 0; i < expected.length; i++) {
      const d = firstDifference(expected[i], actual[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (expected && actual && typeof expected === "object" && typeof actual === "object") {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const k of keys) {
      const d = firstDifference((expected as Json)[k], (actual as Json)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return Object.is(expected, actual) ? null : `${path}: expected ${show(expected)}, got ${show(actual)}`;
}

function show(x: unknown): string {
  const s = JSON.stringify(x);
  return s === undefined ? "nothing" : s.length > 80 ? s.slice(0, 77) + "..." : s;
}

interface Outcome {
  file: string;
  status: "pass" | "fail" | "not translated" | "no pins";
  detail: string;
}

async function runOne(path: string): Promise<Outcome> {
  const raw = JSON.parse(await source(path)) as Json;
  const pinData = raw.pinData as Pinned | undefined;
  if (!pinData || !Object.keys(pinData).length) return { file: path, status: "no pins", detail: "the file holds no expected output; n8n's test code checks it" };
  const trigger = raw.trigger as { input?: Json; mode?: string } | undefined;
  delete raw.pinData;
  delete raw.trigger;

  const compiled = compileWorkflow(unwrapWorkflow(raw), { version: "bench" });
  const stubs = compiled.nodes.filter((n) => n.status === "stub");
  if (stubs.length) {
    // One line per distinct reason: "Merge v2 is not translated: ...", "Remove Duplicates with ...".
    const reasons = [...new Set(stubs.map((n) => (n.notes[0] ?? `${n.type} v${n.version} is not translated`).split(":")[0]))];
    return { file: path, status: "not translated", detail: reasons.join("; ") };
  }
  if (!compiled.start) return { file: path, status: "fail", detail: "no start node found" };

  const dir = mkdtempSync(join(tmpdir(), "n8n2code-fixture-"));
  try {
    for (const [p, text] of Object.entries(compiled.files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
    const { wf } = (await import(pathToFileURL(join(dir, "workflow.ts")).href)) as { wf: Workflow };
    let runData;
    let stopped = "";
    try {
      runData = (await wf.run(compiled.start, [(trigger?.input as never) ?? { json: {} }], { mode: (trigger?.mode as never) ?? "manual" })).runData;
    } catch (e) {
      const result = (e as { result?: { runData: typeof runData } }).result;
      if (!result) throw e;
      runData = result.runData;
      stopped = ` (the run stopped: ${(e as Error).message})`;
    }
    const problems: string[] = [];
    for (const [name, items] of Object.entries(pinData)) {
      const runs = runData![name];
      if (!runs) {
        problems.push(`"${name}" did not run${stopped}`);
        continue;
      }
      // n8n keeps one entry per run of the node; its test expects exactly one, holding the pinned items.
      const got = runs.map((r) => (r.data ? (r.data.main[0] ?? []).map((it) => ({ json: plain(it.json) })) : null));
      const want = [items.map((it) => ({ json: plain(it.json !== undefined ? it.json : it) }))];
      const d = firstDifference(want, got, `"${name}"`);
      if (d) problems.push(d + stopped);
    }
    return problems.length ? { file: path, status: "fail", detail: problems.join("; ") } : { file: path, status: "pass", detail: "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const outcomes: Outcome[] = [];
for (const path of FILES) {
  try {
    outcomes.push(await runOne(path));
  } catch (e) {
    outcomes.push({ file: path, status: "fail", detail: `threw: ${(e as Error).message}` });
  }
}

const family = (f: string) => f.split("/test/")[0].replace(/^Transform\//, "").replace(/\/V\d$/, "");
const families = [...new Set(outcomes.map((o) => family(o.file)))];
const count = (list: Outcome[], s: Outcome["status"]) => list.filter((o) => o.status === s).length;
const inScope = outcomes.filter((o) => o.status === "pass" || o.status === "fail");
const passed = count(outcomes, "pass");
const cell = (s: string) => s.replace(/\|/g, "\\|");

const report = [
  "# n8n's node-test workflows, run on n8n2code",
  "",
  `n8n's own test workflows for the nodes n8n2code translates, at commit [${N8N_COMMIT.slice(0, 12)}](https://github.com/n8n-io/n8n/tree/${N8N_COMMIT}/${BASE}). Each was compiled by n8n2code and run; every node with pinned output had to run once and give exactly those items, as n8n's own test harness requires. Left out: HTTP Request's workflows (their replies are mocked in n8n's test code) and Summarize's (not translated).`,
  "",
  `**${passed} of ${inScope.length} pass.** ${count(outcomes, "not translated")} more use a node version or setting n8n2code doesn't translate (listed below), and ${count(outcomes, "no pins")} hold no expected output.`,
  "",
  "| Node | Workflows | Pass | Fail | Not translated |",
  "| --- | ---: | ---: | ---: | ---: |",
  ...families.map((f) => {
    const list = outcomes.filter((o) => family(o.file) === f && o.status !== "no pins");
    return `| ${f} | ${list.length} | ${count(list, "pass")} | ${count(list, "fail")} | ${count(list, "not translated")} |`;
  }),
  "",
  ...(count(outcomes, "fail") ? ["## Failing workflows", "", "| Workflow | First difference |", "| --- | --- |", ...outcomes.filter((o) => o.status === "fail").map((o) => `| \`${o.file}\` | ${cell(o.detail)} |`), ""] : []),
  "## Not run",
  "",
  "| Workflow | Why |",
  "| --- | --- |",
  ...outcomes.filter((o) => o.status === "not translated" || o.status === "no pins").map((o) => `| \`${o.file}\` | ${cell(o.detail)} |`),
  "",
].join("\n");

const out = flag("--out");
if (out) {
  writeFileSync(out, report);
  console.log(`Wrote ${out}`);
} else {
  console.log(report);
}
console.log(`${passed} of ${inScope.length} of n8n's test workflows pass (${count(outcomes, "not translated")} use something not translated, ${count(outcomes, "no pins")} hold no expected output)`);
