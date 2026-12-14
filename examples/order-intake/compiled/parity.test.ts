// Replays recording.json (an n8n execution of this workflow) and compares every node's output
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
  for (const line of result.text.split("\n")) t.diagnostic(line);
  assert.equal(result.failures.length, 0, result.text);
});
