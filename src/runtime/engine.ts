// Runs a compiled workflow the way n8n's engine does with the "v1" execution order
// (packages/core/src/execution-engine/workflow-execute.ts):
//
// - A node's children are queued in front of everything else (depth first). Among the children of
//   one node, the one highest on the canvas runs first, then the leftmost.
// - A node with several inputs (Merge) waits until every input has data. When nothing else is left
//   to run, a waiting node runs with the inputs it has, if its required inputs are met.
// - A node runs only when its parent's output has items.
// - executeOnce, alwaysOutputData, disabled nodes, retries and automatic item pairing follow n8n.
//
// Expressions see the same variables as in n8n: $json, $input, $('Node'), $node, $items, $now,
// $today, $workflow, $execution, $env, $vars, $itemIndex, $runIndex, $prevNode, $parameter.

import { DateTime, Duration, setDefaultZone } from "./datetime.ts";
import { $average, $if, $ifEmpty, $max, $min, $not, numberList, zip } from "./expr.ts";
import { ExpressionError, MissingSecretError, NodeError, NotPortedError } from "./core.ts";
import type { Item, Json, PairedItem, RunData, SourceData, TaskData } from "./core.ts";

export type NodeFn = (input: Item[][], ctx: NodeContext) => Item[][] | Promise<Item[][]>;

export interface NodeMeta {
  type: string;
  version: number;
  position: [number, number];
  disabled?: boolean;
  executeOnce?: boolean;
  alwaysOutputData?: boolean;
  onError?: "stopWorkflow" | "continueRegularOutput" | "continueErrorOutput";
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
  /** Inputs that must have data before a waiting node runs (n8n's requiredInputs). */
  requiredInputs?: number | number[];
  /** True for nodes that reach the outside world (HTTP calls, untranslated apps): parity tests replay them. */
  external?: boolean;
  /** The node's parameters as written in n8n, for $parameter and $('Node').params. */
  parameters?: Json;
}

export interface NodeDef extends NodeMeta {
  name: string;
  run: NodeFn;
}

export interface Connection {
  node: string;
  index: number;
}

export type Replay = (node: string, runIndex: number) => Item[][] | undefined;

export interface RunOptions {
  /** Recorded outputs to use instead of running a node (parity tests use this for external nodes). */
  replay?: Replay;
  /** Fixes $now (and $today): an instant in milliseconds, or one per node run (parity tests use each node's recorded start). */
  now?: number | ((node: string, runIndex: number) => number | undefined);
  /** Environment for $env and credentials; defaults to process.env. */
  env?: Record<string, string | undefined>;
  vars?: Record<string, unknown>;
  executionId?: string;
  mode?: "manual" | "trigger" | "webhook" | "test";
  /** Stop after this many node runs (guards against endless loops). */
  maxNodeRuns?: number;
}

export interface RunResult {
  runData: RunData;
  lastNodeExecuted?: string;
  /** Set by a "Respond to Webhook" node. */
  response?: { status: number; headers: Record<string, string>; body: unknown };
  error?: NodeError;
}

export class WorkflowError extends Error {
  readonly result: RunResult;
  constructor(error: NodeError, result: RunResult) {
    super(`${error.node}: ${error.message}`);
    this.name = "WorkflowError";
    this.result = result;
    this.cause = error;
  }
}

interface StackEntry {
  node: string;
  input: Item[][];
  source: Array<SourceData | null>;
}

interface Waiting {
  main: Array<Item[] | null>;
  source: Array<SourceData | null>;
}

/**
 * Item data as expressions see it. n8n doesn't type item data, so compiled expressions read it as
 * `any`, the same way, and an editor doesn't flag every field access.
 */
export type Data = Record<string, any>;
export interface DataItem {
  json: Data;
  binary?: Data;
  pairedItem?: Item["pairedItem"];
}

/** The variables an expression or Code node sees for one item. */
export interface Vars {
  $json: Data;
  $binary: Data;
  $input: InputProxy;
  $: (name: string) => NodeProxy;
  $node: Record<string, LegacyNodeProxy>;
  $items: (name?: string, outputIndex?: number, runIndex?: number) => DataItem[];
  $now: DateTime;
  $today: DateTime;
  $itemIndex: number;
  $runIndex: number;
  $workflow: { id: string; name: string; active: boolean };
  $execution: { id: string; mode: string; resumeUrl: string };
  $env: Record<string, string | undefined>;
  $vars: Data;
  $prevNode: { name: string; outputIndex: number; runIndex: number };
  $parameter: Data;
  $position: number;
  $if: typeof $if;
  $min: typeof $min;
  $max: typeof $max;
  $not: typeof $not;
  $average: typeof $average;
  $ifEmpty: typeof $ifEmpty;
  numberList: typeof numberList;
  zip: typeof zip;
  /** A credential from the environment (n8n2code moves credentials and hard-coded keys there). */
  $secret: (name: string) => string;
  DateTime: typeof DateTime;
  Duration: typeof Duration;
}

export interface InputProxy {
  item: DataItem;
  all(branchIndex?: number, runIndex?: number): DataItem[];
  first(branchIndex?: number, runIndex?: number): DataItem | undefined;
  last(branchIndex?: number, runIndex?: number): DataItem | undefined;
  params: Data;
}

export interface NodeProxy {
  item: DataItem;
  itemMatching(index: number): DataItem;
  pairedItem(index?: number): DataItem;
  first(branchIndex?: number, runIndex?: number): DataItem | undefined;
  last(branchIndex?: number, runIndex?: number): DataItem | undefined;
  all(branchIndex?: number, runIndex?: number): DataItem[];
  isExecuted: boolean;
  params: Data;
}

export interface LegacyNodeProxy {
  json: Data;
  binary: Data;
  parameter: Data;
  runIndex: number;
}

export interface NodeContext {
  node: NodeDef;
  runIndex: number;
  input: Item[][];
  /** Where each input's items came from (n8n's getInputSourceData). */
  source: Array<SourceData | null>;
  /** Variables for item `itemIndex` of input `inputIndex`. */
  vars(itemIndex: number, inputIndex?: number): Vars;
  /** State kept by this node across its runs within one execution (Loop Over Items uses it). */
  state: Record<string, unknown>;
  env: Record<string, string | undefined>;
  timezone: string;
  respond(status: number, headers: Record<string, string>, body: unknown): void;
}

function normalizePaired(p: Item["pairedItem"]): PairedItem[] {
  if (p === undefined || p === null) return [];
  if (typeof p === "number") return [{ item: p }];
  return Array.isArray(p) ? p : [p];
}

export class Workflow {
  readonly name: string;
  readonly id: string;
  readonly timezone: string;
  readonly nodes = new Map<string, NodeDef>();
  /** connections[source][outputIndex] = destinations */
  readonly connections = new Map<string, Connection[][]>();

  constructor(opts: { name: string; id?: string; timezone?: string }) {
    this.name = opts.name;
    this.id = opts.id ?? "";
    this.timezone = opts.timezone ?? process.env.GENERIC_TIMEZONE ?? "America/New_York";
  }

  node(name: string, meta: NodeMeta, run: NodeFn): void {
    this.nodes.set(name, { name, ...meta, run });
  }

  /** Wires outputs to inputs: `{ "A": [["B"], ["C", ["D", 1]]] }` sends A's output 0 to B and output 1 to C and to input 1 of D. */
  wire(table: Record<string, Array<Array<string | [string, number]>>>): void {
    for (const [from, outputs] of Object.entries(table)) {
      this.connections.set(from, outputs.map((list) => list.map((d) => (typeof d === "string" ? { node: d, index: 0 } : { node: d[0], index: d[1] }))));
    }
  }

  /** Number of connected inputs of `name` (n8n: connectionsByDestinationNode[name].main.length). */
  inputCount(name: string): number {
    let n = 0;
    for (const outs of this.connections.values()) for (const list of outs) for (const c of list) if (c.node === name) n = Math.max(n, c.index + 1);
    return n;
  }

  parentsOf(name: string): string[] {
    const out: string[] = [];
    for (const [from, outs] of this.connections) if (outs.some((l) => l.some((c) => c.node === name))) out.push(from);
    return out;
  }

  /** All nodes upstream of `name` (n8n's getParentNodes with unlimited depth). */
  ancestorsOf(name: string): Set<string> {
    const seen = new Set<string>();
    const queue = [name];
    while (queue.length) {
      for (const p of this.parentsOf(queue.shift()!)) {
        if (!seen.has(p)) {
          seen.add(p);
          queue.push(p);
        }
      }
    }
    return seen;
  }

  async run(start: string, items: Item[], options: RunOptions = {}): Promise<RunResult> {
    return new Execution(this, options).run(start, items);
  }
}

class Execution {
  readonly wf: Workflow;
  readonly options: RunOptions;
  readonly runData: RunData = {};
  readonly stack: StackEntry[] = [];
  readonly waiting = new Map<string, Map<number, Waiting>>();
  readonly states = new Map<string, Record<string, unknown>>();
  readonly env: Record<string, string | undefined>;
  readonly executionId: string;
  response?: RunResult["response"];
  lastNode?: string;

  constructor(wf: Workflow, options: RunOptions) {
    this.wf = wf;
    this.options = options;
    this.env = options.env ?? process.env;
    this.executionId = options.executionId ?? String(Date.now());
    setDefaultZone(wf.timezone);
  }

  async run(start: string, items: Item[]): Promise<RunResult> {
    if (!this.wf.nodes.has(start)) throw new Error(`No node named "${start}"`);
    this.stack.push({ node: start, input: [items], source: [null] });
    const limit = this.options.maxNodeRuns ?? 10_000;
    let runs = 0;
    while (true) {
      if (!this.stack.length) this.addWaitingNodeToEmptyStack();
      const entry = this.stack.shift();
      if (!entry) break;
      if (++runs > limit) throw new Error(`Stopped after ${limit} node runs: the workflow may loop forever`);
      const def = this.wf.nodes.get(entry.node)!;
      const runIndex = this.runData[def.name]?.length ?? 0;
      const started = Date.now();
      let output: Item[][];
      try {
        output = await this.execute(def, entry, runIndex);
      } catch (e) {
        const error = e instanceof NodeError ? e : new NodeError(def.name, (e as Error).message ?? String(e));
        (this.runData[def.name] ??= []).push({ startTime: started, executionTime: Date.now() - started, source: entry.source, data: { main: [] }, error: { message: error.message } });
        this.lastNode = def.name;
        const result: RunResult = { runData: this.runData, lastNodeExecuted: def.name, response: this.response, error };
        throw new WorkflowError(error, result);
      }
      const task: TaskData = { startTime: started, executionTime: Date.now() - started, source: entry.source, data: { main: output } };
      if ((output as Item[][] & { replayed?: boolean }).replayed) task.replayed = true;
      const failed = (output as Item[][] & { failed?: string }).failed;
      if (failed !== undefined) task.error = { message: failed };
      (this.runData[def.name] ??= []).push(task);
      this.lastNode = def.name;
      this.queueChildren(def.name, output, runIndex);
    }
    return { runData: this.runData, lastNodeExecuted: this.lastNode, response: this.response };
  }

  private async execute(def: NodeDef, entry: StackEntry, runIndex: number): Promise<Item[][]> {
    const replayed = this.options.replay?.(def.name, runIndex);
    if (replayed) {
      const out = replayed.map((o) => o.map((it) => ({ ...it, json: structuredClone(it.json) })));
      return Object.assign(out, { replayed: true });
    }
    // n8n stamps each input item with its place in the parent's output before the node runs
    // (workflow-execute.ts addPairedItemLineage), so items passed through keep a correct lineage.
    let input = entry.input.map((list, inputIndex) =>
      list?.map((item, itemIndex) => ({ ...item, pairedItem: { item: itemIndex, input: inputIndex || undefined } })));
    if (def.disabled) return input[0] ? [input[0]] : [[]];
    if (def.executeOnce) input = input.map((list) => list && list.slice(0, 1));
    const ctx = this.context(def, entry, input, runIndex);
    const tries = def.retryOnFail ? Math.min(Math.max(def.maxTries ?? 3, 2), 5) : 1;
    const wait = def.retryOnFail ? Math.min(Math.max(def.waitBetweenTries ?? 1000, 0), 5000) : 0;
    let out: Item[][] | null = null;
    for (let attempt = 1; ; attempt++) {
      try {
        out = await def.run(input, ctx);
        break;
      } catch (e) {
        if (e instanceof NotPortedError) throw new NodeError(def.name, e.message);
        if (attempt < tries) {
          if (wait) await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        const message = (e as Error).message ?? String(e);
        // n8n (handleNodeExecutionError): the run keeps the error and the node's first input
        // passes through unchanged on output 0, for both "continue" settings.
        if (def.onError === "continueRegularOutput" || def.onError === "continueErrorOutput") {
          return Object.assign([input[0] ?? []], { failed: message });
        }
        throw new NodeError(def.name, message);
      }
    }
    let result = (out ?? []).map((o) => o ?? []);
    assignPairedItems(result, input);
    if (def.onError === "continueErrorOutput") routeErrorItems(def, result, input);
    if (def.alwaysOutputData && !result.slice(0, declaredOutputs(def, result)).some((o) => o.length)) {
      const paired: PairedItem[] = [];
      input.forEach((list, inputIndex) => list?.forEach((_, item) => paired.push({ item, input: inputIndex })));
      if (!result.length) result = [[]];
      result[0] = [{ json: {}, pairedItem: paired }];
    }
    return result;
  }

  private queueChildren(name: string, output: Item[][], runIndex: number): void {
    const outs = this.wf.connections.get(name) ?? [];
    const toAdd: Array<{ position: [number, number]; conn: Connection; outputIndex: number }> = [];
    outs.forEach((list, outputIndex) => {
      for (const conn of list) {
        if (!this.wf.nodes.has(conn.node)) throw new Error(`Destination node not found: ${conn.node}`);
        if (output[outputIndex] && output[outputIndex].length !== 0) {
          toAdd.push({ position: this.wf.nodes.get(conn.node)!.position ?? [0, 0], conn, outputIndex });
        }
      }
    });
    // n8n's own comparator: lower on the canvas first, then further right; the last one queued runs first.
    toAdd.sort((a, b) => {
      if (a.position[1] < b.position[1]) return 1;
      if (a.position[1] > b.position[1]) return -1;
      if (a.position[0] > b.position[0]) return -1;
      return 0;
    });
    for (const t of toAdd) this.addNodeToBeExecuted(t.conn, t.outputIndex, name, output, runIndex);
  }

  private addNodeToBeExecuted(conn: Connection, outputIndex: number, parent: string, output: Item[][], runIndex: number): void {
    const inputs = this.wf.inputCount(conn.node);
    const source: SourceData = { previousNode: parent, previousNodeOutput: outputIndex, previousNodeRun: runIndex };
    if (inputs <= 1) {
      this.stack.unshift({ node: conn.node, input: [output[outputIndex]], source: [source] });
      return;
    }
    let entries = this.waiting.get(conn.node);
    if (!entries) {
      entries = new Map();
      this.waiting.set(conn.node, entries);
    }
    let index: number | undefined;
    for (const [k, w] of entries) {
      if (!w.main[conn.index]) {
        index = k;
        break;
      }
    }
    if (index === undefined) {
      index = entries.size;
      while (entries.has(index)) index++;
      entries.set(index, { main: Array(inputs).fill(null), source: Array(inputs).fill(null) });
    }
    const w = entries.get(index)!;
    w.main[conn.index] = output[outputIndex];
    w.source[conn.index] = source;
    if (w.main.every((d) => d !== null)) {
      this.stack.unshift({ node: conn.node, input: w.main as Item[][], source: w.source });
      entries.delete(index);
      if (!entries.size) this.waiting.delete(conn.node);
    }
  }

  private addWaitingNodeToEmptyStack(): void {
    const names = [...this.waiting.keys()];
    for (const name of names) {
      const def = this.wf.nodes.get(name);
      if (!def) continue;
      const inputs = this.wf.inputCount(name);
      const req = def.requiredInputs;
      if ((Array.isArray(req) && req.length === inputs) || req === inputs) continue;
      const ancestors = this.wf.ancestorsOf(name);
      if (names.some((n) => ancestors.has(n))) continue;
      const entries = this.waiting.get(name)!;
      const first = Math.min(...entries.keys());
      const w = entries.get(first)!;
      const withData = w.main.map((d, i) => (d === null ? null : i)).filter((i): i is number => i !== null);
      if (Array.isArray(req) && req.some((r) => !withData.includes(r))) continue;
      if (typeof req === "number" && withData.length < req) continue;
      const main = w.main.map((d) => d ?? []);
      entries.delete(first);
      if (!entries.size) this.waiting.delete(name);
      if (main.some((d) => d.length)) {
        while (main.length < inputs) main.push([]);
        this.stack.push({ node: name, input: main, source: w.source });
        return;
      }
    }
  }

  private context(def: NodeDef, entry: StackEntry, input: Item[][], runIndex: number): NodeContext {
    let state = this.states.get(def.name);
    if (!state) {
      state = {};
      this.states.set(def.name, state);
    }
    return {
      node: def,
      runIndex,
      input,
      source: entry.source,
      state,
      env: this.env,
      timezone: this.wf.timezone,
      respond: (status, headers, body) => {
        this.response = { status, headers, body };
      },
      vars: (itemIndex: number, inputIndex = 0) => this.vars(def, entry, input, runIndex, itemIndex, inputIndex),
    };
  }

  private outputOf(name: string, branch: number, run?: number): Item[] {
    const runs = this.runData[name];
    if (!runs?.length) return [];
    const r = run === undefined || run === -1 ? runs.length - 1 : run;
    return runs[r]?.data.main[branch] ?? [];
  }

  /** The output index of `name` that feeds the current node, as n8n's getNodeConnectionIndexes finds it. */
  private branchTo(current: string, name: string): number {
    const outs = this.wf.connections.get(name) ?? [];
    for (let i = 0; i < outs.length; i++) if (outs[i].some((c) => c.node === current)) return i;
    // A further-up node: follow the path down to the current node.
    const queue: Array<[string, number]> = outs.flatMap((l, i) => l.map((c) => [c.node, i] as [string, number]));
    const seen = new Set<string>();
    while (queue.length) {
      const [n, first] = queue.shift()!;
      if (n === current) return first;
      if (seen.has(n)) continue;
      seen.add(n);
      for (const l of this.wf.connections.get(n) ?? []) for (const c of l) queue.push([c.node, first]);
    }
    return 0;
  }

  /** n8n's paired-item walk: from an item of the current node's input back to the item of `target` it came from. */
  private pairedItem(target: string, source: SourceData | null, paired: PairedItem, method: string): Item {
    const results: Array<{ ok: true; item: Item } | { ok: false; error: Error }> = [];
    const walk = (src: SourceData | null, p: PairedItem, before: string | undefined, depth: number): void => {
      try {
        if (depth > 500) throw new ExpressionError("Paired item ancestry is too deep");
        if (!src) throw new ExpressionError(`Can't get data for expression: no path back to node '${target}'`);
        const task = this.runData[src.previousNode]?.[src.previousNodeRun ?? 0];
        const output = task?.data.main[src.previousNodeOutput ?? 0] ?? [];
        const item = output[p.item];
        if (src.previousNode === target) {
          if (p.item >= output.length) throw new ExpressionError(`Paired item data for ${method} from node '${src.previousNode}' is unavailable`);
          results.push({ ok: true, item });
          return;
        }
        const nexts = normalizePaired(item?.pairedItem);
        if (!nexts.length) throw new ExpressionError(`Paired item data for ${method} from node '${src.previousNode}' is unavailable`);
        const sources = task?.source ?? [];
        let followed = 0;
        for (const n of nexts) {
          const inputIndex = n.input ?? 0;
          if (inputIndex >= sources.length) continue;
          followed++;
          walk(n.sourceOverwrite ?? sources[inputIndex], { ...n, input: inputIndex }, src.previousNode, depth + 1);
        }
        if (!followed) throw new Error(`Can't get data for expression: '${target}' is not on the branch of '${before ?? src.previousNode}'`);
      } catch (e) {
        results.push({ ok: false, error: e as Error });
      }
    };
    walk(source, paired, undefined, 0);
    const ok = results.filter((r): r is { ok: true; item: Item } => r.ok);
    if (!ok.length) throw (results[0] as { error: Error }).error;
    if (ok.some((r) => r.item !== ok[0].item)) throw new ExpressionError(`Multiple matching items for item [${paired.item}] of node '${target}'`);
    return ok[0].item;
  }

  private vars(def: NodeDef, entry: StackEntry, input: Item[][], runIndex: number, itemIndex: number, inputIndex: number): Vars {
    const exec = this;
    const items = input[inputIndex] ?? [];
    const current = items[itemIndex];
    const nodeProxy = (name: string): NodeProxy => {
      if (!exec.wf.nodes.has(name)) throw new ExpressionError(`Referenced node doesn't exist: '${name}'`);
      const executed = () => {
        if (!exec.runData[name]) throw new ExpressionError(`Node '${name}' hasn't been executed`);
      };
      const paired = (method: string, index?: number): Item => {
        executed();
        if (!exec.wf.ancestorsOf(def.name).has(name)) throw new ExpressionError(`No path back to node '${name}': connect it to '${def.name}'`);
        const i = index ?? itemIndex;
        const inItem = items[i];
        if (!inItem) throw new ExpressionError(`Can't get data for expression: item ${i} of '${def.name}' has no input`);
        const p = normalizePaired(inItem.pairedItem);
        if (!p.length) throw new ExpressionError(`Paired item data for ${method} from node '${def.name}' is unavailable`);
        const src = entry.source[p[0].input ?? 0] ?? entry.source[0];
        return exec.pairedItem(name, src, p[0], method);
      };
      return {
        get item() { return paired("item"); },
        itemMatching: (index: number) => {
          if (index === undefined) throw new ExpressionError("Missing item index for .itemMatching()");
          return paired("itemMatching", index);
        },
        pairedItem: (index?: number) => paired("pairedItem", index),
        first: (branch?: number, run?: number) => { executed(); return exec.outputOf(name, branch ?? exec.branchTo(def.name, name), run)[0]; },
        last: (branch?: number, run?: number) => { executed(); const o = exec.outputOf(name, branch ?? exec.branchTo(def.name, name), run); return o[o.length - 1]; },
        all: (branch?: number, run?: number) => { executed(); return exec.outputOf(name, branch ?? exec.branchTo(def.name, name), run); },
        get isExecuted() { return Object.hasOwn(exec.runData, name); },
        get params() { return exec.wf.nodes.get(name)?.parameters ?? {}; },
      };
    };
    const legacy = new Proxy({} as Record<string, LegacyNodeProxy>, {
      get(_t, name) {
        if (typeof name !== "string") return undefined;
        if (!exec.wf.nodes.has(name)) throw new ExpressionError(`Referenced node doesn't exist: '${name}'`);
        const data = () => {
          if (!exec.runData[name]) throw new ExpressionError(`Node '${name}' hasn't been executed`);
          const o = exec.outputOf(name, exec.branchTo(def.name, name));
          const it = o[itemIndex];
          if (!it) throw new ExpressionError(`No data found for item-index: "${itemIndex}"`);
          return it;
        };
        return {
          get json() { return data().json; },
          get binary() { return data().binary ?? {}; },
          get parameter() { return exec.wf.nodes.get(name)?.parameters ?? {}; },
          get runIndex() { return (exec.runData[name]?.length ?? 1) - 1; },
        };
      },
    });
    const now = () => {
      const fixed = typeof this.options.now === "function" ? this.options.now(def.name, runIndex) : this.options.now;
      return fixed !== undefined ? DateTime.fromMillis(fixed) : DateTime.now();
    };
    const prev = entry.source[inputIndex] ?? entry.source[0];
    return {
      get $json() {
        if (!current) throw new ExpressionError("No execution data available");
        return current.json;
      },
      get $binary() { return current?.binary ?? {}; },
      $input: {
        get item() {
          if (!current) throw new ExpressionError("No execution data available");
          return current;
        },
        all: (branch?: number) => input[branch ?? inputIndex] ?? [],
        first: (branch?: number) => (input[branch ?? inputIndex] ?? [])[0],
        last: (branch?: number) => { const l = input[branch ?? inputIndex] ?? []; return l[l.length - 1]; },
        get params() { return def.parameters ?? {}; },
      },
      $: nodeProxy,
      $node: legacy,
      $items: (name?: string, outputIndex?: number, run?: number) => (name ? exec.outputOf(name, outputIndex ?? 0, run) : items),
      get $now() { return now(); },
      get $today() { return now().set({ hour: 0, minute: 0, second: 0, millisecond: 0 }); },
      $itemIndex: itemIndex,
      $runIndex: runIndex,
      $workflow: { id: this.wf.id, name: this.wf.name, active: false },
      $execution: { id: this.executionId, mode: this.options.mode === "manual" ? "test" : "production", resumeUrl: "" },
      $env: this.env,
      $vars: this.options.vars ?? {},
      $prevNode: { name: prev?.previousNode ?? "", outputIndex: prev?.previousNodeOutput ?? 0, runIndex: prev?.previousNodeRun ?? 0 },
      $parameter: def.parameters ?? {},
      $position: itemIndex,
      $if, $min, $max, $not, $average, $ifEmpty, numberList, zip,
      $secret: (name: string) => {
        const value = this.env[name];
        if (value === undefined || value === "") throw new MissingSecretError(name);
        return value;
      },
      DateTime,
      Duration,
    };
  }
}

/** n8n's automatic pairing when a node leaves pairedItem out (workflow-execute.ts assignPairedItems). */
/**
 * Outputs the node type declares, not counting an error output. The Filter node returns its
 * discarded items in a second slot it does not declare, so they never count as output.
 */
function declaredOutputs(def: NodeDef, result: Item[][]): number {
  const own = def.type === "n8n-nodes-base.filter" ? 1 : Math.max(result.length, 1);
  return def.onError === "continueErrorOutput" ? own + 1 : own;
}

/**
 * "On error: continue (using error output)": items a node marked as failed move to the extra last
 * output, carrying the input item's fields (workflow-execute.ts handleNodeErrorOutput).
 */
function routeErrorItems(def: NodeDef, result: Item[][], input: Item[][]): void {
  const normal = declaredOutputs(def, result) - 1;
  const errors: Item[] = [];
  for (let o = 0; o < normal; o++) {
    const keep: Item[] = [];
    for (const item of result[o] ?? []) {
      const json = item.json ?? {};
      const failed = item.error ?? (json.error && Object.keys(json).every((k) => k === "error" || k === "message" || k === "details") ? json.error : undefined);
      if (!failed) {
        keep.push(item);
        continue;
      }
      const p = item.pairedItem && typeof item.pairedItem === "object" ? (Array.isArray(item.pairedItem) ? item.pairedItem[0] : item.pairedItem) : undefined;
      const from = p ? input[p.input ?? 0]?.[p.item] : undefined;
      errors.push(from ? { ...item, json: { ...structuredClone(from.json), ...json } } : item);
    }
    result[o] = keep;
  }
  result[normal] = errors;
}

export function assignPairedItems(output: Item[][], input: Item[][]): void {
  const single = input.length === 1 && input[0]?.length === 1;
  const same = output.length === 1 && input.length === 1 && input[0]?.length === output[0].length;
  const many = output.length === 1 && output[0]?.length === 1 && input.length === 1 && (input[0]?.length ?? 0) > 1;
  for (const list of output) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].pairedItem !== undefined) continue;
      if (single) list[i].pairedItem = { item: 0 };
      else if (same) list[i].pairedItem = { item: i };
      else if (many) list[i].pairedItem = { item: 0 };
      else return;
    }
  }
}
