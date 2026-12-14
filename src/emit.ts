// One emitter per n8n node type: reads the node's parameters the way n8n does (with n8n's
// defaults for parameters the workflow file leaves out) and writes the runtime call that does
// the same work.

import { compileValue, type Context, hasExpression, isExpression, newContext, propertyKey, VARS } from "./template.ts";
import { envName, type Secrets } from "./secrets.ts";

export type Json = Record<string, unknown>;

export interface N8nNode {
  id?: string;
  name: string;
  type: string;
  typeVersion: number;
  position?: [number, number];
  parameters?: Json;
  credentials?: Record<string, { id?: string; name?: string }>;
  disabled?: boolean;
  executeOnce?: boolean;
  alwaysOutputData?: boolean;
  onError?: string;
  continueOnFail?: boolean;
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
}

/** translated: runs here as in n8n. external: runs here but talks to the outside world (parity tests replay it). stub: not translated. */
export type Status = "translated" | "external" | "stub";

export interface Emitted {
  /** Source of the expression that builds the node function (`n.set(...)`). */
  code: string;
  status: Status;
  meta: Json;
  notes: string[];
  helpers: Set<string>;
}

export interface CodeFunction {
  name: string;
  node: string;
  mode: "all" | "each";
  params: string[];
  body: string;
}

type Widen<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T;

const isTrigger = (type: string) => /trigger$/i.test(type) || type === "n8n-nodes-base.webhook" || type === "n8n-nodes-base.start";

export class NodeEmitter {
  readonly node: N8nNode;
  readonly p: Json;
  readonly v: number;
  readonly notes: string[] = [];
  readonly helpers = new Set<string>();
  readonly meta: Json = {};
  private readonly secrets: Secrets;
  private readonly codeFns: CodeFunction[];

  constructor(node: N8nNode, secrets: Secrets, codeFns: CodeFunction[]) {
    this.node = node;
    this.v = node.typeVersion ?? 1;
    this.secrets = secrets;
    this.codeFns = codeFns;
    this.p = secrets.scrub(node.parameters ?? {}, `"${node.name}"`) as Json;
  }

  /** A top-level parameter, or n8n's default for it. */
  get<T>(name: string, fallback: T): Widen<T> {
    return (this.p[name] === undefined ? fallback : this.p[name]) as Widen<T>;
  }

  note(message: string): void {
    if (!this.notes.includes(message)) this.notes.push(message);
  }

  /** A per-item function `({ $json, ... }) => <value>` for a value that may hold expressions. */
  fn(where: string, build: (cx: Context) => string): string {
    const cx = newContext(where);
    const body = build(cx);
    this.absorb(cx);
    const vars = [...cx.vars].sort();
    const params = vars.length ? `{ ${vars.join(", ")} }` : "";
    return `(${params}) => ${body.startsWith("{") ? `(${body})` : body}`;
  }

  value(value: unknown, where: string, indent = "  "): string {
    const cx = newContext(where);
    const code = compileValue(value, cx, indent);
    this.absorb(cx);
    if (cx.vars.size) throw new Error(`internal: ${where} uses item variables but was compiled as a constant`);
    return code;
  }

  absorb(cx: Context): void {
    for (const h of cx.helpers) this.helpers.add(h);
    for (const n of cx.notes) this.note(n);
  }

  /** Parameters that must not hold expressions here (n8n reads them once, not per item). */
  constant(names: string[]): boolean {
    const bad = names.filter((n) => hasExpression(this.p[n]));
    if (bad.length) this.note(`uses an expression in ${bad.join(", ")}, which n8n2code only supports as a fixed value`);
    return !bad.length;
  }

  stub(why: string): Emitted {
    this.note(why);
    const hasParams = Object.keys(this.p).length > 0;
    const params = hasParams ? this.fn("parameters", (cx) => compileValue(this.p, cx, "  ")) : "";
    return this.done(`n.notPorted(${JSON.stringify(this.node.type)}${params ? `, ${params}` : ""})`, "stub");
  }

  done(code: string, status: Status): Emitted {
    return { code, status, meta: this.meta, notes: this.notes, helpers: this.helpers };
  }

  emit(): Emitted {
    const t = this.node.type;
    const e = EMITTERS[t];
    if (e) return e(this);
    if (isTrigger(t)) return trigger(this);
    return this.stub(`${t} v${this.v} is not translated: replay its recorded output, or write it by hand`);
  }

  addCode(fn: Omit<CodeFunction, "name">): string {
    const base = this.node.name.replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : "")).replace(/^[^A-Za-z_$]+/, "");
    let name = base ? base.charAt(0).toLowerCase() + base.slice(1) : "codeNode";
    for (let k = 2; this.codeFns.some((f) => f.name === name); k++) name = `${base.charAt(0).toLowerCase() + base.slice(1)}${k}`;
    this.codeFns.push({ ...fn, name });
    return name;
  }

  secretName(base: string, why: string): string {
    return this.secrets.claim(base, `"${this.node.name}"`, why);
  }

  scrubCode(code: string): string {
    return this.secrets.scrubCode(code, `"${this.node.name}" code`);
  }
}

// ---------------------------------------------------------------------------------------------

function trigger(e: NodeEmitter): Emitted {
  e.meta.external = true;
  if (e.node.type === "n8n-nodes-base.webhook") {
    const mode = e.get("responseMode", "onReceived");
    const method = e.get("httpMethod", "GET");
    e.note(`webhook ${method} /${String(e.get("path", ""))}: run.ts feeds it the request you give it`);
    if (mode === "responseNode") e.note("answers through a Respond to Webhook node");
  } else if (e.node.type !== "n8n-nodes-base.manualTrigger") {
    e.note("a trigger: its items come from outside, so run.ts and parity tests supply them");
  }
  return e.done("n.trigger()", "external");
}

const SINGLE_VALUE = new Set(["exists", "notExists", "empty", "notEmpty", "true", "false"]);

/** A filter parameter (If v2, Filter v2, Switch v3 rules) as a ConditionSet. */
function conditionSet(value: unknown, cx: Context, indent: string): string {
  const f = (value ?? {}) as Json;
  const options = { caseSensitive: true, leftValue: "", typeValidation: "strict", version: 1, ...((f.options ?? {}) as Json) };
  delete (options as Json).leftValue;
  const inner = indent + "  ";
  const conditions = ((f.conditions ?? []) as Json[]).map((c, k) => {
    const op = (c.operator ?? {}) as Json;
    const operation = String(op.operation ?? "equals");
    const where = cx.where;
    const parts = [`op: ${JSON.stringify(`${op.type ?? "string"}:${operation}`)}`];
    cx.where = `${where}.conditions[${k}].leftValue`;
    parts.push(`left: ${compileValue(c.leftValue, cx, inner)}`);
    if (!SINGLE_VALUE.has(operation)) {
      cx.where = `${where}.conditions[${k}].rightValue`;
      parts.push(`right: ${compileValue(c.rightValue, cx, inner)}`);
    }
    cx.where = where;
    if (op.rightType) parts.push(`rightType: ${JSON.stringify(op.rightType)}`);
    if (op.singleValue) parts.push("singleValue: true");
    return `${inner}{ ${parts.join(", ")} },`;
  });
  const opts = compileValue(options, cx, inner);
  return `{\n${inner}combinator: ${JSON.stringify(f.combinator ?? "and")},\n${inner}options: ${opts},\n${inner}conditions: [\n${conditions.map((c) => "  " + c).join("\n")}\n${inner}],\n${indent}}`;
}

function setNode(e: NodeEmitter): Emitted {
  if (e.v < 3) return e.stub(`Edit Fields (Set) v${e.v} is not translated yet (v3 and later are)`);
  const mode = e.get("mode", "manual");
  if (!e.constant(["include", "includeOtherFields", "includeFields", "excludeFields", "options"])) return e.stub("Edit Fields with expressions in its include options");
  const options = e.get<Json>("options", {});
  const include = e.v >= 3.3 ? (e.get("includeOtherFields", false) ? e.get("include", "all") : "none") : e.get("include", "all");
  const o: Json = { version: e.v, include };
  if (include === "selected") o.includeFields = e.get("includeFields", "");
  if (include === "except") o.excludeFields = e.get("excludeFields", "");
  for (const k of ["dotNotation", "ignoreConversionErrors", "stripBinary", "includeBinary"]) if (options[k] !== undefined) o[k] = options[k];
  const opts = e.value(o, "options", "  ");
  if (mode === "raw") {
    const json = e.get("jsonOutput", '{\n  "my_field_1": "value",\n  "my_field_2": 1\n}\n');
    const body = e.fn("jsonOutput", (cx) => (isExpression(json) ? rawTemplate(json.replace(/^=+/, ""), cx) : compileValue(json, cx)));
    return e.done(`n.setJson(${opts}, ${body})`, "translated");
  }
  let entries: Array<{ name: unknown; type: string; value: unknown; raw?: boolean }>;
  if (e.v >= 3.3) {
    const list = (e.get<Json>("assignments", {}).assignments ?? []) as Json[];
    if (list.some((a) => a.type === "binary")) return e.stub("Edit Fields with a binary field is not translated yet");
    entries = list.map((a) => ({ name: a.name ?? "", type: String(a.type ?? "string"), value: a.value }));
  } else {
    const list = (e.get<Json>("fields", {}).values ?? []) as Json[];
    entries = list.map((f) => {
      const type = String(f.type ?? "stringValue");
      const value = f[type];
      return { name: f.name ?? "", type: type.replace("Value", ""), value, raw: type === "objectValue" && typeof value === "string" && value.startsWith("=") };
    });
  }
  const assignments = e.fn("assignments", (cx) => {
    const rows = entries.map((a, k) => {
      cx.where = `assignments[${k}]`;
      const value = a.raw
        ? (cx.helpers.add("raw"), cx.vars.add("$itemIndex"), `n.objectField(${compileValue(a.value, cx)}, () => ${rawTemplate(String(a.value).replace(/^=+/, ""), cx)}, $itemIndex, ${compileValue(a.name, cx)})`)
        : compileValue(a.value, cx, "  ");
      return `  [${compileValue(a.name, cx)}, ${JSON.stringify(a.type)}, ${value}],`;
    });
    return rows.length ? `[\n${rows.join("\n")}\n]` : "[]";
  });
  return e.done(`n.set(${opts}, ${assignments})`, "translated");
}

/** n8n's resolveRawData: each {{ }} is evaluated and put into the text (raw`...`). */
function rawTemplate(text: string, cx: Context): string {
  const parts: string[] = [];
  let last = 0;
  for (const m of text.matchAll(/{{[\s\S]*?}}/g)) {
    parts.push(escapeTemplate(text.slice(last, m.index)));
    parts.push("${" + compileValue("=" + m[0], cx) + "}");
    last = m.index! + m[0].length;
  }
  parts.push(escapeTemplate(text.slice(last)));
  cx.helpers.add("raw");
  return "raw`" + parts.join("") + "`";
}

function escapeTemplate(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

function ifNode(e: NodeEmitter, fnName: "ifNode" | "filter"): Emitted {
  if (e.v < 2) return e.stub(`${fnName === "filter" ? "Filter" : "If"} v${e.v} is not translated yet (v2 and later are)`);
  const rule = e.fn("conditions", (cx) => conditionSet(e.p.conditions, cx, ""));
  return e.done(`n.${fnName}(${rule})`, "translated");
}

function switchNode(e: NodeEmitter): Emitted {
  if (e.v < 3) return e.stub(`Switch v${e.v} is not translated yet (v3 and later are)`);
  const mode = e.get("mode", "rules");
  if (mode === "expression") {
    const outputs = e.fn("numberOutputs", (cx) => compileValue(e.get("numberOutputs", 4), cx));
    const choose = e.fn("output", (cx) => compileValue(e.get("output", "={{}}"), cx));
    return e.done(`n.switchExpression(${outputs}, ${choose})`, "translated");
  }
  if (!e.constant(["options"])) return e.stub("Switch with expressions in its options");
  const options = e.get<Json>("options", {});
  const o: Json = {};
  if (options.fallbackOutput !== undefined) o.fallbackOutput = options.fallbackOutput;
  if (options.allMatchingOutputs !== undefined) o.allMatchingOutputs = options.allMatchingOutputs;
  const defaultRules = { values: [{ conditions: { options: { caseSensitive: true, leftValue: "", typeValidation: "strict" }, conditions: [{ leftValue: "", rightValue: "", operator: { type: "string", operation: "equals" } }], combinator: "and" } }] };
  const rules = (e.get<Json>("rules", defaultRules).values ?? []) as Json[];
  const body = e.fn("rules", (cx) => `[\n${rules.map((r, k) => {
    cx.where = `rules[${k}]`;
    return `  ${conditionSet(r.conditions, cx, "  ")},`;
  }).join("\n")}\n]`);
  return e.done(`n.switchRules(${e.value(o, "options")}, ${body})`, "translated");
}

function mergeNode(e: NodeEmitter): Emitted {
  if (e.v < 3) return e.stub(`Merge v${e.v} is not translated yet (v3 and later are)`);
  if (!e.constant(["mode", "combineBy", "options", "fieldsToMatchString", "mergeByFields", "joinMode", "outputDataFrom", "output", "useDataOfInput"])) {
    return e.stub("Merge with expressions in its settings");
  }
  const mode = e.get("mode", "append");
  e.meta.requiredInputs = mode === "chooseBranch" ? [0, 1] : 1;
  const options = e.get<Json>("options", {});
  const clash = ((options.clashHandling as Json | undefined)?.values ?? {}) as Json;
  const o: Json = {};
  if (mode === "append") o.mode = "append";
  else if (mode === "chooseBranch") {
    o.mode = "chooseBranch";
    o.output = e.get("output", "specifiedInput");
    o.useDataOfInput = e.get("useDataOfInput", 1);
  } else if (mode === "combine") {
    const by = e.get("combineBy", "combineByFields");
    o.mode = by;
    if (by === "combineByFields") {
      const fields = e.get("advanced", false)
        ? ((e.get<Json>("mergeByFields", { values: [{ field1: "", field2: "" }] }).values ?? []) as Json[]).map((f) => [String(f.field1 ?? ""), String(f.field2 ?? "")])
        : String(e.get("fieldsToMatchString", "")).split(",").map((f) => [f.trim(), f.trim()]);
      o.fields = fields;
      o.joinMode = e.get("joinMode", "keepMatches");
      o.outputDataFrom = e.get("outputDataFrom", "both");
    }
    for (const k of ["fuzzyCompare", "disableDotNotation", "multipleMatches", "includeUnpaired"]) if (options[k] !== undefined) o[k] = options[k];
    for (const k of ["resolveClash", "mergeMode", "overrideEmpty"]) if (clash[k] !== undefined) o[k] = clash[k];
  } else {
    return e.stub(`Merge in "${mode}" mode is not translated yet`);
  }
  return e.done(`n.merge(${e.value(o, "options")})`, "translated");
}

const CODE_VARS = new Set([...VARS, "items", "item"]);

function codeNode(e: NodeEmitter): Emitted {
  const language = e.get("language", "javaScript");
  if (language !== "javaScript") return e.stub(`a ${language} Code node is not translated (JavaScript ones are)`);
  const mode = e.get("mode", "runOnceForAllItems") === "runOnceForEachItem" ? "each" : "all";
  const raw = String(e.get("jsCode", ""));
  const body = e.scrubCode(raw);
  const declared = new Set<string>();
  for (const m of body.matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of body.matchAll(/\b(?:const|let|var)\s*[{[]([^}\]=]*)[}\]]\s*=/g)) for (const n of m[1].split(/[,\s:]+/)) if (n) declared.add(n.replace(/^\.\.\./, ""));
  const used = new Set<string>();
  for (const m of body.matchAll(/(?<![\w$.])(\$[A-Za-z_]\w*|\$(?=\s*\()|[A-Za-z_]\w*)/g)) {
    const name = m[1];
    if (CODE_VARS.has(name) && !declared.has(name)) used.add(name);
    else if (name.startsWith("$") && !CODE_VARS.has(name) && !declared.has(name)) e.note(`the code uses ${name}, which n8n2code does not provide; it fails when it gets there`);
  }
  if (/\brequire\s*\(/.test(body)) e.note("the code calls require(): n8n only allows modules its admin lists; check them here");
  const name = e.addCode({ node: e.node.name, mode, params: [...used].sort(), body });
  e.helpers.add("code");
  return e.done(`n.code(${JSON.stringify(mode)}, code.${name})`, "translated");
}

function splitOutNode(e: NodeEmitter): Emitted {
  const options = e.get<Json>("options", {});
  const o: Json = { version: e.v, fields: e.get("fieldToSplitOut", ""), include: e.get("include", "noOtherFields") };
  if (o.include === "selectedOtherFields") o.fieldsToInclude = e.get("fieldsToInclude", "");
  for (const k of ["destinationFieldName", "disableDotNotation", "includeBinary"]) if (options[k] !== undefined) o[k] = options[k];
  return e.done(`n.splitOut(${e.fn("parameters", (cx) => compileValue(o, cx, ""))})`, "translated");
}

function aggregateNode(e: NodeEmitter): Emitted {
  if (!e.constant(Object.keys(e.p))) return e.stub("Aggregate with expressions in its settings");
  const options = e.get<Json>("options", {});
  if (options.includeBinaries) return e.stub("Aggregate with binary data is not translated yet");
  const o: Json = { aggregate: e.get("aggregate", "aggregateIndividualFields") };
  if (o.aggregate === "aggregateIndividualFields") {
    o.fields = ((e.get<Json>("fieldsToAggregate", {}).fieldToAggregate ?? []) as Json[]).map((f) => {
      const out: Json = { field: f.fieldToAggregate ?? "" };
      if (f.renameField) {
        out.rename = true;
        out.outputFieldName = f.outputFieldName ?? "";
      }
      return out;
    });
  } else {
    o.destinationFieldName = e.get("destinationFieldName", "data");
    o.include = e.get("include", "allFields");
    if (o.include === "allFieldsExcept") o.fieldsToExclude = e.get("fieldsToExclude", "");
    if (o.include === "specifiedFields") o.fieldsToInclude = e.get("fieldsToInclude", "");
  }
  for (const k of ["disableDotNotation", "mergeLists", "keepMissing"]) if (options[k] !== undefined) o[k] = options[k];
  if (options.keepOnlyUnique) return e.stub("Aggregate's keep-only-unique option is not translated yet");
  return e.done(`n.aggregate(${e.value(o, "options")})`, "translated");
}

function limitNode(e: NodeEmitter): Emitted {
  if (!e.constant(["maxItems", "keep"])) return e.stub("Limit with an expression");
  return e.done(`n.limit(${e.value(e.get("maxItems", 1), "maxItems")}, ${JSON.stringify(e.get("keep", "firstItems"))})`, "translated");
}

function sortNode(e: NodeEmitter): Emitted {
  if (!e.constant(Object.keys(e.p))) return e.stub("Sort with expressions in its settings");
  const type = e.get("type", "simple");
  if (type === "code") return e.stub("Sort with custom code is not translated yet");
  if (type === "random") {
    e.note("random order: parity tests can't compare its output");
    return e.done('n.sort("random")', "translated");
  }
  const fields = ((e.get<Json>("sortFieldsUi", {}).sortField ?? []) as Json[]).map((f) => ({ fieldName: f.fieldName ?? "", order: f.order ?? "ascending" }));
  const dots = !!e.get<Json>("options", {}).disableDotNotation;
  return e.done(`n.sort("simple", ${e.value(fields, "sortFieldsUi")}${dots ? ", true" : ""})`, "translated");
}

function removeDuplicatesNode(e: NodeEmitter): Emitted {
  if (e.v >= 2 && e.get("operation", "removeDuplicateInputItems") !== "removeDuplicateInputItems") {
    return e.stub("Remove Duplicates across executions keeps state in n8n's database; not translated");
  }
  if (!e.constant(Object.keys(e.p))) return e.stub("Remove Duplicates with expressions in its settings");
  const options = e.get<Json>("options", {});
  if (options.removeOtherFields) return e.stub("Remove Duplicates with 'remove other fields' is not translated yet");
  const compare = e.get("compare", "allFields");
  const fields = compare === "allFieldsExcept" ? e.get("fieldsToExclude", "") : compare === "selectedFields" ? e.get("fieldsToCompare", "") : "";
  const args = [JSON.stringify(compare), JSON.stringify(fields)];
  if (options.disableDotNotation) args.push("true");
  return e.done(`n.removeDuplicates(${args.join(", ")})`, "translated");
}

function loopNode(e: NodeEmitter): Emitted {
  if (e.v < 3) return e.stub(`Split In Batches v${e.v} is not translated yet (Loop Over Items, v3, is)`);
  const size = e.fn("batchSize", (cx) => compileValue(e.get("batchSize", 1), cx));
  const reset = e.get<Json>("options", {}).reset;
  const args = [size];
  if (reset !== undefined) args.push(e.fn("options.reset", (cx) => compileValue(reset, cx)));
  return e.done(`n.loopOverItems(${args.join(", ")})`, "translated");
}

function waitNode(e: NodeEmitter): Emitted {
  const resume = e.get("resume", "timeInterval");
  if (resume !== "timeInterval") return e.stub(`Wait "${resume}" needs n8n's resume machinery; not translated`);
  if (!e.constant(["amount", "unit"])) return e.stub("Wait with an expression");
  const amount = Number(e.get("amount", e.v < 1.1 ? 1 : 5));
  const unit = String(e.get("unit", e.v < 1.1 ? "hours" : "seconds"));
  const ms = amount * ({ seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 }[unit] ?? 1000);
  e.meta.external = true;
  e.note("waits for real; parity tests replay it");
  return e.done(`n.wait(${ms}) /* ${amount} ${unit} */`, "external");
}

function keyPairs(list: unknown, cx: Context, indent: string, lower = false): string {
  const rows = ((list ?? []) as Json[]).filter((r) => r.name !== undefined && r.name !== "");
  const names = rows.map((r) => (typeof r.name === "string" && !isExpression(r.name) ? (lower ? r.name.toLowerCase() : r.name) : null));
  const where = cx.where;
  const unique = names.every((n) => n !== null) && new Set(names).size === names.length;
  const parts = rows.map((r, k) => {
    cx.where = `${where}[${k}]`;
    const value = compileValue(r.value ?? "", cx, indent + "  ");
    if (unique) return `${propertyKey(names[k]!)}: ${value}`;
    const key = names[k] !== null ? JSON.stringify(names[k]) : compileValue(r.name, cx);
    return `[${key}, ${value}]`;
  });
  cx.where = where;
  if (!parts.length) return unique ? "{}" : "[]";
  const [open, close] = unique ? ["{", "}"] : ["[", "]"];
  return `${open}\n${parts.map((p) => `${indent}  ${p},`).join("\n")}\n${indent}${close}`;
}

const AUTH_DOC: Record<string, string> = {
  httpHeaderAuth: "header", httpBearerAuth: "bearer", httpBasicAuth: "basic", httpQueryAuth: "query",
};

function httpNode(e: NodeEmitter): Emitted {
  if (e.v < 4) return e.stub(`HTTP Request v${e.v} is not translated yet (v4 and later are)`);
  e.meta.external = true;
  const options = e.get<Json>("options", {});
  if (options.pagination) return e.stub("HTTP Request with pagination is not translated yet");
  if (options.batching) e.note("n8n sends these requests in batches; here they go one after another");
  if (options.proxy || options.allowUnauthorizedCerts || options.redirect) e.note("proxy, certificate and redirect options are not translated");
  const contentType = e.get("contentType", "json");
  if (e.get("sendBody", false) && (contentType === "multipart-form-data" || contentType === "binaryData")) {
    return e.stub(`HTTP Request with a ${contentType} body is not translated yet`);
  }
  const response = ((options.response as Json | undefined)?.response ?? {}) as Json;
  if (response.responseFormat === "file") return e.stub("HTTP Request that downloads a file is not translated yet");

  let auth: string | null = null;
  const authentication = e.get("authentication", "none");
  if (authentication !== "none") {
    const credType = authentication === "genericCredentialType" ? e.get("genericAuthType", "") : e.get("nodeCredentialType", "");
    const credName = e.node.credentials?.[String(credType)]?.name ?? String(credType);
    const kind = AUTH_DOC[String(credType)] ?? "bearer";
    if (!AUTH_DOC[String(credType)]) e.note(`n8n signs this request with its "${credType}" credential; here it sends a bearer token. Check how the service expects the key`);
    const why = `n8n credential "${credName}" (${credType})`;
    const s = (suffix: string) => `$secret(${JSON.stringify(e.secretName(`${credName}_${suffix}`, why))})`;
    auth = kind === "header" ? `{ type: "header", name: ${s("header_name")}, value: ${s("header_value")} }`
      : kind === "query" ? `{ type: "query", name: ${s("query_name")}, value: ${s("query_value")} }`
      : kind === "basic" ? `{ type: "basic", user: ${s("user")}, password: ${s("password")} }`
      : `{ type: "bearer", token: ${s("token")} }`;
  }

  const request = e.fn("request", (cx) => {
    const lines: string[] = [];
    const add = (key: string, code: string) => lines.push(`  ${key}: ${code},`);
    cx.where = "method";
    add("method", compileValue(e.get("method", "GET"), cx));
    cx.where = "url";
    add("url", compileValue(e.get("url", ""), cx));
    if (auth) {
      cx.vars.add("$secret");
      add("auth", auth);
    }
    if (e.get("sendQuery", false)) {
      cx.where = "query";
      add("query", e.get("specifyQuery", "keypair") === "json"
        ? `n.json(${compileValue(e.get("jsonQuery", ""), cx)}, "JSON Query Parameters")`
        : keyPairs(e.get<Json>("queryParameters", {}).parameters, cx, "  "));
    }
    if (e.get("sendHeaders", false)) {
      cx.where = "headers";
      const lower = options.lowercaseHeaders === undefined || !!options.lowercaseHeaders;
      add("headers", e.get("specifyHeaders", "keypair") === "json"
        ? `n.json(${compileValue(e.get("jsonHeaders", ""), cx)}, "JSON Headers")`
        : keyPairs(e.get<Json>("headerParameters", {}).parameters, cx, "  ", lower));
    }
    if (e.get("sendBody", false)) {
      const specify = e.get("specifyBody", "keypair");
      cx.where = "body";
      if (contentType === "raw") {
        add("bodyType", '"raw"');
        add("rawContentType", compileValue(e.get("rawContentType", ""), cx));
        add("body", compileValue(e.get("body", ""), cx));
      } else {
        add("bodyType", contentType === "form-urlencoded" ? '"form-urlencoded"' : '"json"');
        if (specify === "json") add("body", `n.json(${compileValue(e.get("jsonBody", ""), cx)}, "JSON Body")`);
        else if (specify === "string") add("body", `Object.fromEntries(new URLSearchParams(${compileValue(e.get("body", ""), cx)}))`);
        else add("body", keyPairs(e.get<Json>("bodyParameters", {}).parameters, cx, "  "));
      }
    }
    for (const k of ["fullResponse", "neverError", "responseFormat", "outputPropertyName"]) {
      if (response[k] !== undefined) {
        cx.where = `options.response.${k}`;
        add(k, compileValue(response[k], cx));
      }
    }
    if (options.timeout !== undefined) add("timeout", compileValue(options.timeout, cx));
    return `{\n${lines.join("\n")}\n}`;
  });
  return e.done(`n.http(${request})`, "external");
}

function respondNode(e: NodeEmitter): Emitted {
  const respondWith = e.get("respondWith", "firstIncomingItem");
  if (!["firstIncomingItem", "allIncomingItems", "json", "text", "noData"].includes(String(respondWith))) {
    return e.stub(`Respond to Webhook with "${respondWith}" is not translated yet`);
  }
  const options = e.get<Json>("options", {});
  if (options.responseKey) return e.stub("Respond to Webhook with a response key is not translated yet");
  const spec = e.fn("response", (cx) => {
    const lines = [`  respondWith: ${JSON.stringify(respondWith)},`];
    if (respondWith === "json" || respondWith === "text") {
      cx.where = "responseBody";
      const fallback = respondWith === "json" ? '{\n  "myField": "value"\n}' : "";
      lines.push(`  body: ${compileValue(e.get("responseBody", fallback), cx, "  ")},`);
    }
    if (options.responseCode !== undefined) {
      cx.where = "options.responseCode";
      lines.push(`  status: ${compileValue(options.responseCode, cx)},`);
    }
    const headers = ((options.responseHeaders as Json | undefined)?.entries ?? []) as Json[];
    if (headers.length) {
      cx.where = "options.responseHeaders";
      lines.push(`  headers: ${keyPairs(headers, cx, "  ")},`);
    }
    return `{\n${lines.join("\n")}\n}`;
  });
  return e.done(`n.respondToWebhook(${spec})`, "translated");
}

/** n8n's test-only Test Data node (packages/core/nodes-testing): it emits the items in its `data`
 *  parameter. n8n's own node-test workflows feed their nodes with it (bench/fixtures.ts runs them). */
function testDataNode(e: NodeEmitter): Emitted {
  const raw = e.get<unknown>("data", "[]");
  if (typeof raw === "string" && raw.startsWith("=")) return e.stub("Test Data with an expression is not translated");
  let parsed: unknown;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return e.stub("Test Data whose data isn't valid JSON");
  }
  return e.done(`n.testData(${JSON.stringify(Array.isArray(parsed) ? parsed : [parsed])})`, "translated");
}

const EMITTERS: Record<string, (e: NodeEmitter) => Emitted> = {
  "n8n-nodes-base.manualTrigger": trigger,
  "n8n-nodes-base.webhook": trigger,
  "n8n-nodes-base.noOp": (e) => e.done("n.noOp()", "translated"),
  "n8n-nodes-base.set": setNode,
  "n8n-nodes-base.if": (e) => ifNode(e, "ifNode"),
  "n8n-nodes-base.filter": (e) => ifNode(e, "filter"),
  "n8n-nodes-base.switch": switchNode,
  "n8n-nodes-base.merge": mergeNode,
  "n8n-nodes-base.code": codeNode,
  "n8n-nodes-base.splitOut": splitOutNode,
  "n8n-nodes-base.aggregate": aggregateNode,
  "n8n-nodes-base.limit": limitNode,
  "n8n-nodes-base.sort": sortNode,
  "n8n-nodes-base.removeDuplicates": removeDuplicatesNode,
  "n8n-nodes-base.splitInBatches": loopNode,
  "n8n-nodes-base.wait": waitNode,
  "n8n-nodes-base.httpRequest": httpNode,
  "n8n-nodes-base.respondToWebhook": respondNode,
  "n8n-nodes-testing.testData": testDataNode,
};

export const TRANSLATED_TYPES = Object.keys(EMITTERS);
export { envName };
