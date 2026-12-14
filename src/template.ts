// Turns an n8n parameter value into TypeScript source.
//
// A parameter is an expression when it starts with "=". n8n then splits the rest on {{ }}
// (@n8n/tournament's splitter), rewrites extension calls such as `.sum()` (workflow's
// extendSyntax, which only runs when the text looks like it calls one), and runs every {{ }}
// chunk in a try/catch that keeps only its own expression errors. This file reproduces each of
// those steps at compile time, so the generated code gives the values n8n gives, and stays
// readable: a try/catch is only emitted where the code could actually throw.

import { freeNames, type Node, parseExpression, print, printArg, some } from "./js.ts";
import { DateTime, Duration } from "./runtime/datetime.ts";
import { EXTENSION_NAMES } from "./runtime/expr.ts";

// ---------------------------------------------------------------------------------------------
// Splitting (a port of @n8n/tournament's splitExpression)

export interface Chunk {
  type: "text" | "code";
  text: string;
}

export function splitTemplate(expression: string): Chunk[] {
  const chunks: Chunk[] = [];
  let searching: "open" | "close" = "open";
  let buffer = "";
  let index = 0;
  while (index < expression.length) {
    const rest = expression.slice(index);
    const at = rest.indexOf(searching === "open" ? "{{" : "}}");
    if (at < 0) {
      buffer += rest;
      chunks.push(searching === "open" ? { type: "text", text: buffer } : { type: "code", text: buffer.replace("\\}}", "}}") });
      break;
    }
    const backslashes = /\\*$/.exec(rest.slice(0, at))![0].length;
    if (backslashes % 2 === 1) {
      // An escaped bracket stays in the text, backslash included.
      buffer += rest.slice(0, at + 2);
      index += at + 2;
      continue;
    }
    buffer += rest.slice(0, at);
    if (searching === "open") {
      chunks.push({ type: "text", text: buffer.replace(/\\\\/g, "\\") });
      searching = "close";
    } else {
      chunks.push({ type: "code", text: buffer.replace("\\}}", "}}") });
      searching = "open";
    }
    index += at + 2;
    buffer = "";
  }
  return chunks;
}

// ---------------------------------------------------------------------------------------------
// What names mean inside an expression

/** Left alone by tournament: they are the real JavaScript globals. */
const EXEMPT = new Set(["isFinite", "isNaN", "NaN", "Date", "RegExp", "Math", "undefined"]);

/** Globals n8n copies into every expression (Expression.initializeGlobalContext's allowlist). */
const NATIVE = new Set([
  "Object", "Array", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "Map", "WeakMap", "Set", "WeakSet",
  "Error", "TypeError", "SyntaxError", "EvalError", "RangeError", "ReferenceError", "URIError", "Intl", "String",
  "Number", "BigInt", "Infinity", "parseFloat", "parseInt", "JSON", "ArrayBuffer", "SharedArrayBuffer", "Atomics",
  "DataView", "encodeURI", "encodeURIComponent", "decodeURI", "decodeURIComponent", "Boolean", "Symbol",
]);

/** Globals n8n replaces with an empty object, so expressions can't reach them. */
const BLOCKED = new Set([
  "document", "global", "window", "Window", "globalThis", "self", "alert", "prompt", "confirm", "eval", "uneval",
  "setTimeout", "setInterval", "setImmediate", "clearImmediate", "queueMicrotask", "Function", "require", "module",
  "Buffer", "__dirname", "__filename", "fetch", "XMLHttpRequest", "Promise", "Generator", "GeneratorFunction",
  "AsyncFunction", "AsyncGenerator", "AsyncGeneratorFunction", "WebAssembly", "Reflect", "Proxy", "escape", "unescape",
]);

/** The variables the runtime hands every expression (engine.ts Vars). */
export const VARS = new Set([
  "$json", "$binary", "$input", "$", "$node", "$items", "$now", "$today", "$itemIndex", "$runIndex", "$workflow",
  "$execution", "$env", "$vars", "$prevNode", "$parameter", "$position", "$if", "$min", "$max", "$not", "$average",
  "$ifEmpty", "numberList", "zip", "DateTime", "Duration", "$secret",
]);

/** Calls that can only throw errors n8n rethrows anyway, so they never need a try/catch of their own. */
const RETHROWN_ONLY = new Set(["$secret", "unsupported", "invalid"]);

/** Other names n8n gives the same thing. */
const ALIASES: Record<string, string> = {
  $data: "$json", $thisItemIndex: "$itemIndex", $thisRunIndex: "$runIndex",
  min: "$min", max: "$max", not: "$not", average: "$average",
};

/** n8n has these; n8n2code does not translate them yet. The node fails loudly if it reaches one. */
const NOT_YET = new Set(["Interval", "toPathSegment", "process"]);

/** Variables that always hold an object, so reading one property from them cannot throw. */
const ALWAYS_OBJECTS = new Set(["$json", "$binary", "$env", "$vars", "$workflow", "$execution", "$prevNode", "$parameter"]);

const STRING_EXTENSIONS_NOT_PORTED = new Set(["removeMarkdown", "replaceSpecialChars"]);
const OBJECT_EXTENSIONS = new Set([
  "isEmpty", "isNotEmpty", "hasField", "removeField", "removeFieldsContaining", "keepFieldsContaining", "compact",
  "urlEncode", "keys", "values", "toJsonString", "toInt", "toFloat", "toBoolean", "toDateTime",
]);

// n8n's own test for "this expression calls an extension" (expression-extension.ts).
const EXTENSION_CALL = new RegExp(`(\\$if|\\.(${[...EXTENSION_NAMES].join("|")})\\s*(\\?\\.)?)\\s*\\(`);

function hasNativeMethod(expression: string): boolean {
  if (EXTENSION_CALL.test(expression)) return false;
  const words = expression.replace(/[^\w\s]/gi, " ").split(" ").filter(Boolean);
  return words.every((w) => [String.prototype, Array.prototype, Number.prototype, Date.prototype].some((proto) => w in proto));
}

// ---------------------------------------------------------------------------------------------
// Compiling

export interface Context {
  /** Variables the compiled code reads; the caller destructures them from the item's vars. */
  vars: Set<string>;
  /** Runtime helpers the compiled code calls. */
  helpers: Set<string>;
  /** Things a person should check, for REPORT.md. */
  notes: string[];
  /** Where the value sits, used in notes ("assignments[0].value"). */
  where: string;
}

export function newContext(where = ""): Context {
  return { vars: new Set(), helpers: new Set(), notes: [], where };
}

export function isExpression(value: unknown): boolean {
  return typeof value === "string" && value.charAt(0) === "=";
}

/** True when the value, or anything inside it, is an expression. */
export function hasExpression(value: unknown): boolean {
  if (isExpression(value)) return true;
  if (Array.isArray(value)) return value.some(hasExpression);
  if (value !== null && typeof value === "object") return Object.values(value).some(hasExpression);
  return false;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;

export function propertyKey(key: string): string {
  return IDENT.test(key) ? key : JSON.stringify(key);
}

/** A parameter value as source code. Expressions are compiled; everything else is written as a literal. */
export function compileValue(value: unknown, cx: Context, indent = ""): string {
  if (typeof value === "string") return value.startsWith("=") ? compileExpression(value.slice(1), cx) : JSON.stringify(value);
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const inner = indent + "  ";
  const where = cx.where;
  let parts: string[];
  let open: string;
  let close: string;
  if (Array.isArray(value)) {
    parts = value.map((v, k) => {
      cx.where = `${where}[${k}]`;
      return compileValue(v, cx, inner);
    });
    [open, close] = ["[", "]"];
  } else {
    parts = Object.entries(value).map(([k, v]) => {
      cx.where = where ? `${where}.${k}` : k;
      return `${propertyKey(k)}: ${compileValue(v, cx, inner)}`;
    });
    [open, close] = ["{ ", " }"];
  }
  cx.where = where;
  if (!parts.length) return Array.isArray(value) ? "[]" : "{}";
  const flat = open + parts.join(", ") + close;
  if (flat.length + indent.length <= 100 && !flat.includes("\n")) return flat;
  return `${open.trim()}\n${parts.map((p) => inner + p).join(",\n")},\n${indent}${close.trim()}`;
}

/** An expression (the text after "=") as source code. */
export function compileExpression(expression: string, cx: Context): string {
  if (!expression) return '""';
  if (/\.\s*constructor/m.test(expression)) {
    note(cx, "uses .constructor, which n8n refuses to run; the node fails as it does in n8n");
    cx.helpers.add("invalid");
    return 'invalid("Expression contains invalid constructor function call")';
  }
  const chunks = splitTemplate(expression);
  const codes = chunks.filter((c) => c.type === "code").map((c) => c.text.replace(/("|').*?("|')/, "").trim());
  const extend = codes.some((c) => EXTENSION_CALL.test(c)) && !hasNativeMethod(expression);
  if (chunks.length === 2 && chunks[0].text === "") return compileChunk(chunks[1].text, cx, extend);
  if (chunks.length === 1) return JSON.stringify(chunks[0].text);
  const parts = chunks
    .filter((c) => !(c.type === "text" && c.text === ""))
    .map((c) => (c.type === "text" ? JSON.stringify(c.text) : compileChunk(c.text, cx, extend)));
  cx.helpers.add("text");
  return `text(${parts.join(", ")})`;
}

function note(cx: Context, message: string): void {
  const line = cx.where ? `${cx.where}: ${message}` : message;
  if (!cx.notes.includes(line)) cx.notes.push(line);
}

function compileChunk(text: string, cx: Context, extend: boolean): string {
  const source = text.trimStart().startsWith("{") ? `(${text})` : text;
  let ast: Node;
  try {
    ast = parseExpression(source);
  } catch (e) {
    note(cx, `n8n2code could not read {{${text}}} (${(e as Error).message}); the node fails when it runs`);
    cx.helpers.add("unsupported");
    return `unsupported(${JSON.stringify(`The expression {{${text.trim()}}}`)})`;
  }
  const out = new Rewriter(cx, extend, text).rewrite(ast, new Set());
  if (n8nWrapsInTry(ast, extend) && !cannotThrow(out)) {
    cx.helpers.add("safe");
    const body = out.type === "Obj" ? `(${print(out)})` : printArg(out);
    return `safe(() => ${body})`;
  }
  return printArg(out);
}

/** tournament's shouldWrapInTry, applied to the expression as n8n sees it after its rewrites. */
function n8nWrapsInTry(ast: Node, extend: boolean): boolean {
  const isIf = (n: Node) => extend && n.type === "Call" && n.callee.type === "Id" && n.callee.name === "$if"
    && n.args.length >= 2 && n.args.every((a) => a.type !== "Spread");
  if (some(ast, (n) => n.type === "Member" || (n.type === "Call" && !isIf(n)))) return true;
  const free = freeNames(ast);
  if (extend) free.delete("$if");
  for (const name of free) if (!EXEMPT.has(name)) return true;
  return false;
}

/** True when evaluating the compiled node cannot throw for JSON-like data, so no try/catch is needed. */
function cannotThrow(n: Node): boolean {
  switch (n.type) {
    case "Lit": case "Regex": case "Id": case "Arrow":
      return true;
    case "Tpl":
      return n.exprs.every(cannotThrow);
    case "Arr":
      return n.elements.every((e) => e === null || (e.type !== "Spread" && cannotThrow(e)));
    case "Obj":
      return n.props.every((p) => p.kind === "spread" ? cannotThrow(p.value) : p.kind === "init" && (!p.computed || cannotThrow(p.key)) && cannotThrow(p.value));
    case "Member":
      if (n.computed && !cannotThrow(n.prop)) return false;
      if (n.object.type === "Id" && ALWAYS_OBJECTS.has(n.object.name)) return true;
      return n.optional && cannotThrow(n.object);
    case "Unary":
      return n.op !== "delete" && cannotThrow(n.arg);
    case "Bin":
      return n.op !== "in" && n.op !== "instanceof" && cannotThrow(n.left) && cannotThrow(n.right);
    case "Cond":
      return cannotThrow(n.test) && cannotThrow(n.cons) && cannotThrow(n.alt);
    case "Seq":
      return n.exprs.every(cannotThrow);
    case "Call":
      return n.callee.type === "Id" && RETHROWN_ONLY.has(n.callee.name) && n.args.every(cannotThrow);
    case "Raw":
      return n.code === "({})"; // a blocked global
    default:
      return false;
  }
}

const id = (name: string): Node => ({ type: "Id", name });
const str = (s: string): Node => ({ type: "Lit", raw: JSON.stringify(s), value: s });
const call = (name: string, args: Node[]): Node => ({ type: "Call", callee: id(name), args, optional: false });

/** Rebuilds a member/call chain with `target` (one of its links) now hanging off `base`, no longer optional. */
function replaceLink(node: Node, target: Node, base: Node): Node {
  if (node === target) {
    if (node.type === "Member") return { ...node, object: base, optional: false };
    if (node.type === "Call") return { ...node, callee: base, optional: false };
  }
  if (node.type === "Member") return { ...node, object: replaceLink(node.object, target, base) };
  if (node.type === "Call") return { ...node, callee: replaceLink(node.callee, target, base) };
  return node;
}

class Rewriter {
  private readonly cx: Context;
  private readonly extend: boolean;
  private readonly taken: Set<string>;
  /** Compiled nodes that give undefined when an optional chain stops early: what follows them must be optional too. */
  private readonly cancels = new WeakSet<Node>();

  constructor(cx: Context, extend: boolean, text: string) {
    this.cx = cx;
    this.extend = extend;
    this.taken = new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? []);
  }

  private fresh(): string {
    for (let k = 1; ; k++) {
      const name = k === 1 ? "v" : `v${k}`;
      if (!this.taken.has(name)) {
        this.taken.add(name);
        return name;
      }
    }
  }

  rewrite(n: Node, bound: Set<string>): Node {
    const rw = (c: Node) => this.rewrite(c, bound);
    switch (n.type) {
      case "Lit": case "Regex":
        return n;
      case "Raw":
        this.rawText(n.code, bound);
        return n;
      case "Id":
        return this.name(n.name, bound);
      case "This":
        note(this.cx, "uses `this`, which n8n2code does not translate; it reads as undefined");
        return id("undefined");
      case "Tpl":
        return { ...n, exprs: n.exprs.map(rw) };
      case "Arr":
        return { ...n, elements: n.elements.map((e) => (e ? rw(e) : null)) };
      case "Obj":
        return {
          ...n,
          props: n.props.map((p) => {
            if (p.kind === "spread") return { ...p, value: rw(p.value) };
            if (p.kind === "raw") {
              this.rawText(p.code, bound);
              return p;
            }
            const value = rw(p.value);
            const key = p.computed ? rw(p.key) : p.key;
            const shorthand = p.shorthand && value.type === "Id" && key.type === "Id" && value.name === key.name;
            return { ...p, key, value, shorthand };
          }),
        };
      case "Member": {
        const object = rw(n.object);
        return { ...n, object, prop: n.computed ? rw(n.prop) : n.prop, optional: n.optional || this.cancels.has(object) };
      }
      case "Call":
        return this.call(n, bound);
      case "New":
        return { ...n, callee: rw(n.callee), args: n.args ? n.args.map(rw) : null };
      case "Unary": case "Update": case "Spread":
        return { ...n, arg: rw(n.arg) } as Node;
      case "Bin":
        return { ...n, left: rw(n.left), right: rw(n.right) };
      case "Cond":
        return { ...n, test: rw(n.test), cons: rw(n.cons), alt: rw(n.alt) };
      case "Assign":
        return { ...n, target: rw(n.target), value: rw(n.value) };
      case "Seq":
        return { ...n, exprs: n.exprs.map(rw) };
      case "Arrow": {
        const inner = new Set([...bound, ...n.names]);
        if (n.body) return { ...n, body: this.rewrite(n.body, inner) };
        // `x => { return ... }` is common enough to read the returned expression.
        const single = /^\{\s*return\s+([\s\S]*?)\s*;?\s*\}$/.exec(n.block ?? "");
        if (single) {
          try {
            return { ...n, block: null, body: this.rewrite(parseExpression(single[1]), inner) };
          } catch {
            // Not a single expression after all: keep the body as written.
          }
        }
        this.rawText(n.block ?? "", inner);
        return n;
      }
    }
  }

  /** Code kept as written (function bodies): register the variables it reads; flag extension calls n8n would rewrite. */
  private rawText(code: string, bound: Set<string>): void {
    for (const m of code.matchAll(/(?<![\w$.])\$[A-Za-z_]\w*|(?<![\w$.])\$(?=\s*\()/g)) {
      if (!bound.has(m[0])) this.name(m[0], bound);
    }
    if (this.extend && EXTENSION_CALL.test(code)) {
      note(this.cx, "calls an n8n extension inside a function body, which n8n2code keeps as written; check this value by hand");
    }
  }

  private name(name: string, bound: Set<string>): Node {
    if (bound.has(name) || EXEMPT.has(name) || NATIVE.has(name)) return id(name);
    if (BLOCKED.has(name)) return { type: "Raw", code: "({})" };
    const target = ALIASES[name] ?? name;
    if (VARS.has(target)) {
      this.cx.vars.add(target);
      return id(target);
    }
    if (target.startsWith("$") || NOT_YET.has(target)) {
      note(this.cx, `uses ${name}, which n8n2code does not translate yet; the node fails when it reaches it`);
      this.cx.helpers.add("unsupported");
      return call("unsupported", [str(name)]);
    }
    note(this.cx, `"${name}" is not defined in n8n expressions, so it reads as undefined (as in n8n)`);
    return id("undefined");
  }

  private call(n: Extract<Node, { type: "Call" }>, bound: Set<string>): Node {
    const c = n.callee;
    if (this.extend && c.type === "Id" && c.name === "$if" && !bound.has("$if") && n.args.every((a) => a.type !== "Spread")) {
      if (n.args.length < 2) {
        note(this.cx, "$if() needs at least 2 arguments; n8n refuses the expression");
        this.cx.helpers.add("invalid");
        return call("invalid", [str("$if requires at least 2 parameters: test, value_if_true[, and value_if_false]")]);
      }
      const [test, cons, alt] = n.args.map((a) => this.rewrite(a, bound));
      return { type: "Cond", test, cons, alt: alt ?? { type: "Lit", raw: "false", value: false } };
    }
    if (this.extend && c.type === "Member" && !c.computed && c.prop.type === "Id" && EXTENSION_NAMES.has(c.prop.name)) {
      return this.extensionCall(n, c as Extract<Node, { type: "Member" }>, bound);
    }
    const callee = this.rewrite(c, bound);
    return { ...n, callee, args: n.args.map((a) => this.rewrite(a, bound)), optional: n.optional || this.cancels.has(callee) };
  }

  /** `receiver.name(args)` where name is an n8n extension. */
  private extensionCall(n: Extract<Node, { type: "Call" }>, m: Extract<Node, { type: "Member" }>, bound: Set<string>): Node {
    const name = (m.prop as { name: string }).name;
    if (STRING_EXTENSIONS_NOT_PORTED.has(name)) note(this.cx, `.${name}() is not ported yet; the node fails if it runs on a string`);
    // An optional link earlier in the chain (a?.b.sum()) stops everything after it, the extension call included.
    let link: Node = m.object;
    let stop: Node | null = null;
    while (link.type === "Member" || link.type === "Call") {
      if (link.optional) {
        stop = link;
        break;
      }
      link = link.type === "Member" ? link.object : link.callee;
    }
    if (stop) {
      const base = stop.type === "Member" ? stop.object : (stop as Extract<Node, { type: "Call" }>).callee;
      const v = this.fresh();
      const receiver = replaceLink(m.object, stop, id(v));
      const inner = this.extensionCall({ ...n, callee: { ...m, object: receiver } }, { ...m, object: receiver }, new Set([...bound, v]));
      this.cx.helpers.add("opt");
      const out: Node = call("opt", [this.rewrite(base, bound), { type: "Arrow", params: v, names: [v], body: inner, block: null, async: false }]);
      this.cancels.add(out);
      return out;
    }
    if (this.isNativeReceiver(m.object, name, bound)) {
      const callee: Node = { ...m, object: this.rewrite(m.object, bound) };
      return { ...n, callee, args: n.args.map((a) => this.rewrite(a, bound)) };
    }
    if (n.optional) note(this.cx, `.${name}?.() is read as .${name}() when the value is set`);
    const receiver = this.rewrite(m.object, bound);
    const args = n.args.map((a) => this.rewrite(a, bound));
    const fn = m.optional || n.optional ? "extOpt" : "ext";
    this.cx.helpers.add(fn);
    const out = call(fn, [receiver, str(name), ...(args.length ? [{ type: "Arr", elements: args } as Node] : [])]);
    if (fn === "extOpt") this.cancels.add(out);
    return out;
  }

  /**
   * Receivers where n8n's extension lookup is known to fall through to the plain method, so the
   * call can be written the usual way: `$input.first()`, `$("Node").last()`, `Math.max(...)`,
   * `Object.keys(...)`, `DateTime.fromISO(...)`.
   */
  private isNativeReceiver(receiver: Node, name: string, bound: Set<string>): boolean {
    const proxyMethod = name === "first" || name === "last";
    if (receiver.type === "Id" && !bound.has(receiver.name)) {
      const r = receiver.name;
      if (r === "$input") return proxyMethod;
      if (r === "Math") return !OBJECT_EXTENSIONS.has(name) && typeof (Math as unknown as Record<string, unknown>)[name] === "function";
      const statics: Record<string, unknown> = { Object, Array, Number, String, Date, DateTime, Duration };
      if (r in statics) return typeof (statics[r] as Record<string, unknown>)[name] === "function";
    }
    if (receiver.type === "Call" && receiver.callee.type === "Id" && receiver.callee.name === "$" && !bound.has("$")) return proxyMethod;
    return false;
  }
}
