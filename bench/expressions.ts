// Checks n8n2code's expression compiler and runtime against n8n's own tests for its expression
// extensions (packages/workflow/test/ExpressionExtensions in github.com/n8n-io/n8n).
//
//   node bench/expressions.ts --fetch          # first run: downloads the 5 test files (~65 KB)
//   node bench/expressions.ts [--out file.md]  # later runs use the copies in bench/.cache
//
// The test files stay in bench/.cache, which git ignores: nothing from n8n is committed here.
// Each one-line case `expect(evaluate('={{ ... }}')).toEqual(value)` is compiled by n8n2code,
// run on the n8n2code runtime and compared with the value n8n's test expects.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileExpression, newContext } from "../src/template.ts";
import * as rt from "../src/runtime/index.ts";

const N8N_COMMIT = "bbef3dbcaaac982227786489c558a78b0a8a3fbd";
const FOLDER = "packages/workflow/test/ExpressionExtensions";
const FILES = ["string", "array", "number", "date", "object"].map((k) => `${FOLDER}/${k}-extensions.test.ts`);

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const cache = flag("--cache") ?? fileURLToPath(new URL("./.cache/", import.meta.url));

async function source(path: string): Promise<string> {
  const file = join(cache, N8N_COMMIT.slice(0, 12), path);
  if (existsSync(file)) return readFileSync(file, "utf8");
  if (!args.includes("--fetch")) {
    throw new Error(`${path} is not in ${cache}. Run with --fetch to download n8n's test files (5 files, ~65 KB) from github.com/n8n-io/n8n at ${N8N_COMMIT.slice(0, 12)}.`);
  }
  const url = `https://raw.githubusercontent.com/n8n-io/n8n/${N8N_COMMIT}/${path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return text;
}

// expect(evaluate('={{ "a".toUpperCase() }}')).toEqual('A');  (one line, no data argument)
const CASE = /evaluate\(\s*(['"`])=(\{\{[^\n]*?\}\})\1,?\s*\)\s*,?\s*\)\.(toEqual|toBe)\(([^\n]*?)\);\n/g;

const HELPERS = ["safe", "text", "ext", "extOpt", "opt", "raw", "unsupported", "invalid"];

function run(expression: string): unknown {
  const cx = newContext();
  const code = compileExpression(expression, cx);
  const vars = [...cx.vars];
  const fn = new Function("rt", "v", `const { ${HELPERS.join(", ")} } = rt; const { ${vars.join(", ")} } = v; return ${code};`);
  return fn(rt, { $json: {}, $now: rt.DateTime.now(), $today: rt.DateTime.now().startOf("day"), DateTime: rt.DateTime, Duration: rt.Duration, $if: rt.$if, $min: rt.$min, $max: rt.$max, $not: rt.$not, $average: rt.$average, $ifEmpty: rt.$ifEmpty, numberList: rt.numberList, zip: rt.zip });
}

const show = (x: unknown) => JSON.stringify(x instanceof rt.DateTime ? x.toISO() : x);
const same = (a: unknown, b: unknown) => show(a) === show(b) || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-9);

// n8n's default zone (GENERIC_TIMEZONE); its tests expect one with daylight saving time.
rt.setDefaultZone("America/New_York");
const rows: string[] = [];
const failures: string[] = [];
let total = 0;
let passed = 0;
let skipped = 0;
let templated = 0;
for (const path of FILES) {
  const text = await source(path);
  let fileTotal = 0;
  let filePassed = 0;
  for (const m of text.matchAll(CASE)) {
    // A case built with a JavaScript template string (`${list}`) is test code, not an expression.
    if (m[1] === "`" && m[2].includes("${")) {
      templated++;
      continue;
    }
    // The case is JavaScript source in n8n's test: undo its string escapes.
    const expression = m[2].replace(/\\(['"`])/g, "$1").replace(/\\\\/g, "\\");
    let expected: unknown;
    try {
      expected = new Function("DateTime", "Duration", `return (${m[4]})`)(rt.DateTime, rt.Duration);
    } catch {
      skipped++; // the expected value uses a helper from n8n's test file
      continue;
    }
    fileTotal++;
    let got: unknown;
    try {
      got = run(expression);
    } catch (e) {
      got = `threw: ${(e as Error).message}`;
    }
    if (same(got, expected)) filePassed++;
    else failures.push(`| \`${path.split("/").pop()}\` | \`${expression.replace(/\|/g, "\\|")}\` | \`${show(expected)}\` | \`${String(show(got)).replace(/\|/g, "\\|")}\` |`);
  }
  total += fileTotal;
  passed += filePassed;
  rows.push(`| ${path.split("/").pop()} | ${fileTotal} | ${filePassed} | ${fileTotal - filePassed} |`);
}

const report = [
  `# n8n expression tests, run on n8n2code`,
  "",
  `n8n's own tests for its expression extensions, at commit [${N8N_COMMIT.slice(0, 12)}](https://github.com/n8n-io/n8n/tree/${N8N_COMMIT}/${FOLDER}). Each one-line case was compiled by n8n2code and run on its runtime. Left out: ${templated} cases built from JavaScript template strings, and ${skipped} whose expected value calls a helper from n8n's test file.`,
  "",
  `**${passed} of ${total} pass.**`,
  "",
  "| File | Cases | Pass | Fail |",
  "| --- | ---: | ---: | ---: |",
  ...rows,
  "",
  ...(failures.length ? ["## Failing cases", "", "| File | Expression | n8n's test expects | n8n2code gave |", "| --- | --- | --- | --- |", ...failures, ""] : []),
].join("\n");

const out = flag("--out");
if (out) {
  writeFileSync(out, report);
  console.log(`Wrote ${out}`);
}
console.log(`${passed} of ${total} of n8n's expression-extension cases pass (left out: ${templated} template-string cases, ${skipped} using test helpers)`);
if (!out) for (const f of failures) console.log(f);
