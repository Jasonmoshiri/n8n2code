// Runs the workflow once and prints the result.
//
//   node run.ts [input.json] [--from "Node name"] [--now 2026-03-16T08:00:00Z]
//
// input.json holds what the trigger (or the --from node) receives: one object, a list of objects,
// or n8n items ({ "json": ... }). --now fixes $now and $today, to repeat a run from another day.
// The result goes to stdout as JSON: the webhook response if the workflow sends one, otherwise
// the outputs of the node that ran last.
import { readFileSync } from "node:fs";
import { start, wf } from "./workflow.ts";
import { WorkflowError } from "./runtime/index.ts";

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const from = option("--from") ?? start;
const at = option("--now");
const now = at === undefined ? undefined : Date.parse(at);
if (now !== undefined && Number.isNaN(now)) throw new Error(`--now needs a date and time, such as 2026-03-16T08:00:00Z (got "${at}")`);
const file = args.find((a, k) => !a.startsWith("--") && args[k - 1] !== "--from" && args[k - 1] !== "--now");
const data: unknown = file ? JSON.parse(readFileSync(file, "utf8")) : {};
const items = (Array.isArray(data) ? data : [data]).map((x) => (x && typeof x === "object" && "json" in x ? x : { json: x }));

try {
  const result = await wf.run(from!, items, { now });
  if (result.response) {
    console.log(JSON.stringify(result.response, null, 2));
  } else {
    const last = result.lastNodeExecuted ? result.runData[result.lastNodeExecuted]?.at(-1) : undefined;
    console.error(`"${result.lastNodeExecuted}" ran last; its outputs:`);
    console.log(JSON.stringify(last?.data.main.map((output) => output.map((item) => item.json)) ?? [], null, 2));
  }
} catch (e) {
  console.error(e instanceof WorkflowError ? e.message : e);
  process.exitCode = 1;
}
