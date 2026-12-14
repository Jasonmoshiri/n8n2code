// The published package runs from dist/, JavaScript built from src/ by scripts/build.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readExample, ROOT } from "./helpers.ts";

test("the built package writes the same files as the source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "n8n2code-build-"));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL("scripts/build.js", ROOT)), dir]);
    const built = await import(pathToFileURL(join(dir, "compile.js")).href);
    const source = await import("../src/compile.ts");
    for (const example of ["order-intake", "weekly-digest"]) {
      const workflow = source.unwrapWorkflow(JSON.parse(readExample(example, "workflow.json")));
      const options = { version: "test", recording: readExample(example, "recording.json") };
      // The generated files import each other as .ts; the build must leave those imports alone.
      assert.deepEqual(built.compileWorkflow(workflow, options).files, source.compileWorkflow(workflow, options).files);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
