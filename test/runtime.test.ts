// The runtime a compiled workflow ships with: n8n's extension methods, filter conditions and dates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { $ifEmpty, $if, $average, ext, extOpt, opt, raw, safe, text, numberList, zip } from "../src/runtime/expr.ts";
import { DateTime, setDefaultZone } from "../src/runtime/datetime.ts";
import { executeCondition, executeFilter, ExpressionError, UnsupportedError, cleanup } from "../src/runtime/core.ts";

setDefaultZone("UTC");

test("string extensions", () => {
  assert.equal(ext("maria delgado", "toTitleCase"), "Maria Delgado");
  assert.equal(ext("Hello World", "toSnakeCase"), "hello_world");
  assert.equal(ext("hello", "hash"), "5d41402abc4b2a76b9719d911017c592");
  assert.equal(ext("", "isEmpty"), true);
  assert.equal(ext("a.b@example.com", "isEmail"), true);
  assert.equal(ext("not an email", "isEmail"), false);
  assert.equal(ext("contact: a.b@example.com.", "extractEmail"), "a.b@example.com");
  assert.equal(ext("see https://example.com/a, then", "extractUrl"), "https://example.com/a");
  assert.equal(ext("(at https://example.com/x)", "extractUrl"), "https://example.com/x");
  assert.equal(ext("12.5", "toNumber"), 12.5);
});

test("array extensions", () => {
  assert.equal(ext([1, 2, 3], "sum"), 6);
  assert.deepEqual(ext([1, 2, 2, 3], "removeDuplicates"), [1, 2, 3]);
  assert.deepEqual(ext([1, 2, 3], "chunk", [2]), [[1, 2], [3]]);
  assert.equal(ext([3, 1, 2], "max"), 3);
  assert.equal(ext([], "isEmpty"), true);
  assert.deepEqual(ext([{ a: 1 }, { a: 2 }], "pluck", ["a"]), [1, 2]);
  assert.equal(ext(["x", "y"], "last"), "y");
});

test("number and object extensions", () => {
  assert.equal(ext(1.235, "round", [2]), 1.24);
  assert.equal(ext(7, "isEven"), false);
  assert.deepEqual(ext({ a: 1, b: null }, "compact"), { a: 1 });
  assert.deepEqual(ext({ a: 1 }, "keys"), ["a"]);
});

test("an unknown extension or wrong receiver fails like n8n", () => {
  assert.throws(() => ext(5, "toTitleCase"), ExpressionError);
  assert.throws(() => ext("text", "removeMarkdown"), UnsupportedError);
});

test("optional helpers short-circuit on null and undefined only", () => {
  assert.equal(opt(undefined, (v: string) => v.length), undefined);
  assert.equal(opt("", (v: string) => v.length), 0);
  assert.equal(extOpt(null, "sum"), undefined);
});

test("text() joins parts and drops null, undefined and empty values, but keeps 0 and false", () => {
  assert.equal(text("a", undefined, "b", null, 0, false), "ab0false");
  // n8n joins the parts with Array.join, so an object reads as "[object Object]".
  assert.equal(text("n=", { a: 1 }), "n=[object Object]");
});

test("safe() swallows ordinary errors and lets n8n's expression errors through", () => {
  assert.equal(safe(() => (undefined as unknown as { a: number }).a), undefined);
  assert.throws(() => safe(() => { throw new ExpressionError("boom"); }), ExpressionError);
});

test("global helpers", () => {
  assert.equal($ifEmpty("", "fallback"), "fallback");
  assert.equal($ifEmpty([], "fallback"), "fallback");
  assert.equal($ifEmpty({}, "fallback"), "fallback");
  assert.equal($ifEmpty(0, "fallback"), 0);
  assert.equal($if(0, "yes"), false);
  assert.equal($average(2, 4), 3);
  assert.deepEqual(numberList(1, 4), [1, 2, 3, 4]);
  assert.deepEqual(zip(["a", "b"], [1, 2]), { a: 1, b: 2 });
  assert.equal(raw`total: ${{ n: 1 }} for ${"x"}`, 'total: {"n":1} for x');
});

test("filter conditions follow the node's options", () => {
  const strict = { caseSensitive: true, typeValidation: "strict" as const, version: 2 };
  assert.equal(executeCondition({ op: "string:equals", left: "A", right: "a" }, strict), false);
  assert.equal(executeCondition({ op: "string:equals", left: "A", right: "a" }, { ...strict, caseSensitive: false }), true);
  assert.equal(executeCondition({ op: "number:gt", left: 150, right: 100 }, strict), true);
  assert.throws(() => executeCondition({ op: "number:gt", left: "150", right: 100 }, strict));
  assert.equal(executeCondition({ op: "number:gt", left: "150", right: 100 }, { ...strict, typeValidation: "loose" }), true);
  assert.equal(executeCondition({ op: "array:lengthGt", left: [1, 2, 3], right: 2, rightType: "number" }, strict), true);
  assert.equal(executeCondition({ op: "dateTime:after", left: "2026-03-02T00:00:00Z", right: "2026-03-01T00:00:00Z" }, strict), true);
  assert.equal(executeCondition({ op: "string:notEmpty", left: "x", singleValue: true }, strict), true);
  assert.equal(executeFilter("or", [
    { op: "boolean:true", left: false, singleValue: true },
    { op: "string:contains", left: "order-17", right: "17" },
  ], strict), true);
});

test("date differences use Luxon's calendar math", () => {
  const jan31 = DateTime.fromISO("2026-01-31T00:00:00Z");
  const jan01 = DateTime.fromISO("2026-01-01T00:00:00Z");
  assert.deepEqual(jan31.diff(jan01, ["months", "days"]).toObject(), { months: 0, days: 30 });
  assert.equal(DateTime.fromISO("2026-03-31T00:00:00Z").diff(jan31, "months").toObject().months, 2);
  assert.deepEqual(DateTime.fromISO("2026-01-02T06:00:00Z").diff(jan01, ["days", "hours"]).toObject(), { days: 1, hours: 6 });
  assert.equal(jan01.diff(jan31, "days").toObject().days, -30);
});

test("dates format, shift and compare", () => {
  const d = DateTime.fromISO("2026-03-14T09:30:00Z");
  assert.equal(d.plus({ days: 1 }).toISO(), "2026-03-15T09:30:00.000Z");
  assert.equal((ext(d, "plus", [1, "day"]) as DateTime).toISO(), "2026-03-15T09:30:00.000Z");
  assert.equal(d.plus(1).toISO(), "2026-03-14T09:30:00.001Z"); // Luxon reads a bare number as milliseconds
  assert.equal(d.toFormat("yyyy-LL-dd HH:mm"), "2026-03-14 09:30");
  assert.equal(d.startOf("month").day, 1);
  assert.equal(d.setZone("America/New_York").hour, 5);
  assert.equal(ext(d, "isWeekend"), true);
});

test("cleanup() turns nested dates into strings, as getNodeParameter does", () => {
  const d = DateTime.fromISO("2026-03-14T09:30:00Z");
  const out = cleanup({ at: d, list: [d] }) as { at: unknown; list: unknown[] };
  assert.equal(typeof out.at, "string");
  assert.equal(typeof out.list[0], "string");
  assert.equal(cleanup(d), d);
});
