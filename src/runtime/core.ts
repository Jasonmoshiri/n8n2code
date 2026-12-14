// Items, errors, paths and n8n's type rules: the parts every node and expression shares.

import { DateTime, parseDateTime } from "./datetime.ts";

export type Json = Record<string, unknown>;
export interface PairedItem {
  item: number;
  input?: number;
  /** Set by Loop Over Items: where to continue the walk back instead of the node's own input. */
  sourceOverwrite?: SourceData;
}
export interface Item {
  json: Json;
  binary?: Record<string, unknown>;
  pairedItem?: PairedItem | PairedItem[] | number;
  error?: unknown;
}
export interface SourceData {
  previousNode: string;
  previousNodeOutput?: number;
  previousNodeRun?: number;
}
export interface TaskData {
  startTime: number;
  executionTime: number;
  source: Array<SourceData | null>;
  data: { main: Item[][] };
  error?: { message: string };
  /** Set when a recorded output was replayed instead of running the node. */
  replayed?: boolean;
}
export type RunData = Record<string, TaskData[]>;

/** An error n8n raises from inside an expression: it is never swallowed (n8n's tournament error handler rethrows it). */
export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpressionError";
  }
}

/** An expression feature n8n has and n8n2code does not translate yet. It fails the node loudly instead of giving a wrong value. */
export class UnsupportedError extends ExpressionError {
  constructor(feature: string) {
    super(`${feature} is not supported by n8n2code yet`);
    this.name = "UnsupportedError";
  }
}

/** A credential the compiled workflow reads from the environment is not set. */
export class MissingSecretError extends ExpressionError {
  constructor(name: string) {
    super(`Set the environment variable ${name} (see .env.example)`);
    this.name = "MissingSecretError";
  }
}

/** An error raised by a node; n8n shows it as "<node>: <message>". */
export class NodeError extends Error {
  readonly node: string;
  constructor(node: string, message: string) {
    super(message);
    this.name = "NodeError";
    this.node = node;
  }
}

/** A node that n8n2code did not translate. It only runs when a recording of its output is replayed. */
export class NotPortedError extends Error {
  constructor(node: string, type: string) {
    super(`"${node}" (${type}) was not translated. Write it by hand in workflow.ts, or replay a recorded run.`);
    this.name = "NotPortedError";
  }
}

export function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** n8n's deepCopy: plain JSON-like copy; objects with toJSON (dates) become their JSON form. */
export function deepCopy<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (typeof (v as { toJSON?: unknown }).toJSON === "function" && !(v instanceof Date)) {
    return (v as unknown as { toJSON(): T }).toJSON();
  }
  if (v instanceof Date) return new Date(v.getTime()) as T;
  if (Array.isArray(v)) return v.map(deepCopy) as T;
  const out: Json = {};
  for (const [k, x] of Object.entries(v)) out[k] = deepCopy(x);
  return out as T;
}

/**
 * n8n's cleanupParameterData: after a node parameter is resolved, every DateTime nested inside an
 * object or array becomes its ISO string (a DateTime returned on its own is left as it is).
 * Like n8n, this changes the value in place.
 */
export function cleanup<T>(value: T): T {
  if (value === null || typeof value !== "object" || value instanceof DateTime) return value;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (v instanceof DateTime) obj[key] = v.toString();
    else if (v !== null && typeof v === "object") cleanup(v);
  }
  return value;
}

/** lodash isEqual for JSON-like values (NaN equals NaN, dates compare by time). */
export function isEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof DateTime && b instanceof DateTime) return a.ts === b.ts;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => isEqual(x, bb[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && isEqual((a as Json)[k], (b as Json)[k]));
}

/** lodash toPath: "a.b[0].c" and 'a["b.c"]' into keys. */
export function toPath(path: string): string[] {
  const out: string[] = [];
  const re = /[^.[\]]+|\[(?:(-?\d+(?:\.\d+)?)|(["'])((?:(?!\2)[^\\]|\\.)*?)\2)\]|(?=(?:\.|\[\])(?:\.|\[\]|$))/g;
  if (path.charCodeAt(0) === 46) out.push("");
  path.replace(re, (match, num, quote, sub) => {
    out.push(quote ? sub.replace(/\\(\\)?/g, "$1") : num ?? match);
    return "";
  });
  return out;
}

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  const keys = Object.hasOwn(Object(obj ?? {}), path) ? [path] : toPath(path);
  for (const k of keys) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Json)[k];
  }
  return cur;
}

export function setPath(obj: Json, path: string, value: unknown): void {
  const keys = toPath(path);
  let cur: Json = obj;
  keys.forEach((k, i) => {
    if (i === keys.length - 1) {
      cur[k] = value;
      return;
    }
    const next = cur[k];
    if (next === null || typeof next !== "object") cur[k] = /^(?:0|[1-9]\d*)$/.test(keys[i + 1]) ? [] : {};
    cur = cur[k] as Json;
  });
}

export function unsetPath(obj: Json, path: string): void {
  const keys = toPath(path);
  let cur: unknown = obj;
  for (const k of keys.slice(0, -1)) {
    if (cur === null || typeof cur !== "object") return;
    cur = (cur as Json)[k];
  }
  if (cur !== null && typeof cur === "object") delete (cur as Json)[keys[keys.length - 1]];
}

// ---------------------------------------------------------------------------------------------
// Type conversion (n8n-workflow type-validation.ts)

export type FieldType = "string" | "number" | "boolean" | "array" | "object" | "dateTime" | "time" | "any";

export type Validation = { valid: true; newValue?: unknown } | { valid: false; errorMessage: string };

function describe(v: unknown): string {
  if (typeof v === "object") return v === null ? "'null'" : Array.isArray(v) ? "array" : "object";
  return `'${String(v)}'`;
}

export function tryToParseNumber(v: unknown): number {
  if (Number.isNaN(Number(v))) throw new Error("Failed to parse value to number");
  return Number(v);
}

export function tryToParseString(v: unknown): string {
  if (typeof v === "object") return JSON.stringify(v);
  if (v === undefined) return "";
  return String(v);
}

export function tryToParseBoolean(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && ["true", "false"].includes(v.toLowerCase())) return v.toLowerCase() === "true";
  if (!(typeof v === "string" && v.trim() === "")) {
    const n = Number(v);
    if (n === 0) return false;
    if (n === 1) return true;
  }
  throw new Error("Failed to parse value as boolean");
}

export function tryToParseArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(v));
  } catch {
    try {
      parsed = JSON.parse(String(v).replace(/'/g, '"'));
    } catch {
      throw new Error("Value is not a valid array");
    }
  }
  if (!Array.isArray(parsed)) throw new Error("Value is not a valid array");
  return parsed;
}

export function tryToParseObject(v: unknown): object {
  if (v && typeof v === "object" && !Array.isArray(v)) return v;
  let o: unknown;
  try {
    o = JSON.parse(String(v));
  } catch {
    try {
      // n8n's jsonParse with acceptJSObject: unquoted keys and single quotes are accepted.
      o = JSON.parse(String(v).replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":').replace(/'/g, '"'));
    } catch {
      throw new Error("Value is not a valid object");
    }
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new Error("Value is not a valid object");
  return o;
}

export function validateFieldType(
  name: string,
  value: unknown,
  type: FieldType,
  options: { strict?: boolean; parseStrings?: boolean; zone?: string } = {},
): Validation {
  if (value === null || value === undefined) return { valid: true };
  const strict = options.strict ?? false;
  const msg = `'${name}' expects a ${type} but we got ${describe(value)}`;
  try {
    switch (type.toLowerCase()) {
      case "string":
        if (!options.parseStrings) return { valid: true, newValue: value };
        if (strict && typeof value !== "string") return { valid: false, errorMessage: msg };
        return { valid: true, newValue: tryToParseString(value) };
      case "number":
        if (strict && typeof value !== "number") return { valid: false, errorMessage: msg };
        return { valid: true, newValue: tryToParseNumber(value) };
      case "boolean":
        if (strict && typeof value !== "boolean") return { valid: false, errorMessage: msg };
        return { valid: true, newValue: tryToParseBoolean(value) };
      case "datetime": {
        const d = parseDateTime(value, options.zone);
        if (!d) return { valid: false, errorMessage: msg };
        return { valid: true, newValue: d };
      }
      case "time":
        if (!/^\d{2}:\d{2}(:\d{2})?((-|\+)\d{4})?((-|\+)\d{1,2}(:\d{2})?)?$/s.test(String(value))) {
          return { valid: false, errorMessage: `'${name}' expects time (hh:mm:(:ss)) but we got ${describe(value)}.` };
        }
        return { valid: true, newValue: String(value) };
      case "object":
        if (strict && (value === null || typeof value !== "object")) return { valid: false, errorMessage: msg };
        return { valid: true, newValue: tryToParseObject(value) };
      case "array":
        if (strict && !Array.isArray(value)) return { valid: false, errorMessage: msg };
        return { valid: true, newValue: tryToParseArray(value) };
      default:
        return { valid: true, newValue: value };
    }
  } catch {
    return { valid: false, errorMessage: msg };
  }
}

// ---------------------------------------------------------------------------------------------
// Conditions (n8n-workflow filter-parameter.ts), used by If v2, Filter v2 and Switch v3

export interface Condition {
  /** "<type>:<operation>", for example "number:gt" or "string:contains". */
  op: string;
  left: unknown;
  right?: unknown;
  /** Type of the right value when it differs from the left (array length checks use number). */
  rightType?: string;
  singleValue?: boolean;
}
export interface FilterOptions {
  caseSensitive?: boolean;
  typeValidation?: "strict" | "loose";
  version?: number;
}

export class FilterError extends Error {}

const SINGLE = new Set(["exists", "notExists", "empty", "notEmpty", "true", "false"]);

function parseFilterValue(value: unknown, type: string, strict: boolean, version: number, zone?: string): Validation {
  if (type === "any" || value === null || value === undefined) return { valid: true, newValue: value };
  if (type === "boolean" && !strict) {
    if (version >= 2) {
      const r = validateFieldType("filter", value, "boolean");
      if (r.valid) return r;
    }
    return { valid: true, newValue: Boolean(value) };
  }
  if (type === "number") {
    if (Number.isNaN(value)) return { valid: true, newValue: value };
    const emptyString = typeof value === "string" && value.trim() === "";
    const emptyArray = Array.isArray(value) && value.length === 0;
    if ((emptyString || emptyArray) && version >= 3) return { valid: true, newValue: null };
  }
  return validateFieldType("filter", value, type as FieldType, { strict, parseStrings: true, zone });
}

function article(noun: string): string {
  return ("aeiou".includes(noun.charAt(0)) ? "an " : "a ") + noun;
}

/** Splits a "/pattern/flags" literal; anything else is a plain pattern. */
function parseRegex(text: string, ignoreCase: boolean): RegExp {
  const m = /^\/(.*)\/([gimsuyd]*)$/s.exec(text);
  const source = m ? m[1] : text;
  let flags = m ? m[2] : "";
  if (ignoreCase && !flags.includes("i")) flags += "i";
  return new RegExp(source, flags);
}

export function executeCondition(c: Condition, options: FilterOptions, index = 0, itemIndex = 0, zone?: string): boolean {
  const [type, operation] = c.op.split(":");
  const strict = options.typeValidation === "strict";
  const version = options.version ?? 1;
  const rightType = c.rightType ?? type;
  const left = parseFilterValue(c.left, type, strict, version, zone);
  const right = parseFilterValue(c.right, rightType, strict, version, zone);
  const rightOk = right.valid || !!c.singleValue || SINGLE.has(operation);
  const suffix = `[condition ${index}, item ${itemIndex}]`;
  const bad = (t: string, from: unknown) =>
    strict
      ? `Wrong type: '${String(from)}' is ${article(typeof from)} but was expecting ${article(t)} ${suffix}`
      : `Conversion error: the ${typeof from} '${String(from)}' can't be converted to ${article(t)} ${suffix}`;
  if (!left.valid && !rightOk && typeof c.left === typeof c.right) {
    throw new FilterError(`Comparison type expects ${article(type)} but both fields are ${article(typeof c.left)}`);
  }
  if (!left.valid) throw new FilterError(bad(type, c.left));
  if (!rightOk) throw new FilterError(bad(rightType, c.right));

  let lv = left.valid ? left.newValue : undefined;
  let rv = right.valid ? right.newValue : undefined;
  const exists = lv !== undefined && lv !== null && !Number.isNaN(lv);
  if (operation === "exists") return exists;
  if (operation === "notExists") return !exists;
  const ignoreCase = !options.caseSensitive;
  const isRegex = operation === "regex" || operation === "notRegex";
  const regexFlag = ignoreCase && version >= 4 && isRegex;

  switch (type) {
    case "string": {
      if (ignoreCase) {
        if (typeof lv === "string" && !regexFlag) lv = lv.toLocaleLowerCase();
        if (typeof rv === "string" && !isRegex) rv = rv.toLocaleLowerCase();
      }
      const l = (lv ?? "") as string;
      const r = (rv ?? "") as string;
      switch (operation) {
        case "empty": return l.length === 0;
        case "notEmpty": return l.length !== 0;
        case "equals": return l === r;
        case "notEquals": return l !== r;
        case "contains": return l.includes(r);
        case "notContains": return !l.includes(r);
        case "startsWith": return l.startsWith(r);
        case "notStartsWith": return !l.startsWith(r);
        case "endsWith": return l.endsWith(r);
        case "notEndsWith": return !l.endsWith(r);
        case "regex": return parseRegex(r, regexFlag).test(l);
        case "notRegex": return !parseRegex(r, regexFlag).test(l);
      }
      break;
    }
    case "number": {
      const l = lv as number;
      const r = rv as number;
      switch (operation) {
        case "empty": return !exists;
        case "notEmpty": return exists;
        case "equals": return l === r;
        case "notEquals": return l !== r;
        case "gt": return l > r;
        case "lt": return l < r;
        case "gte": return l >= r;
        case "lte": return l <= r;
      }
      break;
    }
    case "dateTime": {
      if (operation === "empty") return !exists;
      if (operation === "notEmpty") return exists;
      const l = lv as DateTime | undefined;
      const r = rv as DateTime | undefined;
      if (!l || !r) return false;
      switch (operation) {
        case "equals": return l.toMillis() === r.toMillis();
        case "notEquals": return l.toMillis() !== r.toMillis();
        case "after": return l.toMillis() > r.toMillis();
        case "before": return l.toMillis() < r.toMillis();
        case "afterOrEquals": return l.toMillis() >= r.toMillis();
        case "beforeOrEquals": return l.toMillis() <= r.toMillis();
      }
      break;
    }
    case "boolean": {
      switch (operation) {
        case "empty": return !exists;
        case "notEmpty": return exists;
        case "true": return lv as boolean;
        case "false": return !lv;
        case "equals": return lv === rv;
        case "notEquals": return lv !== rv;
      }
      break;
    }
    case "array": {
      const l = (lv ?? []) as unknown[];
      const n = rv as number;
      const contains = () =>
        ignoreCase && typeof rv === "string"
          ? l.some((x) => typeof x === "string" && x.toLocaleLowerCase() === (rv as string).toLocaleLowerCase())
          : l.includes(rv);
      switch (operation) {
        case "contains": return contains();
        case "notContains": return !contains();
        case "lengthEquals": return l.length === n;
        case "lengthNotEquals": return l.length !== n;
        case "lengthGt": return l.length > n;
        case "lengthLt": return l.length < n;
        case "lengthGte": return l.length >= n;
        case "lengthLte": return l.length <= n;
        case "empty": return l.length === 0;
        case "notEmpty": return l.length !== 0;
      }
      break;
    }
    case "object": {
      if (operation === "empty") return !lv || Object.keys(lv as object).length === 0;
      if (operation === "notEmpty") return !!lv && Object.keys(lv as object).length !== 0;
      break;
    }
  }
  return false;
}

export function executeFilter(combinator: "and" | "or", conditions: Condition[], options: FilterOptions, itemIndex = 0, zone?: string): boolean {
  const pass = (c: Condition, i: number) => executeCondition(c, options, i, itemIndex, zone);
  return combinator === "or" ? conditions.some(pass) : conditions.every(pass);
}
