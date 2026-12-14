// The expression compiler: n8n's {{ }} templates in, plain TypeScript out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compileValue, newContext, splitTemplate } from "../src/template.ts";

function compile(value: unknown) {
  const cx = newContext("value");
  return { code: compileValue(value, cx), cx };
}

test("splits text and code the way n8n's template engine does", () => {
  assert.deepEqual(splitTemplate("Hi {{ $json.name }}!"), [
    { type: "text", text: "Hi " },
    { type: "code", text: " $json.name " },
    { type: "text", text: "!" },
  ]);
});

test("an odd number of backslashes escapes a bracket and keeps the backslash", () => {
  assert.deepEqual(splitTemplate("a \\{{ b }} c"), [{ type: "text", text: "a \\{{ b }} c" }]);
  // Two backslashes are an escaped backslash: the bracket opens code, and the pair becomes one.
  assert.deepEqual(splitTemplate("a \\\\{{ b }}"), [
    { type: "text", text: "a \\" },
    { type: "code", text: " b " },
  ]);
});

test("a whole-value expression keeps its type; mixed text becomes a string", () => {
  assert.equal(compile("={{ $json.total }}").code, "$json.total");
  assert.equal(compile("={{ 1 + 2 }}").code, "1 + 2");
  assert.equal(compile("=Hello {{ $json.first }} {{ $json.last }}!").code, 'text("Hello ", $json.first, " ", $json.last, "!")');
  assert.equal(compile("={{ $json.a }} ").code, 'text($json.a, " ")');
});

test("text without code, and an empty expression, become string literals", () => {
  assert.equal(compile("=plain text").code, '"plain text"');
  assert.equal(compile("=").code, '""');
  assert.equal(compile("no equals sign {{ $json.x }}").code, '"no equals sign {{ $json.x }}"');
});

test("literals stay literals, nested expressions compile in place", () => {
  assert.equal(compile({ a: 1, b: "=x{{ $json.y }}", c: [true, null] }).code, '{ a: 1, b: text("x", $json.y), c: [true, null] }');
});

test("only code that can throw is wrapped in safe(), as n8n wraps it in try", () => {
  assert.equal(compile("={{ $json.price * $json.qty }}").code, "$json.price * $json.qty");
  assert.equal(compile("={{ $json.a.b }}").code, "safe(() => $json.a.b)");
  assert.equal(compile("={{ $json.tags.map(t => t.toUpperCase()).join(', ') }}").code, "safe(() => $json.tags.map(t => t.toUpperCase()).join(', '))");
});

test("n8n extension methods become ext() calls", () => {
  assert.equal(compile("={{ $json.name.toTitleCase() }}").code, 'safe(() => ext($json.name, "toTitleCase"))');
  assert.equal(compile("={{ $json.items.sum() }}").code, 'safe(() => ext($json.items, "sum"))');
  assert.equal(compile("={{ $json.s.split(',').first() }}").code, `safe(() => ext($json.s.split(','), "first"))`);
  assert.equal(compile("={{ $now.plus(1, 'day').toISO() }}").code, `safe(() => ext($now, "plus", [1, 'day']).toISO())`);
});

test("extension rewriting is off when no code chunk calls an extension", () => {
  // ".sum(" sits inside a string, which the gate removes before it looks.
  assert.equal(compile("={{ $json.s.split('.sum(').length }}").code, "safe(() => $json.s.split('.sum(').length)");
});

test("optional chains keep their short-circuit", () => {
  assert.equal(compile("={{ $json.customer?.name.toTitleCase() }}").code, 'safe(() => opt($json.customer, v => ext(v.name, "toTitleCase")))');
  assert.equal(compile("={{ $json.x?.sum().toFixed(2) }}").code, 'safe(() => extOpt($json.x, "sum")?.toFixed(2))');
});

test("$if becomes a ternary with false as the default", () => {
  assert.equal(compile("={{ $if($json.ok, 'yes', 'no') }}").code, "$json.ok ? 'yes' : 'no'");
  assert.equal(compile("={{ $if($json.ok, 'yes') }}").code, "$json.ok ? 'yes' : false");
});

test("names resolve as n8n resolves them", () => {
  const data = compile("={{ $data.x }}");
  assert.equal(data.code, "$json.x");
  assert.deepEqual([...data.cx.vars], ["$json"]);

  const unknown = compile("={{ foo }}");
  assert.equal(unknown.code, "undefined");
  assert.match(unknown.cx.notes.join(), /"foo" is not defined/);

  assert.equal(compile("={{ max(1, 2) }}").code, "safe(() => $max(1, 2))");
  assert.equal(compile("={{ Math.max(1, $json.n) }}").code, "safe(() => Math.max(1, $json.n))");
  assert.equal(compile("={{ globalThis }}").code, "({})");
});

test("variables n8n2code can't translate fail loudly and are listed", () => {
  const r = compile("={{ $secrets.api }}");
  assert.equal(r.code, 'safe(() => unsupported("$secrets").api)');
  assert.match(r.cx.notes.join(), /\$secrets/);
});

test(".constructor anywhere refuses to run, as in n8n", () => {
  const r = compile("={{ $json.a.constructor }}");
  assert.equal(r.code, 'invalid("Expression contains invalid constructor function call")');
});

test("arrow functions with a block body that only returns are kept short", () => {
  assert.equal(compile("={{ $json.arr.map(x => { return x.name.toTitleCase() }) }}").code, 'safe(() => $json.arr.map(x => ext(x.name, "toTitleCase")))');
});

test("code that doesn't parse becomes a loud failure with a note", () => {
  const r = compile("={{ $json.a + }}");
  assert.match(r.code, /^unsupported\(/);
  assert.equal(r.cx.notes.length, 1);
});

test("long objects are printed over several lines", () => {
  const value = { first: "=" + "{{ $json.firstName }}", last: "={{ $json.lastName }}", email: "={{ $json.email.toLowerCase() }}", plan: "pro" };
  const { code } = compile(value);
  assert.ok(code.includes("\n"), code);
  assert.equal(new Function("$json", "safe", `return (${code})`)({ firstName: "A", lastName: "B", email: "X@Y.Z" }, (f: () => unknown) => f()).email, "x@y.z");
});
