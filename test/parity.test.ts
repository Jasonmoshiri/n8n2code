// Parity checks: a compiled workflow replayed against a recorded n8n execution.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlatted, readRecording } from "../src/runtime/parity.ts";
import { compileExample, load, readExample, writeFiles } from "./helpers.ts";
import type { Workflow } from "../src/runtime/index.ts";
import type { checkParity as CheckParity } from "../src/runtime/parity.ts";

type Compiled = { wf: Workflow };
type Parity = { checkParity: typeof CheckParity };
type Recording = { data: { resultData: { runData: Record<string, Array<{ data: { main: Array<Array<{ json: Record<string, unknown> }>> } }>> } } };

async function check(example: string, edit?: (rec: Recording) => void) {
  const { dir, remove } = writeFiles(compileExample(example, false).files);
  try {
    const { wf } = await load<Compiled>(dir, "workflow.ts");
    const { checkParity } = await load<Parity>(dir, "runtime/parity.ts");
    const rec = JSON.parse(readExample(example, "recording.json")) as Recording;
    edit?.(rec);
    return await checkParity(wf, rec);
  } finally {
    remove();
  }
}

test("reads n8n's flatted storage format", () => {
  // n8n stores execution data with the flatted library: every string is a reference to a slot.
  const text = '[{"id":"1","data":"2"},"42",{"ok":true,"list":"3"},["4"],"x"]';
  assert.deepEqual(parseFlatted(text), { id: "42", data: { ok: true, list: ["x"] } });
});

test("reads a recording from the API shape, the stored shape or a bare resultData", () => {
  const runData = { Start: [{ startTime: 1, executionTime: 0, source: [], data: { main: [[{ json: {} }]] } }] };
  for (const shape of [
    { id: "9", mode: "manual", data: { resultData: { runData } } },
    { resultData: { runData } },
  ]) {
    const rec = readRecording(shape);
    assert.deepEqual(Object.keys(rec.runData), ["Start"]);
    assert.equal(rec.startNode, "Start");
  }
});

test("both examples match their recordings", async () => {
  for (const example of ["order-intake", "weekly-digest"]) {
    const r = await check(example);
    assert.deepEqual(r.failures, [], r.text);
    assert.ok(r.matched >= 4, r.text);
  }
});

test("a changed value in the recording is caught and named", async () => {
  const r = await check("weekly-digest", (rec) => {
    rec.data.resultData.runData["Top 3"][0].data.main[0][0].json.hoursOpen = 70;
  });
  assert.equal(r.failures.length, 1, r.text);
  assert.match(r.failures[0], /"Top 3": output 0 item 0 json\.hoursOpen: n8n 70, here 71/);
});

test("a different number of items is caught", async () => {
  const r = await check("weekly-digest", (rec) => {
    rec.data.resultData.runData["Closed this week"][0].data.main[0].pop();
  });
  assert.match(r.failures.join("\n"), /"Closed this week": output 0 has 4 items, n8n had 3/);
});

test("a different run order is caught", async () => {
  const r = await check("order-intake", (rec) => {
    const runData = rec.data.resultData.runData;
    const { Reply, ...rest } = runData;
    const reordered: typeof runData = {};
    for (const [k, v] of Object.entries(rest)) {
      if (k === "Join") reordered.Reply = Reply;
      reordered[k] = v;
    }
    rec.data.resultData.runData = reordered;
  });
  assert.match(r.failures.join("\n"), /nodes ran in a different order/);
});

test("a node n8n never ran is caught", async () => {
  const r = await check("order-intake", (rec) => {
    delete (rec.data.resultData.runData as Record<string, unknown>).Reply;
  });
  assert.match(r.failures.join("\n"), /"Reply" ran here but not in n8n/);
});
