# n8n2code

Compile an n8n workflow into plain TypeScript that runs on Node with no dependencies, then
prove it behaves the same: replay a real n8n execution and compare every node's output.

Teams move workflows out of n8n when they need code review, tests, version control, or to run
the logic inside their own service. Rewriting by hand drifts: n8n has its own rules for the
order nodes run in, for which item an expression sees, and for what `{{ $json.total }}` means
when the field is missing. n8n2code carries those rules over and then checks the result
against what n8n actually did.

```
$ node bin/n8n2code.js compile examples/weekly-digest/workflow.json --recording examples/weekly-digest/recording.json -o digest
Wrote digest
9 of 9 nodes translated
  Every Monday 8:00: a trigger: its items come from outside, so run.ts and parity tests supply them
Next: cd "digest" && node run.ts && node --test

$ cd digest && node --test
✔ every node gives what n8n gave (5.0685ms)
ℹ Parity with the recorded execution 2207: 6 node runs match, 3 replayed, 0 problems
ℹ   replayed  "Every Monday 8:00"
ℹ   replayed  "Fetch closed tickets"
ℹ   ok        "One row per ticket": 6 items
ℹ   ok        "Closed this week": 4 + 2 items
ℹ   ok        "Slowest first": 4 items
ℹ   ok        "Top 3": 3 items
ℹ   ok        "Collect": 1 item
ℹ   ok        "Write message": 1 item
ℹ   replayed  "Post to chat"
```

Change one value in the recording (here, the first ticket's hours in "Top 3") and the test names
the node, the item and the field:

```
✖ every node gives what n8n gave (6.6352ms)
ℹ Parity with the recorded execution 2207: 5 node runs match, 3 replayed, 1 problem
...
ℹ   FAIL      "Top 3": output 0 item 0 json.hoursOpen: n8n 70, here 71
```

## What you get

`compile` writes a folder that runs as it is on Node 22.18 or later, with nothing to install:

| File | What it holds |
| --- | --- |
| `workflow.ts` | one `wf.node(...)` per n8n node, with its expressions compiled to TypeScript, and the wiring |
| `code.js` | the workflow's Code nodes, kept exactly as written in n8n, one function each |
| `runtime/` | the engine and node implementations (about 3,700 lines, copied in, no packages) |
| `run.ts` | `node run.ts input.json` runs the workflow once and prints the result |
| `REPORT.md` | every node: translated, reaches outside, or not translated, and why |
| `.env.example` | the keys the workflow needs, empty |
| `recording.json`, `parity.test.ts` | with `--recording`: `node --test` replays the execution and compares |

Here is a node from [examples/order-intake](examples/order-intake/compiled/workflow.ts). In n8n it is an
Edit Fields node with five expressions:

```ts
wf.node(
  "Normalize order",
  { type: "n8n-nodes-base.set", version: 3.4, position: [220, 300] },
  n.set({ version: 3.4, include: "none" }, ({ $json }) => [
    ["orderId", "string", safe(() => $json.body.id)],
    ["customer", "string", safe(() => ext($json.body.customer.name, "toTitleCase"))],
    ["email", "string", safe(() => $json.body.customer.email.trim().toLowerCase())],
    ["lines", "array", safe(() => $json.body.items)],
    ["total", "number", safe(() => ext(ext($json.body.items.map(i => i.price * i.qty), "sum"), "round", [2]))],
    ["summary", "string", text(safe(() => $json.body.items.length), " items for ", safe(() => ext($json.body.customer.name, "toTitleCase")))],
  ]),
);
```

`safe()` appears only where n8n would catch an error and give `undefined`; `$json.price * $json.qty`
stays bare, because n8n doesn't wrap it either. `ext()` is one of n8n's extension methods
(`.toTitleCase()`, `.sum()`, `$now.minus(7, 'days')`), ported to plain TypeScript.

## Proving it with a real execution

1. Export the workflow from n8n (Download, or `GET /api/v1/workflows/{id}`).
2. Fetch one of its executions with data: `GET /api/v1/executions/{id}?includeData=true`, saved as JSON.
   The stored format (`flatted`) and the API format both work.
3. `n8n2code compile workflow.json --recording execution.json`, then `node --test` in the output.

The parity test runs the compiled workflow from the same trigger output. Nodes that reach outside
(triggers, HTTP calls, and any node n8n2code doesn't translate) are replayed from the recording;
every other node runs for real. `$now` is pinned to the time each node started in n8n. Then each
node's output is compared item by item: the JSON, which input item each output item came from,
errors, how many times each node ran, and the order the nodes ran in. A timestamp may differ by
up to the node's recorded run time plus two seconds.

## Checked against n8n's own tests

Two benches run n8n's own test files, taken from n8n's repository at a pinned commit, through
n8n2code. Results from 14 December 2026:

- **Expressions: 189 of 190.** n8n's tests for its expression extensions (string, array, number,
  date and object). Each case is compiled by n8n2code and run on its runtime. The one miss is
  `removeMarkdown()`, which isn't translated (see Limits). 11 cases built from JavaScript template
  strings are test code rather than expressions, and are left out.
- **Node-test workflows: 18 of 18.** n8n's node tests are workflows whose pinned data holds each
  node's expected output. As in n8n's own test harness, the pins are taken out, the workflow runs,
  and every pinned node must run once and give exactly those items. 29 more use a node version or
  setting n8n2code doesn't translate (If 1, Merge 1 to 2.1, Edit Fields 1 and 2, Switch 1 and 2,
  Split In Batches 1 and 2, and a few others); the bench lists each with its reason. HTTP Request's
  test workflows are left out, because their replies are mocked in n8n's test code, not in the files.

With n8n's test-only Test Data node translated, the first run of the workflow bench passed 16 of 18.
Both misses were real differences from n8n, and both are fixed:

- A Code node that returned `{ json: "test" }` was let through. n8n rejects it ("A 'json' property
  isn't an object") and, with "continue using error output", sends that error down the error
  output. The Code node now checks what it returns with n8n's rules: its task runner's, then the
  node's own.
- In Edit Fields 3.0 to 3.2, an Object field whose expression gave `null` or nothing stopped the
  run. n8n reads such a field as JSON text only when its value isn't empty, and sets `null`.

## n8n's rules, carried over

**Run order.** n8n's v1 execution order: a node's children run before anything else, the one
highest on the canvas first. A node with two inputs waits for both; when nothing else is left to
run it goes with the inputs it has, if its required inputs are met. A branch with no items stops.

**Items.** `$('Node').item` follows paired items back through the nodes in between, as n8n's data
proxy does. Always Output Data, Execute Once, retries, disabled nodes, and both "continue on error"
settings behave as in n8n, down to details like a failing node passing its input on unchanged, and
a Filter's discarded items not counting as output.

**Expressions** are compiled ahead of time, not interpreted:

- the template is split the way n8n's template engine splits it, backslash escapes included;
- a value that is only `{{ ... }}` keeps its type; text around it makes a string, with `null` and
  `undefined` dropped and `0` and `false` kept;
- unknown names read as `undefined`, globals n8n blocks (`globalThis`, `fetch`, `require`, ...) are
  empty objects, and `.constructor` refuses to run;
- n8n's extension methods and `$if`, `$ifEmpty`, `$min`, `$max` and the rest work, with Luxon's date
  rules (calendar-aware `diff`, zones, formats) ported without Luxon.

**Keys** never reach the output. Credentials become environment variables named after the
credential (`HELPDESK_TOKEN_HEADER_VALUE`). Keys typed straight into a node are found by the field
they sit in (an `Authorization` header) or by their shape (OpenAI, Anthropic, GitHub, Slack, AWS,
Stripe and other formats) and replaced with `$secret("POST_TO_CHAT_TOKEN")`. A missing key stops the
run with its name.

## What it translates

| Node | Versions | Not yet |
| --- | --- | --- |
| Edit Fields (Set) | 3 to 3.4 | binary fields |
| If, Filter | 2 and later | |
| Switch | 3 and later | |
| Merge | 3 and later | SQL mode |
| Code | all | Python |
| Split Out, Aggregate, Limit, Sort, Remove Duplicates | all | Sort with code, Aggregate's keep-unique, duplicates across runs, Remove Duplicates' "remove other fields" |
| Loop Over Items (Split in Batches) | 3 | |
| Wait | all | waiting until a set time, for a webhook or for a form |
| HTTP Request | 4 and later | pagination, multipart and binary bodies, file downloads, proxies |
| Respond to Webhook | all | binary, redirect and JWT replies, response keys |
| Webhook, Schedule, Manual and other triggers | all | they supply items; serving HTTP is up to you |

n8n's test-only Test Data node is translated too, so n8n's own test workflows run.

Any other node is written as a stub that fails loudly with its name, and is listed in `REPORT.md`.
A parity test replays a stub from the recording, so you can port the rest and write those by hand.

## Limits

- Only n8n's v1 execution order (the default since n8n 1.0). Older workflows compile with a warning.
- Binary data, sub-workflows, AI and LangChain nodes, `$jmespath`, `$secrets` (n8n's external
  secrets), and the `removeMarkdown()` and `replaceSpecialChars()` extensions are not translated.
  Each fails with a message naming it.
- Where n8n repairs broken JSON (Edit Fields in JSON mode), n8n2code reports the error instead.
- The recordings in `examples/` were written by hand in n8n's execution format, for made-up
  workflows. Use your own exports to check your own workflows.

## Comparison with other tools

n8n-as-code and n8n's Workflow SDK let you write workflows as code, but the code still runs inside
n8n. Other converters turn workflows into Python or LangGraph, several of them by asking a language
model to rewrite the workflow. n8n2code is a deterministic compiler whose output runs on its own,
and every port can be checked against a recorded n8n run. None of the tools surveyed in December
2026 checks its output against a real run.

## Development

```sh
npm test            # 65 tests: the expression compiler, the runtime, the engine, the compiler, parity
npm run typecheck   # tsc over the source, the tests and the compiled examples
npm run examples    # rebuilds examples/*/compiled
npm run bench       # n8n's own expression-extension tests, run on n8n2code
npm run bench:workflows  # n8n's own node-test workflows, run on n8n2code
```

The benches need n8n's test files. `node bench/expressions.ts --fetch` downloads five of them (about
65 KB) and `node bench/fixtures.ts --fetch` downloads 47 workflows (about 340 KB), from n8n's
repository at a pinned commit into `bench/.cache`. Nothing from n8n is committed here; n8n's source was read to learn its behavior, and every rule above is pinned by a
test written for this project.

## How it's built

I ship software by directing AI coding agents and owning its correctness. n8n2code was built with
Claude Code. Each rule it follows was read from n8n's source, written down as a test, and checked
again with parity runs that compare every node's output.

## License

MIT
