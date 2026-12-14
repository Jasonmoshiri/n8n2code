// The n8n nodes that n8n2code translates, written to behave like n8n's own (packages/nodes-base).
// Each function returns a NodeFn; the generated workflow passes in the node's parameters as
// callbacks, so expressions are evaluated per item exactly when n8n would evaluate them.

import { DateTime } from "./datetime.ts";
import {
  cleanup, deepCopy, executeFilter, ExpressionError, FilterError, getPath, isEqual, isObject, MissingSecretError, NodeError, NotPortedError,
  setPath, toPath, unsetPath, validateFieldType,
} from "./core.ts";
import type { Condition, FieldType, FilterOptions, Item, Json, PairedItem, SourceData } from "./core.ts";
import type { NodeContext, NodeFn, Vars } from "./engine.ts";

type PerItem<T> = (v: Vars, itemIndex: number) => T;

function pairedList(p: Item["pairedItem"]): PairedItem[] {
  if (p === undefined) return [];
  if (typeof p === "number") return [{ item: p }];
  return Array.isArray(p) ? p : [p];
}

function fieldsList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  return String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** Wraps an item-level error the way n8n's continueOnFail does for nodes that support it. */
function onItemError(ctx: NodeContext, e: unknown, i: number): Item | null {
  if (ctx.node.onError === "continueRegularOutput" || ctx.node.onError === "continueErrorOutput") {
    return { json: { error: (e as Error).message }, pairedItem: { item: i } };
  }
  if (e instanceof ExpressionError || e instanceof NodeError || e instanceof FilterError) throw e;
  throw new NodeError(ctx.node.name, `${(e as Error).message} [item ${i}]`);
}

// ---------------------------------------------------------------------------------------------
// Triggers and pass-through

/** Webhook, Manual, Schedule and other triggers: the run starts with the items given to it. */
export function trigger(): NodeFn {
  return (input) => [input[0] ?? []];
}

/** n8n's test-only node: emits fixed items. */
export function testData(items: Json[]): NodeFn {
  return () => [items.map((json) => ({ json: deepCopy(json) }))];
}

export function noOp(): NodeFn {
  return (input) => [input[0] ?? []];
}

/** The item a Schedule Trigger emits, in the workflow's time zone. */
export function scheduleItem(at: DateTime = DateTime.now()): Item {
  return {
    json: {
      timestamp: at.toISO(), "Readable date": at.toFormat("MMMM d yyyy, h:mm:ss a"), "Readable time": at.toFormat("h:mm:ss a"),
      "Day of week": at.weekdayLong, Year: at.toFormat("yyyy"), Month: at.monthLong, "Day of month": at.toFormat("dd"),
      Hour: at.toFormat("HH"), Minute: at.toFormat("mm"), Second: at.toFormat("ss"), Timezone: `${at.zoneName} (UTC${at.toFormat("ZZ")})`,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Edit Fields (Set) v3

export interface SetOptions {
  version: number;
  include: "none" | "all" | "selected" | "except";
  includeFields?: string;
  excludeFields?: string;
  dotNotation?: boolean;
  ignoreConversionErrors?: boolean;
  stripBinary?: boolean;
  includeBinary?: boolean;
}

/** One assignment: [name, type, value]. Types are n8n's: string, number, boolean, array, object. */
export type Assignment = [string, string, unknown];

function validateEntry(name: string, type: string, value: unknown, itemIndex: number, ignore: boolean, version: number): [string, unknown] {
  if (version >= 3.2 && (value === undefined || value === null)) return [name, null];
  let v = value;
  if (type === "string") {
    if (version > 3 && (v === undefined || v === null)) {
      if (ignore) return [name, null];
      throw new Error(`'${name}' expects a ${type} but we got ${v === null ? "'null'" : "'undefined'"} [item ${itemIndex}]`);
    }
    v = typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  const r = validateFieldType(name, v, type as FieldType);
  if (!r.valid) {
    if (ignore) return [name, v ?? null];
    throw new Error(`${r.errorMessage} [item ${itemIndex}]`);
  }
  const out = r.newValue;
  if (version >= 3.5 && out !== undefined && out !== null) return [name, deepCopy(out)];
  return [name, out ?? null];
}

function composeItem(input: Item, i: number, fields: Array<[string, unknown]>, o: SetOptions): Item {
  const item: Item = { json: {}, pairedItem: { item: i } };
  const includeBinary = (o.version >= 3.4 && !o.stripBinary && o.include !== "none") || (o.version < 3.4 && !!o.includeBinary);
  if (includeBinary && input.binary !== undefined) item.binary = { ...input.binary };
  const dots = o.dotNotation !== false;
  const set = (obj: Json, k: string, v: unknown) => (dots ? setPath(obj, k, v) : (obj[k] = v));
  switch (o.include) {
    case "all":
      item.json = deepCopy(input.json);
      break;
    case "selected":
      for (const key of fieldsList(o.includeFields)) {
        const value = dots ? getPath(input.json, key) : input.json[key];
        set(item.json, dots && key.includes(".") ? key.split(".").pop()! : key, value);
      }
      break;
    case "except": {
      const data = deepCopy(input.json);
      for (const key of fieldsList(o.excludeFields)) (dots ? unsetPath(data, key) : delete data[key]);
      item.json = data;
      break;
    }
  }
  for (const [k, v] of fields) set(item.json, k, v);
  return item;
}

export function set(o: SetOptions, assignments: PerItem<Assignment[]>): NodeFn {
  return (input, ctx) => {
    const out: Item[] = [];
    (input[0] ?? []).forEach((item, i) => {
      try {
        const fields = cleanup(assignments(ctx.vars(i), i)).map(([n, t, v]) => validateEntry(n, t, v, i, !!o.ignoreConversionErrors, o.version));
        // Later assignments of the same name win, as with Object.fromEntries in n8n.
        const unique = Object.entries(Object.fromEntries(fields));
        out.push(composeItem(item, i, unique, o));
      } catch (e) {
        const r = onItemError(ctx, e, i);
        if (r) out.push(r);
      }
    });
    return [out];
  };
}

/** Edit Fields in "JSON" mode: the JSON text (with expressions already filled in) becomes the item. */
export function setJson(o: SetOptions, json: PerItem<unknown>): NodeFn {
  return (input, ctx) => {
    const out: Item[] = [];
    (input[0] ?? []).forEach((item, i) => {
      try {
        let value = cleanup(json(ctx.vars(i), i));
        if (typeof value === "string") {
          try {
            value = JSON.parse(value);
          } catch {
            throw new Error(`The 'JSON Output' in item ${i} is not strict JSON (n8n repairs such text with the jsonrepair package; n8n2code does not)`);
          }
        }
        if (!isObject(value)) throw new Error(`The 'JSON Output' in item ${i} does not contain a valid JSON object`);
        out.push(composeItem(item, i, Object.entries(value), o));
      } catch (e) {
        const r = onItemError(ctx, e, i);
        if (r) out.push(r);
      }
    });
    return [out];
  };
}

// ---------------------------------------------------------------------------------------------
// If v2, Filter v2, Switch v3

export interface ConditionSet {
  combinator: "and" | "or";
  options: FilterOptions;
  conditions: Condition[];
}

/** If and Filter: items that pass go to output 0, the rest to output 1. */
export function ifNode(rule: PerItem<ConditionSet>): NodeFn {
  return (input, ctx) => {
    const yes: Item[] = [];
    const no: Item[] = [];
    (input[0] ?? []).forEach((item, i) => {
      try {
        const r = cleanup(rule(ctx.vars(i), i));
        (executeFilter(r.combinator, r.conditions, r.options, i, ctx.timezone) ? yes : no).push(item);
      } catch (e) {
        if (ctx.node.onError === "continueRegularOutput" || ctx.node.onError === "continueErrorOutput") no.push(item);
        else throw e instanceof FilterError || e instanceof ExpressionError ? new NodeError(ctx.node.name, (e as Error).message) : e;
      }
    });
    return [yes, no];
  };
}
export const filter = ifNode;

export interface SwitchOptions {
  fallbackOutput?: "none" | "extra" | number;
  allMatchingOutputs?: boolean;
}

/** Switch in "Rules" mode: output i gets the items whose rule i matches. */
export function switchRules(o: SwitchOptions, rules: PerItem<ConditionSet[]>): NodeFn {
  return (input, ctx) => {
    let out: Item[][] = [];
    const items = input[0] ?? [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const list = cleanup(rules(ctx.vars(i), i));
      if (!list.length) continue;
      if (i === 0) {
        out = list.map(() => []);
        if (o.fallbackOutput === "extra") out.push([]);
      }
      let matched = false;
      for (const [k, r] of list.entries()) {
        let pass: boolean;
        try {
          pass = executeFilter(r.combinator, r.conditions, r.options, i, ctx.timezone);
        } catch (e) {
          if (ctx.node.onError === "continueRegularOutput" || ctx.node.onError === "continueErrorOutput") {
            out[0].push({ json: { error: (e as Error).message } });
            pass = false;
            matched = true;
            break;
          }
          throw new NodeError(ctx.node.name, (e as Error).message);
        }
        if (pass) {
          matched = true;
          out[k].push(item);
          if (!o.allMatchingOutputs) break;
        }
      }
      if (!matched && o.fallbackOutput !== undefined && o.fallbackOutput !== "none") {
        if (o.fallbackOutput === "extra") out[out.length - 1].push(item);
        else {
          if (o.fallbackOutput >= out.length) throw new NodeError(ctx.node.name, `The ouput ${o.fallbackOutput} is not allowed`);
          out[o.fallbackOutput].push(item);
        }
      }
    }
    return out.length ? out : [[]];
  };
}

/** Switch in "Expression" mode: an expression picks the output for each item. */
export function switchExpression(outputs: PerItem<number>, choose: PerItem<number>): NodeFn {
  return (input, ctx) => {
    let out: Item[][] = [];
    (input[0] ?? []).forEach((item, i) => {
      const v = ctx.vars(i);
      if (i === 0) out = Array.from({ length: Number(outputs(v, i)) }, () => []);
      const k = Number(choose(v, i));
      if (k === out.length) throw new NodeError(ctx.node.name, `The ouput ${k} is not allowed. Output indexes are zero based, if you want to use the extra output use ${k - 1}`);
      if (k < 0 || k > out.length || !Number.isInteger(k)) throw new NodeError(ctx.node.name, `The ouput ${k} is not allowed. It has to be between 0 and ${out.length - 1}`);
      out[k].push(item);
    });
    return out.length ? out : [[]];
  };
}

// ---------------------------------------------------------------------------------------------
// Merge v3

export interface MergeOptions {
  mode: "append" | "combineByFields" | "combineByPosition" | "combineAll" | "chooseBranch";
  /** combineByFields: pairs of field names to match on. */
  fields?: Array<[string, string]>;
  joinMode?: "keepMatches" | "keepNonMatches" | "keepEverything" | "enrichInput1" | "enrichInput2";
  outputDataFrom?: "both" | "input1" | "input2";
  resolveClash?: "preferLast" | "preferInput1" | "preferInput2" | "addSuffix" | string;
  mergeMode?: "deepMerge" | "shallowMerge";
  overrideEmpty?: boolean;
  fuzzyCompare?: boolean;
  disableDotNotation?: boolean;
  multipleMatches?: "all" | "first";
  includeUnpaired?: boolean;
  /** chooseBranch */
  output?: "specifiedInput" | "empty";
  useDataOfInput?: number;
}

/** lodash merge: plain objects merge recursively, arrays index by index, undefined never overwrites. */
function deepMerge(target: Json, ...sources: unknown[]): Json {
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined && Object.hasOwn(target, k)) continue;
      const t = target[k];
      if (Array.isArray(v)) {
        const base = Array.isArray(t) ? [...t] : isObject(t) ? Object.values(t) : [];
        v.forEach((x, i) => {
          if (x === undefined && i < base.length) return;
          base[i] = (isObject(x) || Array.isArray(x)) && (isObject(base[i]) || Array.isArray(base[i])) ? (Array.isArray(x) ? deepMerge({ ...(base[i] as Json) }, { ...x }) : deepMerge(Array.isArray(base[i]) ? { ...(base[i] as object) } : { ...(base[i] as Json) }, x)) : deepCopy(x);
        });
        target[k] = base;
      } else if (isObject(v)) {
        target[k] = deepMerge(isObject(t) ? { ...t } : {}, v);
      } else {
        target[k] = v;
      }
    }
  }
  return target;
}

function mergeMethod(o: MergeOptions): (target: Json, ...sources: Json[]) => Json {
  const empty = (v: unknown) => v === undefined || v === null || v === "";
  if (o.overrideEmpty) {
    if (o.mergeMode === "shallowMerge") {
      return (t, ...s) => {
        const out = { ...t };
        for (const src of s) for (const [k, v] of Object.entries(src ?? {})) if (!empty(v) || !Object.hasOwn(out, k)) out[k] = empty(v) && Object.hasOwn(out, k) ? out[k] : v;
        return out;
      };
    }
    return (t, ...s) => {
      const out = deepCopy(t);
      for (const src of s) for (const [k, v] of Object.entries(src ?? {})) if (!empty(v)) deepMerge(out, { [k]: v });
      return out;
    };
  }
  if (o.mergeMode === "shallowMerge") return (t, ...s) => Object.assign({}, t, ...s);
  return (t, ...s) => deepMerge({}, t, ...s);
}

function suffixKeys(items: Item[], suffix: string): Item[] {
  return items.map((it) => ({ ...it, json: Object.fromEntries(Object.entries(it.json).map(([k, v]) => [`${k}_${suffix}`, v])) }));
}

function fuzzyEqual(fuzzy: boolean): (a: unknown, b: unknown) => boolean {
  if (!fuzzy) return isEqual;
  const isNull = (x: unknown) => x === null;
  const falsy = (x: unknown) => isNull(x) || x === "" || (Array.isArray(x) && x.length === 0);
  return (a, b) => {
    if (!isNull(a) && !isNull(b) && typeof a === typeof b) return isEqual(a, b);
    if (falsy(a) && falsy(b)) return true;
    if (falsy(a) && b === undefined) return true;
    if (a === undefined && falsy(b)) return true;
    if (typeof a === "number" && typeof b === "string") return a.toString() === b;
    if (typeof a === "string" && typeof b === "number") return a === b.toString();
    const parse = (s: string, o: unknown) => {
      try {
        return isEqual(JSON.parse(s), o);
      } catch {
        return false;
      }
    };
    if (!isNull(a) && typeof a === "object" && typeof b === "string") return parse(b, a);
    if (!isNull(b) && typeof a === "string" && typeof b === "object") return parse(a, b);
    const bs = (x: boolean, s: string) => (x && (s.toLocaleLowerCase() === "true" || s === "1")) || (!x && (s.toLocaleLowerCase() === "false" || s === "0"));
    if (typeof a === "boolean" && typeof b === "string") return bs(a, b);
    if (typeof b === "boolean" && typeof a === "string") return bs(b, a);
    if (typeof a === "boolean" && typeof b === "number") return (a && b === 1) || (!a && b === 0);
    if (typeof b === "boolean" && typeof a === "number") return (b && a === 1) || (!b && a === 0);
    return isEqual(a, b);
  };
}

export function merge(o: MergeOptions): NodeFn {
  return (input) => {
    const inputs = input.map((l) => l ?? []);
    switch (o.mode) {
      case "append":
        return [inputs.flat()];
      case "chooseBranch": {
        if ((o.output ?? "specifiedInput") === "specifiedInput") {
          const k = o.useDataOfInput ?? 1;
          if (k > inputs.length) throw new Error(`Input ${k} doesn't exist`);
          return [inputs[k - 1] ?? []];
        }
        return [[{ json: {}, pairedItem: [...(inputs[0] ?? []), ...(inputs[1] ?? [])].flatMap((it) => pairedList(it.pairedItem)) }]];
      }
      case "combineAll": {
        let [a, b] = inputs;
        if (o.resolveClash === "preferInput1") [a, b] = [b, a];
        if (o.resolveClash === "addSuffix") {
          a = suffixKeys(a ?? [], "1");
          b = suffixKeys(b ?? [], "2");
        }
        if (!a || !b) return [[]];
        const m = mergeMethod(o);
        const out: Item[] = [];
        for (const x of a) for (const y of b) out.push({ json: { ...m(x.json, y.json) }, pairedItem: [x.pairedItem as PairedItem, y.pairedItem as PairedItem] });
        return [out];
      }
      case "combineByPosition": {
        let data = inputs;
        const preferred = o.resolveClash?.startsWith("preferInput") ? Number(o.resolveClash.replace("preferInput", "")) - 1 : data.length - 1;
        const pref = data[preferred] ?? [];
        if (o.resolveClash === "addSuffix") data = data.map((l, k) => suffixKeys(l, String(k + 1)));
        const n = o.includeUnpaired ? Math.max(...data.map((l) => l.length), pref.length) : Math.min(...data.map((l) => l.length), pref.length);
        const m = mergeMethod(o);
        const out: Item[] = [];
        for (let i = 0; i < n; i++) {
          const rest = data.map((l) => l[i] ?? ({} as Item));
          const p = (o.resolveClash === "addSuffix" ? data[preferred]?.[i] : pref[i]) ?? ({} as Item);
          out.push({
            json: { ...m({}, ...rest.map((e) => e.json ?? {}), p.json ?? {}) },
            pairedItem: [...rest.map((e) => e.pairedItem as PairedItem).flat(), p.pairedItem as PairedItem].filter((x) => x !== undefined),
          });
        }
        return [out];
      }
      case "combineByFields":
        return [combineByFields(o, inputs[0] ?? [], inputs[1] ?? [])] as Item[][];
    }
  };
}

function combineByFields(o: MergeOptions, input1: Item[], input2: Item[]): Item[] {
  const fields = o.fields ?? [];
  if (!fields.length || (fields.length === 1 && fields[0][0] === "" && fields[0][1] === "")) {
    throw new Error('You need to define at least one pair of fields in "Fields to Match" to match on');
  }
  const join = o.joinMode ?? "keepMatches";
  const from = o.outputDataFrom ?? "both";
  if (!input1.length || !input2.length) {
    if (!input1.length && join === "keepNonMatches" && from === "input1") return [];
    if (!input2.length && join === "keepNonMatches" && from === "input2") return [];
    if (join === "keepMatches") return [];
    if (join === "enrichInput1" && !input1.length) return [];
    if (join === "enrichInput2" && !input2.length) return [];
    return [...input1, ...input2];
  }
  const eq = fuzzyEqual(!!o.fuzzyCompare);
  const read = (json: Json, f: string) => (o.disableDotNotation ? json[f] : getPath(json, f));
  const matched: Array<{ entry: Item; matches: Item[] }> = [];
  const unmatched1: Item[] = [];
  const hit2 = new Set<number>();
  for (const e1 of input1) {
    const lookup: Json = {};
    for (const [f1, f2] of fields) lookup[f2] = read(e1.json, f1);
    if (Object.values(lookup).some((v) => v === undefined)) {
      unmatched1.push(e1);
      continue;
    }
    const found: Array<{ entry: Item; index: number }> = [];
    for (let i = 0; i < input2.length; i++) {
      if (Object.keys(lookup).every((k) => eq(lookup[k], read(input2[i].json, k)))) {
        found.push({ entry: input2[i], index: i });
        if (o.multipleMatches === "first") break;
      }
    }
    found.forEach((f) => hit2.add(f.index));
    if (!found.length) unmatched1.push(e1);
    else if (from === "both" || join === "enrichInput1" || join === "enrichInput2") found.forEach((f) => matched.push({ entry: e1, matches: [f.entry] }));
    else matched.push({ entry: e1, matches: found.map((f) => f.entry) });
  }
  const matched2 = input2.filter((_, i) => hit2.has(i));
  const unmatched2 = input2.filter((_, i) => !hit2.has(i));
  const mergeMatched = (mode?: string): Item[] => {
    const m = mergeMethod(o);
    let clash = o.resolveClash;
    return matched.map(({ entry, matches }) => {
      if (clash === "addSuffix") {
        const [e] = suffixKeys([entry], "1");
        const ms = suffixKeys(matches, "2");
        return { json: m({ ...e.json }, ...ms.map((x) => x.json)), pairedItem: [...pairedList(entry.pairedItem), ...ms.flatMap((x) => pairedList(x.pairedItem))] };
      }
      clash ??= mode !== "enrichInput2" ? "preferLast" : "preferInput1";
      if (clash === "preferInput1") {
        const [first, ...rest] = matches;
        return { json: m({ ...first.json }, ...rest.map((x) => x.json), entry.json), pairedItem: [...pairedList(first.pairedItem), ...rest.flatMap((x) => pairedList(x.pairedItem)), ...pairedList(entry.pairedItem)] };
      }
      return { json: m({ ...entry.json }, ...matches.map((x) => x.json)), pairedItem: [...pairedList(entry.pairedItem), ...matches.flatMap((x) => pairedList(x.pairedItem))] };
    });
  };
  if (join === "keepMatches" || join === "keepEverything") {
    let out: Item[] = from === "input1" ? matched.map((x) => x.entry) : from === "input2" ? matched2 : mergeMatched();
    if (join === "keepEverything") {
      const u1 = o.resolveClash === "addSuffix" ? suffixKeys(unmatched1, "1") : unmatched1;
      const u2 = o.resolveClash === "addSuffix" ? suffixKeys(unmatched2, "2") : unmatched2;
      out = [...out, ...u1, ...u2];
    }
    return out;
  }
  if (join === "keepNonMatches") {
    if (from === "input1") return unmatched1;
    if (from === "input2") return unmatched2;
    return [
      ...unmatched1.map((e) => ({ ...e, json: { ...e.json, _source: "input1" } })),
      ...unmatched2.map((e) => ({ ...e, json: { ...e.json, _source: "input2" } })),
    ];
  }
  const merged = mergeMatched(join);
  const rest = join === "enrichInput1" ? unmatched1 : unmatched2;
  return [...merged, ...(o.resolveClash === "addSuffix" ? suffixKeys(rest, join === "enrichInput1" ? "1" : "2") : rest)];
}

// ---------------------------------------------------------------------------------------------
// Code (JavaScript)

export type CodeVars = Vars & { items: Item[]; item: Item };

// What a Code node may return, as n8n checks it: its task runner (packages/@n8n/task-runner,
// js-task-runner.ts), then the Code node (nodes/Code/result-validation.ts) with n8n-core's normalizeItems.

const ITEM_KEYS = new Set(["json", "binary", "pairedItem", "error", "index"]);

/** The Code node's own test: a Date is not an object here. */
const codeObject = (v: unknown): v is Json => isObject(v) && !(v instanceof Date);

const codeError = (node: string, message: string, item?: number) =>
  new NodeError(node, item === undefined ? message : `${message} [item ${item}]`);

/** n8n-core's normalizeItems: a lone object is an item when its `json` is truthy; plain objects go under `json`. */
function normalizeItems(result: object, node: string): Json[] {
  const list = (Array.isArray(result) ? result : [(result as Json).json ? result : { json: result }]) as Json[];
  const has = (key: string) => list.map((x) => typeof x === "object" && x !== null && key in x);
  if (has("json").every(Boolean)) return list;
  if (has("json").some(Boolean)) throw new NodeError(node, "Inconsistent item format");
  if (has("binary").every(Boolean)) return list.map(({ binary, ...json }) => ({ json, binary }));
  if (has("binary").some(Boolean)) throw new NodeError(node, "Inconsistent item format");
  return list.map((x) => ({ json: x }));
}

function validateItem(item: Json, index: number, node: string): Item {
  if (!codeObject(item.json)) throw codeError(node, "A 'json' property isn't an object", index);
  if (item.binary !== undefined && !codeObject(item.binary)) throw codeError(node, "A 'binary' property isn't an object", index);
  const out: Item = { json: item.json };
  if (item.binary) out.binary = item.binary as Item["binary"];
  if (item.pairedItem !== undefined) out.pairedItem = item.pairedItem as Item["pairedItem"];
  return out;
}

/** "Run Once for All Items": null gives no items; anything else must be an object or a list of them. */
function allItemsResult(result: unknown, node: string): Item[] {
  if (result === null) return [];
  if (typeof result !== "object") throw codeError(node, "Code doesn't return items properly");
  if (Array.isArray(result)) {
    if (!result.every(codeObject)) throw codeError(node, "Code doesn't return items properly");
    // Once one item uses an item key (json, binary...), every key of every item must be one.
    if (result.some((x) => Object.keys(x).some((k) => ITEM_KEYS.has(k)))) {
      result.forEach((x, i) => {
        const keys = Object.keys(x);
        const unknown = keys.find((k) => !ITEM_KEYS.has(k));
        if (unknown === undefined) return;
        throw keys.some((k) => ITEM_KEYS.has(k)) ? codeError(node, "Invalid output format", i) : codeError(node, `Unknown top-level item key: ${unknown}`, i);
      });
    }
  }
  return normalizeItems(result, node).map((x, i) => validateItem(x, i, node));
}

/** "Run Once for Each Item": a falsy result gives no item; the item's json must be an object. */
function eachItemResult(result: unknown, index: number, node: string): Item | null {
  if (!result) return null;
  let json: unknown = result;
  if (codeObject(result)) {
    if ("json" in result) json = result.json;
    else if ("binary" in result) json = {};
  }
  const item: Json = { json, pairedItem: { item: index } };
  if (codeObject(result) && result.binary) item.binary = result.binary;
  return validateItem(item, index, node);
}

/** A Code node. `mode` is n8n's "Run Once for All Items" ("all") or "Run Once for Each Item" ("each"). */
export function code(mode: "all" | "each", run: (v: CodeVars) => unknown): NodeFn {
  return async (input, ctx) => {
    const items = (input[0] ?? []).map((it) => ({ ...it, json: structuredClone(it.json) }));
    const withItems = (v: Vars, item: Item): CodeVars => Object.assign(Object.create(null), v, { items, item, $input: { ...v.$input, all: () => items, first: () => items[0], last: () => items[items.length - 1], item } }) as CodeVars;
    // With "continue on error" n8n's Code node turns a failure into an item: one for the whole run,
    // or one per failed item in "each" mode, and the other items go on.
    const continues = ctx.node.onError === "continueRegularOutput" || ctx.node.onError === "continueErrorOutput";
    if (mode === "all") {
      if (!items.length) return [[]];
      try {
        const v = withItems(ctx.vars(0), items[0]);
        return [allItemsResult(await run(v), ctx.node.name)];
      } catch (e) {
        if (!continues) throw e;
        return [[{ json: { error: (e as Error).message } }]];
      }
    }
    const out: Item[] = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const v = withItems(ctx.vars(i), items[i]);
        const it = eachItemResult(await run(Object.assign(v, { $json: items[i].json })), i, ctx.node.name);
        if (it) out.push(it);
      } catch (e) {
        if (!continues) throw e;
        out.push({ json: { error: (e as Error).message }, pairedItem: { item: i } });
      }
    }
    return [out];
  };
}

// ---------------------------------------------------------------------------------------------
// Data transformation nodes

export interface SplitOutOptions {
  fields: string;
  include: "noOtherFields" | "allOtherFields" | "selectedOtherFields";
  fieldsToInclude?: string;
  destinationFieldName?: string;
  disableDotNotation?: boolean;
  includeBinary?: boolean;
  version: number;
}

export function splitOut(o: PerItem<SplitOutOptions>): NodeFn {
  return (input, ctx) => {
    const out: Item[] = [];
    (input[0] ?? []).forEach((src, i) => {
      const opt = cleanup(o(ctx.vars(i), i));
      const fields = fieldsList(opt.fields).map((f) => f.replace(/^\$json\./, ""));
      const dests = fieldsList(opt.destinationFieldName);
      const destPaths = opt.version >= 1.1 && !opt.disableDotNotation && dests.length > 0;
      if (dests.length && dests.length !== fields.length) throw new NodeError(ctx.node.name, "If multiple fields to split out are given, the same number of destination fields must be given");
      const multi = fields.length > 1;
      const item = { ...src.json };
      const split: Item[] = [];
      const pending: Array<Array<[string, unknown]>> = [];
      const write = (target: Json, k: number, field: string, value: unknown) => {
        if (destPaths) (pending[k] ??= []).push([field, deepCopy(value)]);
        else target[field] = value;
      };
      fields.forEach((field, fi) => {
        const dest = dests[fi] || "";
        const name = dest || field;
        let entity: unknown;
        if (field === "$binary") entity = Object.entries(src.binary ?? {}).map(([k, v]) => ({ [k]: v }));
        else {
          entity = opt.disableDotNotation ? item[field] : getPath(item, field);
          if (entity === undefined) entity = [];
          if (typeof entity !== "object" || entity === null) entity = [entity];
          if (!Array.isArray(entity)) entity = Object.values(entity as object);
        }
        (entity as unknown[]).forEach((el, k) => {
          split[k] ??= { json: {}, pairedItem: { item: i } };
          if (field === "$binary") {
            split[k].binary ??= {};
            split[k].binary![Object.keys(el as object)[0]] = Object.values(el as object)[0];
            return;
          }
          if (typeof el === "object" && el !== null && opt.include === "noOtherFields" && dest === "" && !multi) {
            split[k] = { json: { ...split[k].json, ...(el as Json) }, pairedItem: { item: i } };
          } else write(split[k].json, k, name, el);
        });
      });
      split.forEach((entry, k) => {
        let it = entry;
        if (opt.include === "allOtherFields") {
          const copy = deepCopy(item);
          for (const f of fields) (opt.disableDotNotation ? delete copy[f] : unsetPath(copy, f));
          it.json = { ...copy, ...entry.json };
        }
        if (opt.include === "selectedOtherFields") {
          const inc = fieldsList(opt.fieldsToInclude);
          if (!inc.length) throw new NodeError(ctx.node.name, "No fields specified");
          for (const f of inc) entry.json[f] = opt.disableDotNotation ? item[f] : getPath(item, f);
          it = entry;
        }
        const writes = pending[k] ?? [];
        if (writes.length) it.json = deepCopy(it.json);
        for (const [f, v] of writes) setPath(it.json, f, v);
        if (opt.includeBinary && src.binary && !it.binary) it.binary = src.binary;
        out.push(it);
      });
    });
    return [out];
  };
}

export interface AggregateOptions {
  aggregate: "aggregateIndividualFields" | "aggregateAllItemData";
  fields?: Array<{ field: string; rename?: boolean; outputFieldName?: string }>;
  disableDotNotation?: boolean;
  mergeLists?: boolean;
  keepMissing?: boolean;
  destinationFieldName?: string;
  fieldsToExclude?: string;
  fieldsToInclude?: string;
  include?: "allFields" | "specifiedFields" | "allFieldsExcept";
}

function ownValue(obj: Json, path: string, noDots = false): unknown {
  if (noDots) return Object.hasOwn(obj, path) ? obj[path] : undefined;
  let cur: unknown = obj;
  for (const k of toPath(path)) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, k)) return undefined;
    cur = (cur as Json)[k];
  }
  return cur;
}

export function aggregate(o: AggregateOptions): NodeFn {
  return (input, ctx) => {
    const items = input[0] ?? [];
    if (o.aggregate === "aggregateIndividualFields") {
      if (!o.fields?.length) throw new NodeError(ctx.node.name, "No fields specified");
      const item: Item = { json: {}, pairedItem: items.map((_, i) => ({ item: i })) };
      const values: Record<string, unknown[]> = {};
      const used: string[] = [];
      for (const { field, rename, outputFieldName } of o.fields) {
        const outName = rename ? outputFieldName ?? field : field;
        if (used.includes(outName)) throw new NodeError(ctx.node.name, `The '${outName}' output field is used more than once`);
        used.push(outName);
        const name = outputFieldName || (!o.disableDotNotation && field.includes(".") ? field.split(".").pop()! : field);
        if (field === "") continue;
        values[name] = [];
        for (const it of items) {
          let v = ownValue(it.json, field, o.disableDotNotation);
          if (!o.keepMissing) {
            if (Array.isArray(v)) v = v.filter((x) => x !== null);
            else if (v === null || v === undefined) continue;
          }
          if (Array.isArray(v) && o.mergeLists) values[name].push(...v);
          else values[name].push(v);
        }
      }
      for (const k of Object.keys(values)) (o.disableDotNotation ? (item.json[k] = values[k]) : setPath(item.json, k, values[k]));
      return [[item]];
    }
    const exclude = fieldsList(o.fieldsToExclude);
    const include = fieldsList(o.fieldsToInclude);
    let rows = items.map((it) => it.json);
    let paired: PairedItem[] = [];
    if (exclude.length || include.length) {
      const kept: Json[] = [];
      rows.forEach((row, i) => {
        let keys = Object.keys(row);
        if (exclude.length) keys = keys.filter((k) => !exclude.includes(k));
        if (include.length) keys = keys.filter((k) => include.includes(k));
        if (!keys.length) return;
        kept.push(Object.fromEntries(keys.map((k) => [k, row[k]])));
        paired.push({ item: i });
      });
      rows = kept;
    } else paired = items.map((_, i) => ({ item: i }));
    return [[{ json: { [o.destinationFieldName ?? "data"]: rows }, pairedItem: paired }]];
  };
}

export function limit(maxItems: number, keep: "firstItems" | "lastItems" = "firstItems"): NodeFn {
  return (input) => {
    const items = input[0] ?? [];
    if (maxItems > items.length) return [items];
    return [keep === "firstItems" ? items.slice(0, maxItems) : items.slice(items.length - maxItems)];
  };
}

export interface SortField {
  fieldName: string;
  order?: "ascending" | "descending";
}

/** Sort in "simple" mode, or "random". */
export function sort(type: "simple" | "random", fields: SortField[] = [], disableDotNotation = false): NodeFn {
  return (input) => {
    const items = [...(input[0] ?? [])];
    if (type === "random") {
      for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
      }
      return [items];
    }
    const read = (it: Item, f: string) => (disableDotNotation ? it.json[f] : getPath(it.json, f));
    items.sort((a, b) => {
      for (const f of fields) {
        const x = read(a, f.fieldName);
        const y = read(b, f.fieldName);
        let r = 0;
        if (typeof x === "string" && typeof y === "string") r = x.localeCompare(y);
        else if (x === y || (x == null && y == null)) r = 0;
        else if (x == null) r = 1;
        else if (y == null) r = -1;
        else r = (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
        if (r !== 0) return f.order === "descending" ? -r : r;
      }
      return 0;
    });
    return [items];
  };
}

/** Remove Duplicates, "Remove Items Repeated Within Current Input". */
export function removeDuplicates(compare: "allFields" | "allFieldsExcept" | "selectedFields", fields = "", disableDotNotation = false): NodeFn {
  return (input) => {
    const items = input[0] ?? [];
    const names = fieldsList(fields);
    const key = (it: Item): unknown => {
      if (compare === "allFields") return it.json;
      if (compare === "allFieldsExcept") {
        const copy = deepCopy(it.json);
        for (const f of names) (disableDotNotation ? delete copy[f] : unsetPath(copy, f));
        return copy;
      }
      return names.map((f) => (disableDotNotation ? it.json[f] : getPath(it.json, f)));
    };
    const kept: Item[] = [];
    const seen: unknown[] = [];
    for (const it of items) {
      const k = key(it);
      if (seen.some((s) => isEqual(s, k))) continue;
      seen.push(k);
      kept.push(it);
    }
    return [kept];
  };
}

/** Loop Over Items (Split in Batches v3): output 0 is "done", output 1 is the next batch. */
export function loopOverItems(batchSize: PerItem<number>, reset: PerItem<boolean> = () => false): NodeFn {
  return (input, ctx) => {
    const items = (input[0] ?? []).slice();
    const s = ctx.state as { items?: Item[]; processed?: Item[]; source?: SourceData };
    const v = ctx.vars(0);
    const size = Number(batchSize(v, 0));
    const ret: Item[] = [];
    const source = ctx.source[0] ?? undefined;
    if (s.items === undefined || reset(v, 0) === true) {
      s.source = source;
      ret.push(...items.splice(0, size));
      s.items = [...items];
      s.processed = [];
    } else {
      ret.push(...s.items.splice(0, size));
      s.processed = [...(s.processed ?? []), ...items.map((it, i) => ({ ...it, pairedItem: { item: i, sourceOverwrite: source } as PairedItem }))];
      for (const it of ret) {
        const list = pairedList(it.pairedItem);
        it.pairedItem = list.length === 0
          ? ({ item: 0, sourceOverwrite: s.source } as PairedItem)
          : list.length === 1 && !Array.isArray(it.pairedItem)
            ? ({ ...list[0], sourceOverwrite: s.source } as PairedItem)
            : (list.map((p) => ({ ...p, sourceOverwrite: s.source })) as PairedItem[]);
      }
    }
    if (!ret.length) return [s.processed ?? [], []];
    return [[], ret];
  };
}

export function wait(ms: number): NodeFn {
  return async (input) => {
    await new Promise((r) => setTimeout(r, ms));
    return [input[0] ?? []];
  };
}

// ---------------------------------------------------------------------------------------------
// HTTP Request v4 and Respond to Webhook

export interface HttpAuth {
  /** header: name/value; bearer: token; basic: user/password; query: name/value */
  type: "header" | "bearer" | "basic" | "query";
  name?: string;
  value?: string;
  token?: string;
  user?: string;
  password?: string;
}

export interface HttpRequest {
  method: string;
  url: string;
  auth?: HttpAuth;
  /** Query parameters; a list keeps repeated names. */
  query?: Record<string, unknown> | Array<[string, unknown]>;
  headers?: Record<string, unknown>;
  /** "json" | "form-urlencoded" | "raw" (a string body with its own content type) */
  bodyType?: "json" | "form-urlencoded" | "raw";
  body?: unknown;
  rawContentType?: string;
  fullResponse?: boolean;
  neverError?: boolean;
  responseFormat?: "autodetect" | "json" | "text";
  outputPropertyName?: string;
  timeout?: number;
}

/** HTTP Request: one call per item; a JSON array response becomes one item per element. */
export function http(request: PerItem<HttpRequest>): NodeFn {
  return async (input, ctx) => {
    const out: Item[] = [];
    const items = input[0] ?? [];
    for (let i = 0; i < items.length; i++) {
      try {
        const r = cleanup(request(ctx.vars(i), i));
        const url = new URL(r.url);
        const query = Array.isArray(r.query) ? r.query : Object.entries((r.query ?? {}) as Json);
        if (r.auth?.type === "query") query.push([r.auth.name ?? "", r.auth.value]);
        for (const [k, v] of query) {
          for (const one of Array.isArray(v) ? v : [v]) if (one !== undefined) url.searchParams.append(k, String(one));
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.headers ?? {})) if (v !== undefined) headers[k] = String(v);
        if (r.auth?.type === "header") headers[(r.auth.name ?? "").toLowerCase()] = r.auth.value ?? "";
        if (r.auth?.type === "bearer") headers.authorization = `Bearer ${r.auth.token ?? ""}`;
        if (r.auth?.type === "basic") headers.authorization = `Basic ${Buffer.from(`${r.auth.user ?? ""}:${r.auth.password ?? ""}`).toString("base64")}`;
        let body: string | undefined;
        if (r.body !== undefined && r.method !== "GET" && r.method !== "HEAD") {
          if (r.bodyType === "form-urlencoded") {
            body = new URLSearchParams(Object.entries(r.body as Json).map(([k, v]) => [k, String(v)])).toString();
            headers["content-type"] ??= "application/x-www-form-urlencoded";
          } else if (r.bodyType === "raw") {
            body = String(r.body);
            if (r.rawContentType) headers["content-type"] ??= r.rawContentType;
          } else {
            body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
            headers["content-type"] ??= "application/json";
          }
        }
        const res = await fetch(url, { method: r.method, headers, body, signal: AbortSignal.timeout(r.timeout ?? 300_000) });
        const raw = await res.text();
        let data: unknown = raw;
        const isJson = r.responseFormat === "json" || (r.responseFormat !== "text" && /json/i.test(res.headers.get("content-type") ?? ""));
        if (isJson && raw) {
          try {
            data = JSON.parse(raw);
          } catch {
            if (r.responseFormat === "json") throw new Error("Response body is not valid JSON");
          }
        }
        if (!res.ok && !r.neverError) throw new Error(`${res.status} - ${raw.slice(0, 500)}`);
        if (r.fullResponse) {
          out.push({ json: { body: data, headers: Object.fromEntries(res.headers), statusCode: res.status, statusMessage: res.statusText }, pairedItem: { item: i } });
        } else if (Array.isArray(data)) {
          for (const el of data) out.push({ json: isObject(el) ? el : { [r.outputPropertyName ?? "data"]: el }, pairedItem: { item: i } });
        } else if (isObject(data)) {
          out.push({ json: data, pairedItem: { item: i } });
        } else {
          out.push({ json: { [r.outputPropertyName ?? "data"]: data }, pairedItem: { item: i } });
        }
      } catch (e) {
        const r = onItemError(ctx, e, i);
        if (r) out.push(r);
      }
    }
    return [out];
  };
}

export interface Respond {
  status?: number;
  headers?: Record<string, string>;
  /** "firstIncomingItem" | "allIncomingItems" | "json" | "text" | "noData" */
  respondWith: string;
  body?: unknown;
}

export function respondToWebhook(spec: PerItem<Respond>): NodeFn {
  return (input, ctx) => {
    const items = input[0] ?? [];
    const r = cleanup(spec(ctx.vars(0), 0));
    let body: unknown;
    switch (r.respondWith) {
      case "allIncomingItems": body = items.map((it) => it.json); break;
      case "firstIncomingItem": body = items[0]?.json; break;
      case "noData": body = ""; break;
      default: body = r.body;
    }
    if (r.respondWith === "json" && typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        throw new NodeError(ctx.node.name, "Invalid JSON in 'Response Body' field");
      }
    }
    ctx.respond(r.status ?? 200, r.headers ?? {}, body);
    return [items];
  };
}

/** A node n8n2code did not translate. Its parameters are worked out (so a person can see what it would
 *  have sent) and it fails, unless a parity test replays its recorded output. */
export function notPorted(type: string, params?: PerItem<unknown>): NodeFn {
  return (input, ctx) => {
    if (params && input[0]?.length) params(ctx.vars(0), 0);
    throw new NotPortedError(ctx.node.name, type);
  };
}

/** Reads an environment variable that holds a credential; fails with a clear message when it is missing. */
export function secret(env: Record<string, string | undefined>, name: string): string {
  const v = env[name];
  if (v === undefined || v === "") throw new MissingSecretError(name);
  return v;
}

/** Edit Fields v3.0-3.2, a field of type Object written as JSON text with {{ }} in it. As in n8n,
 *  the text is read only when the field's value isn't empty: an expression giving null or undefined
 *  goes on as it is (and Edit Fields 3.2 sets null). */
export function objectField(resolved: unknown, text: () => string, itemIndex: number, name: string): unknown {
  if (resolved === undefined || resolved === null) return resolved;
  let value: unknown;
  try {
    value = JSON.parse(text());
  } catch {
    throw new Error(`The entry "${name}" inside 'Fields to Set' in item ${itemIndex} contains invalid JSON`);
  }
  // n8n's parseJsonParameter lets JSON null through: typeof null is "object".
  if (value !== null && !isObject(value)) throw new Error(`The entry "${name}" inside 'Fields to Set' in item ${itemIndex} does not contain a valid JSON object`);
  return value;
}

/** A JSON parameter (JSON body, JSON query): text is parsed, anything else is used as it is. */
export function json(value: unknown, what = "JSON parameter"): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`The ${what} is not valid JSON`);
  }
}
