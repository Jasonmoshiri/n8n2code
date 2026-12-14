// The engine runs nodes in the order n8n's "v1" execution order does, with n8n's item rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Workflow, WorkflowError, n } from "../src/runtime/index.ts";
import type { Item, NodeFn, NodeMeta } from "../src/runtime/index.ts";

const at = (x: number, y: number, more: Partial<NodeMeta> = {}): NodeMeta => ({ type: "test", version: 1, position: [x, y], ...more });
const items = (...json: Record<string, unknown>[]): Item[] => json.map((j) => ({ json: j }));
const out = (r: { runData: Record<string, Array<{ data: { main: Item[][] } }>> }, node: string, run = 0, output = 0) =>
  r.runData[node][run].data.main[output].map((i) => i.json);
const tag = (name: string): NodeFn => (input) => [(input[0] ?? []).map((i) => ({ json: { ...i.json, seen: [...((i.json.seen as string[]) ?? []), name] } }))];

test("children run depth first, the one highest on the canvas first", async () => {
  const wf = new Workflow({ name: "order" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Low", at(200, 300), tag("Low"));
  wf.node("High", at(200, 100), tag("High"));
  wf.node("After high", at(400, 100), tag("After high"));
  wf.wire({ Start: [["Low", "High"]], High: [["After high"]] });
  const r = await wf.run("Start", items({}));
  assert.deepEqual(Object.keys(r.runData), ["Start", "High", "After high", "Low"]);
});

test("a node with two inputs waits for both, then runs once", async () => {
  const wf = new Workflow({ name: "merge" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("A", at(200, 0), (input) => [(input[0] ?? []).map(() => ({ json: { from: "A" } }))]);
  wf.node("B", at(200, 200), (input) => [(input[0] ?? []).map(() => ({ json: { from: "B" } }))]);
  wf.node("Join", at(400, 100, { requiredInputs: 1 }), n.merge({ mode: "append" }));
  wf.wire({ Start: [["A", "B"]], A: [["Join"]], B: [[["Join", 1]]] });
  const r = await wf.run("Start", items({}));
  assert.equal(r.runData.Join.length, 1);
  assert.deepEqual(out(r, "Join"), [{ from: "A" }, { from: "B" }]);
});

test("a branch without items stops; a waiting Merge still runs with the input it has", async () => {
  const wf = new Workflow({ name: "branch" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Big?", at(200, 0), n.ifNode(({ $json }) => ({ combinator: "and", options: { typeValidation: "strict", caseSensitive: true, version: 2 }, conditions: [{ op: "number:gt", left: $json.total, right: 100 }] })));
  wf.node("Yes", at(400, 0), tag("Yes"));
  wf.node("No", at(400, 200), tag("No"));
  wf.node("Join", at(600, 100, { requiredInputs: 1 }), n.merge({ mode: "append" }));
  wf.wire({ Start: [["Big?"]], "Big?": [["Yes"], ["No"]], Yes: [["Join"]], No: [[["Join", 1]]] });
  const r = await wf.run("Start", items({ total: 30 }));
  assert.equal(r.runData.Yes, undefined);
  assert.deepEqual(out(r, "Join"), [{ total: 30, seen: ["No"] }]);
});

test("$('Node').item walks paired items back through other nodes", async () => {
  const wf = new Workflow({ name: "paired" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Rename", at(200, 0), n.set({ version: 3.4, include: "none" }, ({ $json }) => [["label", "string", `#${$json.id}`]]));
  wf.node("Shuffle", at(400, 0), n.code("all", ({ items: list }) => [...list].reverse()));
  wf.node("Look back", at(600, 0), n.set({ version: 3.4, include: "all" }, ({ $ }) => [["id", "number", $("Start").item.json.id]]));
  wf.wire({ Start: [["Rename"]], Rename: [["Shuffle"]], Shuffle: [["Look back"]] });
  const r = await wf.run("Start", items({ id: 1 }, { id: 2 }));
  // The Code node returned the items it was given, so they keep their lineage after the reverse.
  assert.deepEqual(out(r, "Look back"), [{ label: "#2", id: 2 }, { label: "#1", id: 1 }]);
});

test("Loop Over Items sends batches round the loop, then everything to done", async () => {
  const wf = new Workflow({ name: "loop" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Loop", at(200, 0), n.loopOverItems(() => 2));
  wf.node("Work", at(400, 100), tag("Work"));
  wf.node("Done", at(400, -100), tag("Done"));
  wf.wire({ Start: [["Loop"]], Loop: [["Done"], ["Work"]], Work: [["Loop"]] });
  const r = await wf.run("Start", items({ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }));
  assert.equal(r.runData.Work.length, 3);
  assert.equal(r.runData.Loop.length, 4);
  assert.deepEqual(out(r, "Done").map((j) => j.n), [1, 2, 3, 4, 5]);
});

test("alwaysOutputData gives one empty item when a node outputs nothing", async () => {
  const wf = new Workflow({ name: "always" });
  wf.node("Start", at(0, 0), n.trigger());
  const keepNone = n.filter(() => ({ combinator: "and", options: { version: 2 }, conditions: [{ op: "boolean:true", left: false, singleValue: true }] }));
  wf.node("Filter", at(200, 0, { type: "n8n-nodes-base.filter", alwaysOutputData: true }), keepNone);
  wf.node("Next", at(400, 0), tag("Next"));
  wf.wire({ Start: [["Filter"]], Filter: [["Next"]] });
  const r = await wf.run("Start", items({ a: 1 }));
  // The Filter's discarded items are not a declared output, so they don't count as output.
  assert.deepEqual(out(r, "Next"), [{ seen: ["Next"] }]);
});

test("executeOnce runs a node on the first item only", async () => {
  const wf = new Workflow({ name: "once" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Once", at(200, 0, { executeOnce: true }), tag("Once"));
  wf.wire({ Start: [["Once"]] });
  const r = await wf.run("Start", items({ i: 1 }, { i: 2 }));
  assert.deepEqual(out(r, "Once"), [{ i: 1, seen: ["Once"] }]);
});

test("a disabled node passes its input through", async () => {
  const wf = new Workflow({ name: "disabled" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Off", at(200, 0, { disabled: true }), () => { throw new Error("should not run"); });
  wf.wire({ Start: [["Off"]] });
  const r = await wf.run("Start", items({ x: 1 }));
  assert.deepEqual(out(r, "Off"), [{ x: 1 }]);
});

test("a node that fails stops the run with the node's name and the data so far", async () => {
  const wf = new Workflow({ name: "fail" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Broken", at(200, 0), () => { throw new Error("no route to host"); });
  wf.wire({ Start: [["Broken"]] });
  await assert.rejects(wf.run("Start", items({})), (e: unknown) => {
    assert.ok(e instanceof WorkflowError);
    assert.equal(e.message, "Broken: no route to host");
    assert.deepEqual(Object.keys(e.result.runData), ["Start", "Broken"]);
    return true;
  });
});

test("with 'continue', a failing node records the error and passes its input on", async () => {
  const wf = new Workflow({ name: "continue" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Broken", at(200, 0, { onError: "continueRegularOutput" }), () => { throw new Error("timeout"); });
  wf.node("Next", at(400, 0), tag("Next"));
  wf.wire({ Start: [["Broken"]], Broken: [["Next"]] });
  const r = await wf.run("Start", items({ x: 1 }));
  assert.deepEqual(r.runData.Broken[0].error, { message: "timeout" });
  assert.deepEqual(out(r, "Next"), [{ x: 1, seen: ["Next"] }]);
});

test("a Code node with 'continue' turns each failed item into an error item", async () => {
  const wf = new Workflow({ name: "code-continue" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Code", at(200, 0, { onError: "continueRegularOutput" }), n.code("each", ({ $json }) => {
    if ($json.n === 2) throw new Error("bad item");
    return { n: $json.n };
  }));
  wf.wire({ Start: [["Code"]] });
  const r = await wf.run("Start", items({ n: 1 }, { n: 2 }, { n: 3 }));
  assert.deepEqual(out(r, "Code"), [{ n: 1 }, { error: "bad item" }, { n: 3 }]);
});

test("'continue using error output' moves failed items to an extra output with their input fields", async () => {
  const wf = new Workflow({ name: "error-output" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Code", at(200, 0, { onError: "continueErrorOutput" }), n.code("each", ({ $json }) => {
    if ($json.n === 2) throw new Error("bad item");
    return { n: $json.n, ok: true };
  }));
  wf.node("Good", at(400, 0), tag("Good"));
  wf.node("Bad", at(400, 200), tag("Bad"));
  wf.wire({ Start: [["Code"]], Code: [["Good"], ["Bad"]] });
  const r = await wf.run("Start", items({ n: 1 }, { n: 2 }, { n: 3 }));
  assert.deepEqual(out(r, "Good").map((j) => j.n), [1, 3]);
  assert.deepEqual(out(r, "Bad"), [{ n: 2, error: "bad item", seen: ["Bad"] }]);
});

test("retries a failing node before giving up", async () => {
  let calls = 0;
  const wf = new Workflow({ name: "retry" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Flaky", at(200, 0, { retryOnFail: true, maxTries: 3, waitBetweenTries: 0 }), (input) => {
    if (++calls < 3) throw new Error("try again");
    return [input[0]];
  });
  wf.wire({ Start: [["Flaky"]] });
  await wf.run("Start", items({}));
  assert.equal(calls, 3);
});

test("expressions see $now, $runIndex and $execution as set by the run options", async () => {
  const wf = new Workflow({ name: "vars", timezone: "UTC" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Stamp", at(200, 0), n.set({ version: 3.4, include: "none" }, ({ $now, $execution, $runIndex }) => [
    ["at", "string", $now.toISO()],
    ["exec", "string", $execution.id],
    ["run", "number", $runIndex],
  ]));
  wf.wire({ Start: [["Stamp"]] });
  const r = await wf.run("Start", items({}), { now: Date.UTC(2026, 2, 14, 9, 30), executionId: "77" });
  assert.deepEqual(out(r, "Stamp"), [{ at: "2026-03-14T09:30:00.000Z", exec: "77", run: 0 }]);
});

test("stops a workflow that loops forever", async () => {
  const wf = new Workflow({ name: "forever" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Again", at(200, 0), (input) => [input[0]]);
  wf.wire({ Start: [["Again"]], Again: [["Again"]] });
  await assert.rejects(wf.run("Start", items({}), { maxNodeRuns: 50 }), /Stopped after 50 node runs/);
});

test("a Code node's result is checked the way n8n checks it", async () => {
  const run = async (mode: "all" | "each", result: unknown) => {
    const wf = new Workflow({ name: "code-result" });
    wf.node("Start", at(0, 0), n.trigger());
    wf.node("Code", at(200, 0), n.code(mode, () => result));
    wf.wire({ Start: [["Code"]] });
    return out(await wf.run("Start", items({ a: 1 })), "Code");
  };
  // Run Once for All Items: n8n-core's normalizeItems, then the Code node's own checks.
  assert.deepEqual(await run("all", [{ a: 1 }, { b: 2 }]), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(await run("all", { json: { a: 1 } }), [{ a: 1 }]);
  assert.deepEqual(await run("all", { a: 1 }), [{ a: 1 }]);
  assert.deepEqual(await run("all", null), []);
  await assert.rejects(run("all", undefined), /Code doesn't return items properly/);
  await assert.rejects(run("all", { json: "test" }), /A 'json' property isn't an object \[item 0\]/);
  await assert.rejects(run("all", [{ json: {} }, { a: 1 }]), /Unknown top-level item key: a \[item 1\]/);
  await assert.rejects(run("all", [{ json: {}, a: 1 }]), /Invalid output format \[item 0\]/);
  // Run Once for Each Item: the task runner takes `json` when there is one; it must be an object.
  assert.deepEqual(await run("each", { json: { b: 2 } }), [{ b: 2 }]);
  assert.deepEqual(await run("each", undefined), []);
  await assert.rejects(run("each", [{ a: 1 }]), /A 'json' property isn't an object \[item 0\]/);
});

test("with 'continue using error output', a malformed Code result goes to the error output", async () => {
  // n8n's own test: nodes/Code/test/workflow.do_not_obfuscate_validation_error.json
  const wf = new Workflow({ name: "code-error-output" });
  wf.node("Start", at(0, 0), n.trigger());
  wf.node("Code", at(200, 0, { onError: "continueErrorOutput" }), n.code("all", () => ({ json: "test" })));
  wf.node("Good", at(400, 0), tag("Good"));
  wf.node("Bad", at(400, 200), n.noOp());
  wf.wire({ Start: [["Code"]], Code: [["Good"], ["Bad"]] });
  const r = await wf.run("Start", items({}));
  assert.equal(r.runData.Good, undefined);
  assert.deepEqual(out(r, "Bad"), [{ error: "A 'json' property isn't an object [item 0]" }]);
});
