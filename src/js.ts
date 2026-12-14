// A parser and printer for the JavaScript that people write inside n8n's {{ }} expressions.
//
// It covers expressions, not statements: literals (including regex and template literals),
// arrays, objects, member access with ?. , calls, `new`, every unary and binary operator,
// the conditional operator, arrow functions and spread. An arrow function with a block body
// is kept as written (its source text), because n8n expressions rarely contain statements and
// the code generator only needs to look inside expression bodies.

export type Node =
  | { type: "Lit"; raw: string; value: unknown }
  | { type: "Regex"; raw: string }
  | { type: "Tpl"; quasis: string[]; exprs: Node[] }
  | { type: "Id"; name: string }
  | { type: "This" }
  | { type: "Arr"; elements: Array<Node | null> }
  | { type: "Obj"; props: Prop[] }
  | { type: "Member"; object: Node; prop: Node; computed: boolean; optional: boolean }
  | { type: "Call"; callee: Node; args: Node[]; optional: boolean }
  | { type: "New"; callee: Node; args: Node[] | null }
  | { type: "Unary"; op: string; arg: Node }
  | { type: "Update"; op: string; prefix: boolean; arg: Node }
  | { type: "Bin"; op: string; left: Node; right: Node }
  | { type: "Cond"; test: Node; cons: Node; alt: Node }
  | { type: "Assign"; op: string; target: Node; value: Node }
  | { type: "Arrow"; params: string; names: string[]; body: Node | null; block: string | null; async: boolean }
  | { type: "Seq"; exprs: Node[] }
  | { type: "Spread"; arg: Node }
  | { type: "Raw"; code: string };

export type Prop =
  | { kind: "init"; key: Node; computed: boolean; shorthand: boolean; value: Node }
  | { kind: "spread"; value: Node }
  | { kind: "raw"; code: string };

export class JsSyntaxError extends Error {}

type Tok =
  | { t: "num"; v: string; pos: number }
  | { t: "str"; v: string; pos: number }
  | { t: "regex"; v: string; pos: number }
  | { t: "tpl"; quasis: string[]; parts: string[]; pos: number }
  | { t: "id"; v: string; pos: number }
  | { t: "punct"; v: string; pos: number }
  | { t: "eof"; v: ""; pos: number };

const PUNCT = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=",
  "&=", "|=", "^=", "**", "<<", ">>",
  "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~", "?", ":", "=", ".",
];
const ID_START = /[\p{L}\p{Nl}$_]/u;
const ID_PART = /[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$_‌‍]/u;
const KEYWORD_VALUES = new Set(["true", "false", "null", "this"]);

/** Reads `src` from `start` past a quoted string; returns the index after the closing quote. */
function skipString(src: string, start: number): number {
  const q = src[start];
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === q) return i + 1;
    else if (c === "\n" && q !== "`") throw new JsSyntaxError("unterminated string");
    else i++;
  }
  throw new JsSyntaxError("unterminated string");
}

/** Index just past the `}` that closes a `${` opened before `start`, skipping nested code. */
function skipTemplateExpr(src: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"') i = skipString(src, i);
    else if (c === "`") i = skipTemplate(src, i);
    else if (c === "{") { depth++; i++; }
    else if (c === "}") { depth--; i++; if (depth === 0) return i; }
    else i++;
  }
  throw new JsSyntaxError("unterminated template expression");
}

function skipTemplate(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === "`") return i + 1;
    else if (c === "$" && src[i + 1] === "{") i = skipTemplateExpr(src, i + 2);
    else i++;
  }
  throw new JsSyntaxError("unterminated template literal");
}

function regexAllowed(prev: Tok | undefined): boolean {
  if (!prev) return true;
  if (prev.t === "num" || prev.t === "str" || prev.t === "regex" || prev.t === "tpl") return false;
  if (prev.t === "id") return !KEYWORD_VALUES.has(prev.v) && ["typeof", "void", "delete", "in", "instanceof", "new", "return", "await", "of"].includes(prev.v);
  if (prev.t === "punct") return ![")", "]", "}", "++", "--"].includes(prev.v);
  return true;
}

export function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new JsSyntaxError("unterminated comment");
      i = end + 2;
      continue;
    }
    const pos = i;
    if (c === "'" || c === '"') {
      i = skipString(src, i);
      toks.push({ t: "str", v: src.slice(pos, i), pos });
      continue;
    }
    if (c === "`") {
      const quasis: string[] = [];
      const parts: string[] = [];
      let j = i + 1;
      let chunk = j;
      while (true) {
        if (j >= src.length) throw new JsSyntaxError("unterminated template literal");
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "`") { quasis.push(src.slice(chunk, j)); j++; break; }
        if (src[j] === "$" && src[j + 1] === "{") {
          quasis.push(src.slice(chunk, j));
          const end = skipTemplateExpr(src, j + 2);
          parts.push(src.slice(j + 2, end - 1));
          j = end;
          chunk = j;
          continue;
        }
        j++;
      }
      i = j;
      toks.push({ t: "tpl", quasis, parts, pos });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/.exec(src.slice(i));
      if (!m) throw new JsSyntaxError(`bad number at ${i}`);
      i += m[0].length;
      toks.push({ t: "num", v: m[0], pos });
      continue;
    }
    if (ID_START.test(c) || c === "\\") {
      let j = i + 1;
      while (j < src.length && ID_PART.test(src[j])) j++;
      toks.push({ t: "id", v: src.slice(i, j), pos });
      i = j;
      continue;
    }
    if (c === "/" && regexAllowed(toks[toks.length - 1])) {
      let j = i + 1;
      let inClass = false;
      while (true) {
        if (j >= src.length || src[j] === "\n") throw new JsSyntaxError("unterminated regex");
        const d = src[j];
        if (d === "\\") { j += 2; continue; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        j++;
      }
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      toks.push({ t: "regex", v: src.slice(i, j), pos });
      i = j;
      continue;
    }
    const p = PUNCT.find((x) => src.startsWith(x, i));
    if (!p) throw new JsSyntaxError(`unexpected character ${JSON.stringify(c)}`);
    if (p === "?." && /[0-9]/.test(src[i + 2] ?? "")) {
      toks.push({ t: "punct", v: "?", pos });
      i += 1;
      continue;
    }
    toks.push({ t: "punct", v: p, pos });
    i += p.length;
  }
  toks.push({ t: "eof", v: "", pos: src.length });
  return toks;
}

/** The value of a quoted JavaScript string literal, as written in source. */
export function stringValue(raw: string): string {
  const body = raw.slice(1, -1);
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, e: string) => {
    if (e[0] === "u") return String.fromCodePoint(parseInt(e[1] === "{" ? e.slice(2, -1) : e.slice(1), 16));
    if (e[0] === "x") return String.fromCharCode(parseInt(e.slice(1), 16));
    return ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "", "\r\n": "" } as Record<string, string>)[e] ?? e;
  });
}

// Binding powers for binary operators: higher binds tighter.
const BIN: Record<string, number> = {
  "??": 1, "||": 2, "&&": 3, "|": 4, "^": 5, "&": 6,
  "==": 7, "!=": 7, "===": 7, "!==": 7,
  "<": 8, ">": 8, "<=": 8, ">=": 8, instanceof: 8, in: 8,
  "<<": 9, ">>": 9, ">>>": 9, "+": 10, "-": 10, "*": 11, "/": 11, "%": 11, "**": 12,
};
const ASSIGN = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);

class Parser {
  toks: Tok[];
  i = 0;
  src: string;
  constructor(src: string) {
    this.src = src;
    this.toks = tokenize(src);
  }
  peek(o = 0): Tok { return this.toks[Math.min(this.i + o, this.toks.length - 1)]; }
  next(): Tok { return this.toks[this.i++]; }
  is(v: string, o = 0): boolean {
    const t = this.peek(o);
    return (t.t === "punct" || t.t === "id") && t.v === v;
  }
  eat(v: string): boolean {
    if (this.is(v)) { this.i++; return true; }
    return false;
  }
  expect(v: string): void {
    if (!this.eat(v)) {
      const t = this.peek();
      throw new JsSyntaxError(`expected "${v}" but found ${t.t === "eof" ? "the end" : JSON.stringify("v" in t ? t.v : "`")}`);
    }
  }

  program(): Node {
    const e = this.sequence();
    while (this.eat(";")) { /* trailing semicolons are allowed */ }
    if (this.peek().t !== "eof") throw new JsSyntaxError(`unexpected ${JSON.stringify((this.peek() as { v: string }).v)}`);
    return e;
  }

  sequence(): Node {
    const first = this.assign();
    if (!this.is(",")) return first;
    const exprs = [first];
    while (this.eat(",")) exprs.push(this.assign());
    return { type: "Seq", exprs };
  }

  /** Index of the token after the `)` matching the `(` at token index `start`, or -1. */
  matchParen(start: number): number {
    let depth = 0;
    for (let k = start; k < this.toks.length; k++) {
      const t = this.toks[k];
      if (t.t !== "punct") continue;
      if (t.v === "(" || t.v === "[" || t.v === "{") depth++;
      else if (t.v === ")" || t.v === "]" || t.v === "}") {
        depth--;
        if (depth === 0) return k + 1;
      }
    }
    return -1;
  }

  arrowAhead(): boolean {
    const t = this.peek();
    if (t.t === "id" && t.v === "async" && (this.peek(1).t === "id" || this.is("(", 1))) {
      if (this.peek(1).t === "id") return this.is("=>", 2);
      const after = this.matchParen(this.i + 1);
      return after > 0 && this.toks[after]?.t === "punct" && this.toks[after].v === "=>";
    }
    if (t.t === "id" && this.is("=>", 1)) return true;
    if (this.is("(")) {
      const after = this.matchParen(this.i);
      return after > 0 && this.toks[after]?.t === "punct" && this.toks[after].v === "=>";
    }
    return false;
  }

  arrow(): Node {
    const isAsync = this.is("async") && !this.is("=>", 1);
    if (isAsync) this.next();
    let params: string;
    let names: string[];
    if (this.peek().t === "id") {
      params = (this.next() as { v: string }).v;
      names = [params];
    } else {
      const open = this.peek().pos;
      const end = this.matchParen(this.i);
      const close = this.toks[end - 1].pos;
      params = this.src.slice(open, close + 1);
      names = [];
      // Names bound by the parameter list: identifiers not used as property keys or defaults' members.
      for (let k = this.i + 1; k < end - 1; k++) {
        const tk = this.toks[k];
        if (tk.t !== "id") continue;
        const prev = this.toks[k - 1];
        const nxt = this.toks[k + 1];
        if (prev.t === "punct" && prev.v === ".") continue;
        if (nxt.t === "punct" && nxt.v === ":" ) continue;
        if (prev.t === "punct" && prev.v === "=") continue;
        names.push(tk.v);
      }
      this.i = end;
    }
    this.expect("=>");
    if (this.is("{")) {
      const open = this.peek().pos;
      const end = this.matchParen(this.i);
      if (end < 0) throw new JsSyntaxError("unclosed function body");
      const close = this.toks[end - 1].pos;
      this.i = end;
      return { type: "Arrow", params, names, body: null, block: this.src.slice(open, close + 1), async: isAsync };
    }
    return { type: "Arrow", params, names, body: this.assign(), block: null, async: isAsync };
  }

  assign(): Node {
    if (this.arrowAhead()) return this.arrow();
    const left = this.conditional();
    const t = this.peek();
    if (t.t === "punct" && ASSIGN.has(t.v)) {
      this.next();
      return { type: "Assign", op: t.v, target: left, value: this.assign() };
    }
    return left;
  }

  conditional(): Node {
    const test = this.binary(1);
    if (!this.eat("?")) return test;
    const cons = this.assign();
    this.expect(":");
    const alt = this.assign();
    return { type: "Cond", test, cons, alt };
  }

  /** Precedence climbing: parses operators that bind at least as tightly as `minPower`. */
  binary(minPower: number): Node {
    let left = this.unary();
    while (true) {
      const t = this.peek();
      const op = t.t === "punct" || t.t === "id" ? t.v : "";
      const power = Object.hasOwn(BIN, op) ? BIN[op] : undefined;
      if (power === undefined || power < minPower) break;
      this.next();
      const right = this.binary(op === "**" ? power : power + 1);
      left = { type: "Bin", op, left, right };
    }
    return left;
  }

  unary(): Node {
    const t = this.peek();
    if (t.t === "punct" && ["!", "-", "+", "~"].includes(t.v)) {
      this.next();
      return { type: "Unary", op: t.v, arg: this.unary() };
    }
    if (t.t === "punct" && (t.v === "++" || t.v === "--")) {
      this.next();
      return { type: "Update", op: t.v, prefix: true, arg: this.unary() };
    }
    if (t.t === "id" && ["typeof", "void", "delete", "await"].includes(t.v)) {
      this.next();
      return { type: "Unary", op: t.v, arg: this.unary() };
    }
    const e = this.postfix();
    const p = this.peek();
    if (p.t === "punct" && (p.v === "++" || p.v === "--")) {
      this.next();
      return { type: "Update", op: p.v, prefix: false, arg: e };
    }
    return e;
  }

  args(): Node[] {
    const list: Node[] = [];
    this.expect("(");
    while (!this.is(")")) {
      if (this.eat("...")) list.push({ type: "Spread", arg: this.assign() });
      else list.push(this.assign());
      if (!this.eat(",")) break;
    }
    this.expect(")");
    return list;
  }

  postfix(): Node {
    let e: Node;
    if (this.is("new") && this.peek().t === "id") {
      this.next();
      if (this.eat(".")) {
        // new.target: not meaningful in an expression; keep it as written.
        const name = this.next();
        e = { type: "Raw", code: `new.${(name as { v: string }).v}` };
      } else {
        let callee = this.primary();
        while (true) {
          if (this.eat(".")) callee = { type: "Member", object: callee, prop: this.propName(), computed: false, optional: false };
          else if (this.is("[")) {
            this.next();
            const prop = this.sequence();
            this.expect("]");
            callee = { type: "Member", object: callee, prop, computed: true, optional: false };
          } else break;
        }
        e = { type: "New", callee, args: this.is("(") ? this.args() : null };
      }
    } else {
      e = this.primary();
    }
    while (true) {
      if (this.eat(".")) {
        e = { type: "Member", object: e, prop: this.propName(), computed: false, optional: false };
      } else if (this.is("?.")) {
        this.next();
        if (this.is("(")) e = { type: "Call", callee: e, args: this.args(), optional: true };
        else if (this.is("[")) {
          this.next();
          const prop = this.sequence();
          this.expect("]");
          e = { type: "Member", object: e, prop, computed: true, optional: true };
        } else e = { type: "Member", object: e, prop: this.propName(), computed: false, optional: true };
      } else if (this.is("[")) {
        this.next();
        const prop = this.sequence();
        this.expect("]");
        e = { type: "Member", object: e, prop, computed: true, optional: false };
      } else if (this.is("(")) {
        e = { type: "Call", callee: e, args: this.args(), optional: false };
      } else if (this.peek().t === "tpl") {
        // Tagged templates are rare in expressions; keep the tag and template together as written.
        const t = this.next() as Extract<Tok, { t: "tpl" }>;
        e = { type: "Call", callee: e, args: [this.template(t)], optional: false };
      } else break;
    }
    return e;
  }

  propName(): Node {
    const t = this.next();
    if (t.t !== "id") throw new JsSyntaxError("expected a property name after \".\"");
    return { type: "Id", name: t.v };
  }

  template(t: Extract<Tok, { t: "tpl" }>): Node {
    return { type: "Tpl", quasis: t.quasis, exprs: t.parts.map((p) => parseExpression(p)) };
  }

  primary(): Node {
    const t = this.next();
    switch (t.t) {
      case "num": {
        const clean = t.v.replace(/_/g, "");
        return { type: "Lit", raw: t.v, value: clean.endsWith("n") ? BigInt(clean.slice(0, -1)) : Number(clean) };
      }
      case "str":
        return { type: "Lit", raw: t.v, value: stringValue(t.v) };
      case "regex":
        return { type: "Regex", raw: t.v };
      case "tpl":
        return this.template(t);
      case "id":
        if (t.v === "true" || t.v === "false") return { type: "Lit", raw: t.v, value: t.v === "true" };
        if (t.v === "null") return { type: "Lit", raw: "null", value: null };
        if (t.v === "this") return { type: "This" };
        if (t.v === "function") {
          // A function expression: kept as written, like an arrow function with a block body.
          if (this.peek().t === "id") this.next();
          if (!this.is("(")) throw new JsSyntaxError("expected \"(\" after function");
          this.i = this.matchParen(this.i);
          if (this.i < 0 || !this.is("{")) throw new JsSyntaxError("expected a function body");
          const end = this.matchParen(this.i);
          if (end < 0) throw new JsSyntaxError("unclosed function body");
          this.i = end;
          return { type: "Raw", code: this.src.slice(t.pos, this.toks[end - 1].pos + 1) };
        }
        if (t.v === "class") throw new JsSyntaxError("class expressions are not supported");
        return { type: "Id", name: t.v };
      case "punct":
        if (t.v === "(") {
          const e = this.sequence();
          this.expect(")");
          return e;
        }
        if (t.v === "[") {
          const elements: Array<Node | null> = [];
          while (!this.is("]")) {
            if (this.is(",")) { this.next(); elements.push(null); continue; }
            if (this.eat("...")) elements.push({ type: "Spread", arg: this.assign() });
            else elements.push(this.assign());
            if (!this.eat(",")) break;
          }
          this.expect("]");
          return { type: "Arr", elements };
        }
        if (t.v === "{") return this.object(t.pos);
        break;
    }
    throw new JsSyntaxError(t.t === "eof" ? "unexpected end of expression" : `unexpected ${JSON.stringify("v" in t ? t.v : "`")}`);
  }

  object(openPos: number): Node {
    const props: Prop[] = [];
    while (!this.is("}")) {
      if (this.eat("...")) {
        props.push({ kind: "spread", value: this.assign() });
      } else {
        const t = this.peek();
        let key: Node;
        let computed = false;
        if (this.is("[")) {
          this.next();
          key = this.assign();
          this.expect("]");
          computed = true;
        } else if (t.t === "id") {
          this.next();
          key = { type: "Id", name: t.v };
        } else if (t.t === "str" || t.t === "num") {
          this.next();
          key = { type: "Lit", raw: t.v, value: t.t === "str" ? stringValue(t.v) : Number(t.v) };
        } else throw new JsSyntaxError("expected a property name in an object literal");
        if (this.is("(")) {
          // A method (`f() {...}`): keep it as written.
          const start = t.pos;
          this.i = this.matchParen(this.i);
          const end = this.matchParen(this.i);
          if (end < 0) throw new JsSyntaxError("unclosed method body");
          props.push({ kind: "raw", code: this.src.slice(start, this.toks[end - 1].pos + 1) });
          this.i = end;
        } else if (this.eat(":")) {
          props.push({ kind: "init", key, computed, shorthand: false, value: this.assign() });
        } else if (key.type === "Id") {
          props.push({ kind: "init", key, computed: false, shorthand: true, value: { type: "Id", name: key.name } });
        } else throw new JsSyntaxError("expected \":\" in an object literal");
      }
      if (!this.eat(",")) break;
    }
    this.expect("}");
    void openPos;
    return { type: "Obj", props };
  }
}

export function parseExpression(src: string): Node {
  if (!src.trim()) throw new JsSyntaxError("empty expression");
  return new Parser(src).program();
}

// ---------------------------------------------------------------------------------------------
// Printing

const PREC: Record<string, number> = {
  Seq: 0, Arrow: 1, Assign: 1, Cond: 2, Unary: 14, Update: 15, New: 17, Call: 17, Member: 18,
  Lit: 20, Regex: 20, Tpl: 20, Id: 20, This: 20, Arr: 20, Obj: 20, Raw: 20, Spread: 1,
};

function prec(n: Node): number {
  if (n.type === "Bin") return 2 + BIN[n.op];
  if (n.type === "Lit" && typeof n.value === "number" && n.raw.startsWith("-")) return 14;
  return PREC[n.type];
}

function isLogical(op: string): boolean {
  return op === "||" || op === "&&";
}

function wrap(code: string, yes: boolean): string {
  return yes ? `(${code})` : code;
}

export function print(n: Node): string {
  switch (n.type) {
    case "Lit":
    case "Regex":
      return n.raw;
    case "Raw":
      return n.code;
    case "Id":
      return n.name;
    case "This":
      return "this";
    case "Tpl": {
      let out = "`" + n.quasis[0];
      n.exprs.forEach((e, k) => { out += "${" + print(e) + "}" + n.quasis[k + 1]; });
      return out + "`";
    }
    case "Arr":
      return "[" + n.elements.map((e) => (e ? print(e) : "")).join(", ") + (n.elements.at(-1) === null ? "," : "") + "]";
    case "Obj":
      if (!n.props.length) return "{}";
      return "{ " + n.props.map((p) => {
        if (p.kind === "spread") return "..." + printArg(p.value);
        if (p.kind === "raw") return p.code;
        if (p.shorthand) return print(p.key);
        const key = p.computed ? `[${print(p.key)}]` : print(p.key);
        return `${key}: ${printArg(p.value)}`;
      }).join(", ") + " }";
    case "Spread":
      return "..." + printArg(n.arg);
    case "Member": {
      let obj = print(n.object);
      const needs = prec(n.object) < 17 || n.object.type === "Arrow"
        || (n.object.type === "Lit" && typeof n.object.value === "number" && !n.computed && /^\d+$/.test(n.object.raw))
        || (n.object.type === "New" && n.object.args === null)
        || n.object.type === "Obj";
      obj = wrap(obj, needs);
      if (n.computed) return `${obj}${n.optional ? "?." : ""}[${print(n.prop)}]`;
      return `${obj}${n.optional ? "?." : "."}${print(n.prop)}`;
    }
    case "Call": {
      const callee = wrap(print(n.callee), prec(n.callee) < 17 || n.callee.type === "Obj" || (n.callee.type === "New" && n.callee.args === null));
      return `${callee}${n.optional ? "?." : ""}(${n.args.map(printArg).join(", ")})`;
    }
    case "New": {
      const callee = wrap(print(n.callee), n.callee.type === "Call" || prec(n.callee) < 18);
      return `new ${callee}${n.args ? `(${n.args.map(printArg).join(", ")})` : "()"}`;
    }
    case "Unary": {
      const arg = print(n.arg);
      const needs = prec(n.arg) < 14 || (n.arg.type === "Unary" && (n.op === "-" || n.op === "+") && n.arg.op === n.op);
      const sep = /^[a-z]/.test(n.op) ? " " : "";
      const glue = !needs && (n.op === "-" || n.op === "+") && arg.startsWith(n.op) ? " " : sep;
      return `${n.op}${glue}${wrap(arg, needs)}`;
    }
    case "Update":
      return n.prefix ? `${n.op}${wrap(print(n.arg), prec(n.arg) < 15)}` : `${wrap(print(n.arg), prec(n.arg) < 17)}${n.op}`;
    case "Bin": {
      const p = 2 + BIN[n.op];
      const rightAssoc = n.op === "**";
      const mixNullish = (c: Node) => c.type === "Bin" && ((n.op === "??" && isLogical(c.op)) || (isLogical(n.op) && c.op === "??"));
      const lp = prec(n.left);
      const rp = prec(n.right);
      const left = wrap(print(n.left), lp < p || (rightAssoc && lp === p) || mixNullish(n.left) || (n.op === "**" && n.left.type === "Unary"));
      const right = wrap(print(n.right), rp < p || (!rightAssoc && rp === p) || mixNullish(n.right));
      return `${left} ${n.op} ${right}`;
    }
    case "Cond":
      return `${wrap(print(n.test), prec(n.test) <= 2)} ? ${printArg(n.cons)} : ${printArg(n.alt)}`;
    case "Assign":
      return `${print(n.target)} ${n.op} ${printArg(n.value)}`;
    case "Arrow": {
      const params = n.params.startsWith("(") ? n.params : n.params;
      const body = n.block ?? (n.body!.type === "Obj" ? `(${print(n.body!)})` : printArg(n.body!));
      return `${n.async ? "async " : ""}${params} => ${body}`;
    }
    case "Seq":
      return n.exprs.map(printArg).join(", ");
  }
}

/** Prints a node where a single assignment expression is expected (argument, element, property value). */
export function printArg(n: Node): string {
  return wrap(print(n), n.type === "Seq");
}

// ---------------------------------------------------------------------------------------------
// Walking

export function children(n: Node): Node[] {
  switch (n.type) {
    case "Tpl": return n.exprs;
    case "Arr": return n.elements.filter((e): e is Node => e !== null);
    case "Obj": return n.props.flatMap((p) => (p.kind === "init" ? (p.computed ? [p.key, p.value] : [p.value]) : p.kind === "spread" ? [p.value] : []));
    case "Member": return n.computed ? [n.object, n.prop] : [n.object];
    case "Call": return [n.callee, ...n.args];
    case "New": return [n.callee, ...(n.args ?? [])];
    case "Unary": case "Update": case "Spread": return [n.arg];
    case "Bin": return [n.left, n.right];
    case "Cond": return [n.test, n.cons, n.alt];
    case "Assign": return [n.target, n.value];
    case "Arrow": return n.body ? [n.body] : [];
    case "Seq": return n.exprs;
    default: return [];
  }
}

/** Free identifiers of an expression (names not bound by an enclosing arrow function's parameters). */
export function freeNames(n: Node, bound: Set<string> = new Set(), out: Set<string> = new Set()): Set<string> {
  if (n.type === "Id") {
    if (!bound.has(n.name)) out.add(n.name);
    return out;
  }
  if (n.type === "Arrow") {
    const inner = new Set([...bound, ...n.names]);
    if (n.body) freeNames(n.body, inner, out);
    if (n.block) {
      // A block body is kept as text: count the $-variables it mentions.
      for (const m of n.block.matchAll(/(?<![\w$.])\$[A-Za-z_]\w*|(?<![\w$.])\$(?=\s*\()/g)) if (!inner.has(m[0])) out.add(m[0]);
    }
    return out;
  }
  if (n.type === "Obj") {
    for (const p of n.props) {
      if (p.kind === "init") {
        if (p.computed) freeNames(p.key, bound, out);
        freeNames(p.value, bound, out);
      } else if (p.kind === "spread") freeNames(p.value, bound, out);
    }
    return out;
  }
  for (const c of children(n)) freeNames(c, bound, out);
  return out;
}

/** Rebuilds a node with `f` applied bottom-up to every child. */
export function transform(n: Node, f: (n: Node) => Node): Node {
  const t = (c: Node) => transform(c, f);
  let copy: Node;
  switch (n.type) {
    case "Tpl": copy = { ...n, exprs: n.exprs.map(t) }; break;
    case "Arr": copy = { ...n, elements: n.elements.map((e) => (e ? t(e) : null)) }; break;
    case "Obj": copy = { ...n, props: n.props.map((p) => (p.kind === "init" ? { ...p, key: p.computed ? t(p.key) : p.key, value: t(p.value) } : p.kind === "spread" ? { ...p, value: t(p.value) } : p)) }; break;
    case "Member": copy = { ...n, object: t(n.object), prop: n.computed ? t(n.prop) : n.prop }; break;
    case "Call": copy = { ...n, callee: t(n.callee), args: n.args.map(t) }; break;
    case "New": copy = { ...n, callee: t(n.callee), args: n.args ? n.args.map(t) : null }; break;
    case "Unary": case "Update": case "Spread": copy = { ...n, arg: t(n.arg) } as Node; break;
    case "Bin": copy = { ...n, left: t(n.left), right: t(n.right) }; break;
    case "Cond": copy = { ...n, test: t(n.test), cons: t(n.cons), alt: t(n.alt) }; break;
    case "Assign": copy = { ...n, target: t(n.target), value: t(n.value) }; break;
    case "Arrow": copy = { ...n, body: n.body ? t(n.body) : null }; break;
    case "Seq": copy = { ...n, exprs: n.exprs.map(t) }; break;
    default: copy = n;
  }
  return f(copy);
}

/** True when any node in the tree satisfies `pred`. */
export function some(n: Node, pred: (n: Node) => boolean): boolean {
  if (pred(n)) return true;
  if (n.type === "Obj") return n.props.some((p) => (p.kind === "init" ? (p.computed && some(p.key, pred)) || some(p.value, pred) : p.kind === "spread" ? some(p.value, pred) : false));
  return children(n).some((c) => some(c, pred));
}
