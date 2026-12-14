// Checks a compiled workflow against what n8n really did.
//
// A recording is an n8n execution with its data (the API's GET /executions/{id}?includeData=true,
// or the execution row's data column, which n8n stores in the "flatted" format). Nodes that reach
// outside the workflow (triggers, HTTP calls, untranslated nodes) are replayed from it; every
// other node runs here, and its output is compared with n8n's, item by item, together with the
// item lineage (pairedItem) that $('Node').item depends on, and the order the nodes ran in.

import type { Item, Json, PairedItem, RunData, TaskData } from "./core.ts";
import { type RunResult, type Workflow, WorkflowError } from "./engine.ts";

export interface Recording {
  runData: RunData;
  executionId?: string;
  mode?: string;
  startNode: string | null;
}

/** Reads n8n's "flatted" text: a JSON array whose first entry is the root; strings inside objects are indexes into the array. */
export function parseFlatted(text: string): unknown {
  const table = JSON.parse(text) as unknown[];
  const built = new Map<number, unknown>();
  const at = (index: number): unknown => {
    if (built.has(index)) return built.get(index);
    const entry = table[index];
    if (entry === null || typeof entry !== "object") {
      built.set(index, entry);
      return entry;
    }
    const out: Record<string, unknown> | unknown[] = Array.isArray(entry) ? [] : {};
    built.set(index, out);
    for (const [k, v] of Object.entries(entry)) (out as Record<string, unknown>)[k] = typeof v === "string" ? at(Number(v)) : v;
    return out;
  };
  return at(0);
}

function isFlatted(text: string): boolean {
  return /^\s*\[\s*\{/.test(text) && /"\d+"/.test(text.slice(0, 200));
}

export function readRecording(value: unknown): Recording {
  let v = value;
  if (typeof v === "string") v = isFlatted(v) ? parseFlatted(v) : JSON.parse(v);
  if (Array.isArray(v) && v.length === 1) v = v[0];
  const top = (v ?? {}) as Json;
  let data = (top.data ?? top) as Json | string;
  if (typeof data === "string") data = (isFlatted(data) ? parseFlatted(data) : JSON.parse(data)) as Json;
  const result = ((data as Json).resultData ?? data) as Json;
  const runData = result.runData as RunData | undefined;
  if (!runData || typeof runData !== "object") {
    throw new Error("The recording has no node data: export the execution with its data (the API's includeData=true)");
  }
  const startNode = Object.entries(runData).find(([, runs]) => {
    const src = runs?.[0]?.source;
    return !src || src.length === 0 || src.every((s) => s === null);
  })?.[0] ?? null;
  return { runData, executionId: top.id !== undefined ? String(top.id) : undefined, mode: typeof top.mode === "string" ? top.mode : undefined, startNode };
}

// ---------------------------------------------------------------------------------------------
// Comparing

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

interface Diff {
  path: string;
  expected: unknown;
  actual: unknown;
}

function show(v: unknown): string {
  const s = v === undefined ? "(missing)" : JSON.stringify(v);
  return s.length > 80 ? s.slice(0, 77) + "..." : s;
}

/** Deep comparison. Two timestamps within `slackMs` of each other count as equal (n8n reads the clock while a node runs). */
function compare(expected: unknown, actual: unknown, path: string, slackMs: number, out: Diff[], timed: { n: number }): void {
  if (out.length >= 5) return;
  if (Object.is(expected, actual)) return;
  if (typeof expected === "string" && typeof actual === "string" && ISO.test(expected) && ISO.test(actual)) {
    const a = Date.parse(expected);
    const b = Date.parse(actual);
    if (!Number.isNaN(a) && Math.abs(a - b) <= slackMs) {
      timed.n++;
      return;
    }
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) out.push({ path: `${path}.length`, expected: expected.length, actual: actual.length });
    for (let i = 0; i < Math.min(expected.length, actual.length); i++) compare(expected[i], actual[i], `${path}[${i}]`, slackMs, out, timed);
    return;
  }
  if (expected && actual && typeof expected === "object" && typeof actual === "object" && !Array.isArray(expected) && !Array.isArray(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const k of keys) compare((expected as Json)[k], (actual as Json)[k], `${path}.${k}`, slackMs, out, timed);
    return;
  }
  out.push({ path, expected, actual });
}

function lineage(p: Item["pairedItem"]): string {
  if (p === undefined || p === null) return "";
  const list = (typeof p === "number" ? [{ item: p }] : Array.isArray(p) ? p : [p]) as PairedItem[];
  return list.map((x) => `${x.item}/${x.input ?? 0}`).join(",");
}

function outputs(task: TaskData | undefined): Item[][] {
  const main = (task?.data?.main ?? []).map((o) => o ?? []);
  while (main.length && !main[main.length - 1].length) main.pop();
  return main;
}

export interface ParityResult {
  failures: string[];
  /** Node runs that ran here and matched. */
  matched: number;
  /** Node runs taken from the recording (triggers, HTTP calls, untranslated nodes). */
  replayed: number;
  /** Timestamps that differed by less than the node's run time. */
  timestamps: number;
  text: string;
}

export interface ParityOptions {
  /** Extra time allowed between timestamps, on top of the node's recorded run time (default 2000 ms). */
  slackMs?: number;
  env?: Record<string, string | undefined>;
}

export async function checkParity(wf: Workflow, recordingJson: unknown, options: ParityOptions = {}): Promise<ParityResult> {
  const rec = readRecording(recordingJson);
  const start = rec.startNode ?? [...wf.nodes.keys()][0];
  const replayedRuns = new Set<string>();
  const extra: string[] = [];
  const replay = (node: string, runIndex: number): Item[][] | undefined => {
    const def = wf.nodes.get(node);
    if (!def?.external) return undefined;
    const task = rec.runData[node]?.[runIndex];
    replayedRuns.add(`${node}#${runIndex}`);
    if (!task) {
      extra.push(`"${node}" ran ${runIndex + 1} times here; n8n ran it ${rec.runData[node]?.length ?? 0} times`);
      return [];
    }
    if (task.error) throw new Error(String((task.error as { message?: string }).message ?? "failed in n8n"));
    return (task.data?.main ?? []).map((o) => (o ?? []).map((it) => ({ ...it })));
  };
  const now = (node: string, runIndex: number) => rec.runData[node]?.[runIndex]?.startTime;

  let result: RunResult;
  let runError: string | undefined;
  try {
    result = await wf.run(start, [], { replay, now, executionId: rec.executionId, mode: rec.mode === "manual" ? "manual" : "trigger", env: options.env });
  } catch (e) {
    if (!(e instanceof WorkflowError)) throw e;
    result = e.result;
    runError = e.message;
  }

  const failures: string[] = [...extra];
  const lines: string[] = [];
  let matched = 0;
  let timestamps = 0;
  for (const [name, runs] of Object.entries(rec.runData)) {
    const mine = result.runData[name] ?? [];
    for (let k = 0; k < runs.length; k++) {
      const label = runs.length > 1 ? `"${name}" (run ${k + 1})` : `"${name}"`;
      const expected = runs[k];
      const actual = mine[k];
      if (!actual) {
        failures.push(`${label} did not run here`);
        continue;
      }
      if (replayedRuns.has(`${name}#${k}`)) {
        lines.push(`  replayed  ${label}`);
        continue;
      }
      if (expected.error || actual.error) {
        if (expected.error && actual.error) {
          matched++;
          lines.push(`  ok        ${label} failed in both: ${actual.error.message}`);
        } else if (expected.error) {
          failures.push(`${label} failed in n8n (${String((expected.error as { message?: string }).message)}) but not here`);
        } else {
          failures.push(`${label} failed here: ${actual.error!.message}`);
        }
        continue;
      }
      const want = outputs(expected);
      const got = outputs(actual).map((o) => o.map((it) => ({ ...it, json: JSON.parse(JSON.stringify(it.json ?? {})) as Json })));
      const problems: string[] = [];
      if (want.length !== got.length) problems.push(`has ${got.length} non-empty outputs, n8n had ${want.length}`);
      const slack = (expected.executionTime ?? 0) + (options.slackMs ?? 2000);
      const timed = { n: 0 };
      for (let o = 0; o < Math.min(want.length, got.length); o++) {
        if (want[o].length !== got[o].length) {
          problems.push(`output ${o} has ${got[o].length} items, n8n had ${want[o].length}`);
          continue;
        }
        for (let i = 0; i < want[o].length && problems.length < 5; i++) {
          const diffs: Diff[] = [];
          compare(want[o][i].json, got[o][i].json, "json", slack, diffs, timed);
          for (const d of diffs) problems.push(`output ${o} item ${i} ${d.path}: n8n ${show(d.expected)}, here ${show(d.actual)}`);
          const a = lineage(want[o][i].pairedItem);
          const b = lineage(got[o][i].pairedItem);
          if (a && a !== b) problems.push(`output ${o} item ${i} comes from input item ${b || "(none)"}, in n8n from ${a}`);
        }
      }
      timestamps += timed.n;
      if (problems.length) failures.push(`${label}: ${problems.join("; ")}`);
      else {
        matched++;
        const counts = got.map((o) => o.length);
        const one = counts.length === 1 && counts[0] === 1;
        lines.push(`  ok        ${label}: ${counts.join(" + ") || 0} item${one ? "" : "s"}`);
      }
    }
    if (mine.length > runs.length) failures.push(`"${name}" ran ${mine.length} times here, ${runs.length} in n8n`);
  }
  for (const name of Object.keys(result.runData)) {
    if (!Object.hasOwn(rec.runData, name)) failures.push(`"${name}" ran here but not in n8n`);
  }
  const order = (data: RunData) => Object.keys(data).join(" > ");
  if (order(rec.runData) !== order(result.runData) && failures.length === 0) {
    failures.push(`nodes ran in a different order. n8n: ${order(rec.runData)}. Here: ${order(result.runData)}`);
  }
  if (runError && !failures.length) failures.push(`the run stopped: ${runError}`);

  const replayed = replayedRuns.size - extra.length;
  const head = `Parity with the recorded execution${rec.executionId ? ` ${rec.executionId}` : ""}: ${matched} node runs match, ${replayed} replayed, ${failures.length} problem${failures.length === 1 ? "" : "s"}` +
    (timestamps ? ` (${timestamps} timestamp${timestamps === 1 ? "" : "s"} within the node's run time)` : "");
  const text = [head, ...lines, ...failures.map((f) => `  FAIL      ${f}`)].join("\n");
  return { failures, matched, replayed, timestamps, text };
}

/**
 * n8n's own node tests keep each node's expected output in the workflow's pinData. This runs the
 * workflow from `start` and compares the first output of every pinned node with its pin.
 */
export async function checkPinData(wf: Workflow, start: string, pinData: Record<string, Array<{ json: Json }>>, items: Item[] = [{ json: {} }]): Promise<ParityResult> {
  let result: RunResult;
  let runError: string | undefined;
  try {
    result = await wf.run(start, items, { now: Date.UTC(2024, 0, 1) });
  } catch (e) {
    if (!(e instanceof WorkflowError)) throw e;
    result = e.result;
    runError = e.message;
  }
  const failures: string[] = [];
  let matched = 0;
  for (const [name, pinned] of Object.entries(pinData)) {
    const task = result.runData[name]?.at(-1);
    if (!task) {
      failures.push(`"${name}" did not run${runError ? ` (${runError})` : ""}`);
      continue;
    }
    const got = (task.data.main[0] ?? []).map((it) => JSON.parse(JSON.stringify(it.json ?? {})));
    const diffs: Diff[] = [];
    compare(pinned.map((p) => p.json), got, "items", 0, diffs, { n: 0 });
    if (diffs.length) failures.push(`"${name}": ${diffs.map((d) => `${d.path}: expected ${show(d.expected)}, got ${show(d.actual)}`).join("; ")}`);
    else matched++;
  }
  const text = [`${matched} of ${Object.keys(pinData).length} pinned nodes match`, ...failures.map((f) => `  FAIL ${f}`)].join("\n");
  return { failures, matched, replayed: 0, timestamps: 0, text };
}
