// Shared by the tests: compile an example into a temporary folder and load what was written.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { compileWorkflow, unwrapWorkflow } from "../src/compile.ts";
import type { CompileResult } from "../src/compile.ts";

export const ROOT = new URL("../", import.meta.url);

export function readExample(name: string, file: string): string {
  return readFileSync(new URL(`examples/${name}/${file}`, ROOT), "utf8");
}

export function compileExample(name: string, recording = true): CompileResult {
  const workflow = unwrapWorkflow(JSON.parse(readExample(name, "workflow.json")));
  return compileWorkflow(workflow, { version: "test", recording: recording ? readExample(name, "recording.json") : undefined });
}

/** Writes the files to a fresh folder; returns the folder and a remover. */
export function writeFiles(files: Record<string, string>): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "n8n2code-test-"));
  for (const [path, text] of Object.entries(files)) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function load<T>(dir: string, file: string): Promise<T> {
  return (await import(pathToFileURL(join(dir, file)).href)) as T;
}
