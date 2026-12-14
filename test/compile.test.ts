// The compiler end to end: n8n workflow JSON in, a folder that runs on its own out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileWorkflow } from "../src/compile.ts";
import type { N8nWorkflow } from "../src/compile.ts";
import { ROOT, compileExample, load, readExample, writeFiles } from "./helpers.ts";
import type { Workflow } from "../src/runtime/index.ts";

const CLI = fileURLToPath(new URL("bin/n8n2code.js", ROOT));
// NODE_TEST_CONTEXT is dropped so a nested "node --test" prints its normal report.
const { NODE_TEST_CONTEXT: _, ...env } = process.env;
const node = (args: string[], cwd?: string) => execFileSync(process.execPath, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// Made-up keys, built at run time so no key-shaped text sits in this repository.
const FAKE = {
  bearer: "demo" + "-bearer-" + "0123456789abcdef",
  openai: "sk-" + "proj-" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4",
  query: "q" + "key-" + "9f8e7d6c5b4a",
};

function workflow(nodes: N8nWorkflow["nodes"], connections: N8nWorkflow["connections"] = {}): N8nWorkflow {
  return { name: "Test", nodes, connections, settings: { executionOrder: "v1" } };
}
const manual = { id: "1", name: "Start", type: "n8n-nodes-base.manualTrigger", typeVersion: 1, position: [0, 0] as [number, number], parameters: {} };
const wire = (from: string, to: string) => ({ [from]: { main: [[{ node: to, type: "main", index: 0 }]] } });

test("writes a complete, self-contained folder", () => {
  const { files } = compileExample("order-intake");
  for (const f of ["workflow.ts", "code.js", "run.ts", "package.json", ".env.example", "REPORT.md", "recording.json", "parity.test.ts",
    "runtime/index.ts", "runtime/engine.ts", "runtime/nodes.ts", "runtime/expr.ts", "runtime/core.ts", "runtime/datetime.ts", "runtime/parity.ts"]) {
    assert.ok(f in files, `missing ${f}`);
  }
  const pkg = JSON.parse(files["package.json"]);
  assert.equal(pkg.dependencies, undefined, "the output has no dependencies");
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith(".ts") || path.endsWith(".js")) assert.doesNotMatch(text, /^import .* from "(?!\.{1,2}\/|node:)/m, `${path} imports a package`);
  }
});

test("Code node bodies are kept as written, in their own file", () => {
  const { files } = compileExample("order-intake");
  const original = JSON.parse(readExample("order-intake", "workflow.json")).nodes.find((n: { name: string }) => n.name === "Add coupon").parameters.jsCode;
  assert.ok(files["code.js"].includes(original.trim().split("\n")[0]));
  assert.match(files["workflow.ts"], /n\.code\("each", code\.addCoupon\)/);
});

test("the compiled example runs and answers the webhook", () => {
  const { dir, remove } = writeFiles(compileExample("order-intake").files);
  try {
    writeFileSync(join(dir, "input.json"), readExample("order-intake", "input.json"));
    const response = JSON.parse(node(["run.ts", "input.json"], dir));
    assert.deepEqual(response, { status: 201, headers: {}, body: { ok: true, orderId: "ord_7f3a9c", next: "coupon sent" } });
    assert.match(node(["--test"], dir), /pass 1/);
  } finally {
    remove();
  }
});

test("keys never reach the output; .env.example names each one", () => {
  const wf = workflow([
    manual,
    {
      id: "2", name: "Call API", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [200, 0],
      parameters: {
        url: "https://api.example.com/v1/things", sendHeaders: true, sendQuery: true,
        headerParameters: { parameters: [{ name: "Authorization", value: `Bearer ${FAKE.bearer}` }] },
        queryParameters: { parameters: [{ name: "api_key", value: FAKE.query }] },
      },
    },
    { id: "3", name: "Ask model", type: "n8n-nodes-base.code", typeVersion: 2, position: [400, 0], parameters: { jsCode: `const key = "${FAKE.openai}";\nreturn [{ json: { ok: !!key } }];` } },
  ], { ...wire("Start", "Call API"), ...wire("Call API", "Ask model") });
  const { files } = compileWorkflow(wf, { version: "test" });
  const all = Object.entries(files).filter(([p]) => !p.startsWith("runtime/")).map(([, t]) => t).join("\n");
  for (const value of Object.values(FAKE)) assert.ok(!all.includes(value), `a key leaked: ${value.slice(0, 8)}...`);
  assert.match(files["workflow.ts"], /text\("Bearer ", \$secret\("CALL_API_TOKEN"\)\)/);
  assert.match(files["workflow.ts"], /\$secret\("CALL_API_API_KEY"\)/);
  assert.match(files["code.js"], /\$secret\("OPENAI_API_KEY"\)/);
  for (const name of ["CALL_API_TOKEN", "CALL_API_API_KEY", "OPENAI_API_KEY"]) assert.match(files[".env.example"], new RegExp(`^${name}=$`, "m"));
});

test("a credential becomes environment variables named after it", () => {
  const { files } = compileExample("weekly-digest");
  assert.match(files["workflow.ts"], /auth: \{ type: "header", name: \$secret\("HELPDESK_TOKEN_HEADER_NAME"\), value: \$secret\("HELPDESK_TOKEN_HEADER_VALUE"\) \}/);
  assert.match(files[".env.example"], /n8n credential "Helpdesk token"/);
});

test("a missing key stops the run with a clear message", async () => {
  const { dir, remove } = writeFiles(compileExample("weekly-digest").files);
  try {
    const { wf } = await load<{ wf: Workflow }>(dir, "workflow.ts");
    await assert.rejects(wf.run("Fetch closed tickets", [{ json: {} }], { env: {} }), /HELPDESK_TOKEN_HEADER_NAME/);
  } finally {
    remove();
  }
});

test("a node n8n2code can't translate is listed, and fails loudly if it runs", async () => {
  const wf = workflow([
    manual,
    { id: "2", name: "Sheet", type: "n8n-nodes-base.googleSheets", typeVersion: 4, position: [200, 0], parameters: { operation: "append" } },
  ], wire("Start", "Sheet"));
  const result = compileWorkflow(wf, { version: "test" });
  assert.equal(result.nodes.find((n) => n.name === "Sheet")?.status, "stub");
  assert.match(result.files["REPORT.md"], /\| Sheet \| googleSheets v4 \| \*\*not translated\*\*/);
  const { dir, remove } = writeFiles(result.files);
  try {
    const { wf: compiled, start } = await load<{ wf: Workflow; start: string }>(dir, "workflow.ts");
    await assert.rejects(compiled.run(start, [{ json: {} }]), /Sheet: .*googleSheets/);
  } finally {
    remove();
  }
});

test("warns about the legacy execution order and skips sticky notes", () => {
  const wf: N8nWorkflow = {
    name: "Old",
    nodes: [manual, { id: "9", name: "Note", type: "n8n-nodes-base.stickyNote", typeVersion: 1, position: [0, 200], parameters: { content: "hi" } }],
    connections: {},
  };
  const result = compileWorkflow(wf, { version: "test" });
  assert.match(result.warnings.join(), /legacy \(v0\) execution order/);
  assert.equal(result.nodes.length, 1);
});

test("the committed example output is what the compiler writes today", () => {
  for (const example of ["order-intake", "weekly-digest"]) {
    const { files } = compileExample(example);
    for (const f of Object.keys(files).filter((p) => !p.startsWith("runtime/"))) {
      const committed = readFileSync(new URL(`examples/${example}/compiled/${f}`, ROOT), "utf8").replace(/n8n2code \d+(?:\.\d+)*/g, "n8n2code test");
      assert.equal(committed, files[f].replace(/n8n2code \d+(?:\.\d+)*/g, "n8n2code test"), `examples/${example}/compiled/${f} is out of date: run npm run examples`);
    }
  }
});

test("the command line compiles, checks and refuses to overwrite other folders", () => {
  const tmp = mkdtempSync(join(tmpdir(), "n8n2code-cli-"));
  try {
    const wfFile = fileURLToPath(new URL("examples/weekly-digest/workflow.json", ROOT));
    assert.match(node([CLI, "check", wfFile]), /9 of 9 nodes translated/);
    assert.match(node([CLI, "compile", wfFile, "-o", join(tmp, "out")]), /Wrote/);
    assert.match(readFileSync(join(tmp, "out", "workflow.ts"), "utf8"), /new Workflow\(\{ name: "Weekly support digest", timezone: "UTC" \}\)/);
    writeFileSync(join(tmp, "notes.txt"), "mine");
    assert.throws(() => node([CLI, "compile", wfFile, "-o", tmp]), /not empty/);
    assert.match(node([CLI, "--version"]), /^\d+\.\d+\.\d+/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Edit Fields 3.0-3.2: an Object field whose expression gives null or nothing is set to null", async () => {
  // n8n's own test: nodes/Set/test/Set.workflow.null_values.json. n8n reads the field as JSON text
  // only when its value isn't empty.
  const fields = (version: number) => ({
    id: "2", name: "Edit", type: "n8n-nodes-base.set", typeVersion: version, position: [200, 0] as [number, number],
    parameters: { fields: { values: [
      { name: "a", type: "objectValue", objectValue: "={{ null }}" },
      { name: "b", type: "objectValue", objectValue: "={{ undefined }}" },
      { name: "c", type: "objectValue", objectValue: '={ "n": {{ 1 + 1 }} }' },
    ] }, include: "none", options: {} },
  });
  const { dir, remove } = writeFiles(compileWorkflow(workflow([manual, fields(3.2)], wire("Start", "Edit")), { version: "test" }).files);
  try {
    const { wf, start } = await load<{ wf: Workflow; start: string }>(dir, "workflow.ts");
    const r = await wf.run(start, [{ json: {} }]);
    assert.deepEqual(r.runData.Edit[0].data.main[0].map((it) => it.json), [{ a: null, b: null, c: { n: 2 } }]);
  } finally {
    remove();
  }
});

test("n8n's test-only Test Data node becomes fixed items", async () => {
  const wf = workflow([
    manual,
    { id: "2", name: "Data", type: "n8n-nodes-testing.testData", typeVersion: 1, position: [200, 0], parameters: { data: '[{"id":1},{"id":2}]' } },
  ], wire("Start", "Data"));
  const result = compileWorkflow(wf, { version: "test" });
  assert.equal(result.nodes.find((n) => n.name === "Data")?.status, "translated");
  const { dir, remove } = writeFiles(result.files);
  try {
    const { wf: compiled, start } = await load<{ wf: Workflow; start: string }>(dir, "workflow.ts");
    const r = await compiled.run(start, [{ json: {} }]);
    assert.deepEqual(r.runData.Data[0].data.main[0].map((it) => it.json), [{ id: 1 }, { id: 2 }]);
  } finally {
    remove();
  }
});
