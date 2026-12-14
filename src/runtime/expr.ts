// What n8n does around every {{ }} expression, and its extension methods (.sum(), .toTitleCase(), ...).
//
// safe()  n8n runs each expression chunk in a try/catch and rethrows only its own expression errors,
//         so `$json.a.b` with no `a` gives undefined instead of failing the node.
// text()  An expression with text around it is joined into a string; null, undefined, NaN and ""
//         become "" (false and 0 are kept).
// ext()   A call to a method n8n defines as an extension: n8n's own version for the value's type
//         wins over the built-in method of the same name; otherwise the built-in method runs.

import { createHash } from "node:crypto";
import { DateTime, Duration, parseDateTime } from "./datetime.ts";
import { ExpressionError, isEqual, tryToParseObject, UnsupportedError } from "./core.ts";

export function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ExpressionError) throw e;
    return undefined;
  }
}

export function text(...parts: unknown[]): string {
  return parts.map((v) => (v || v === 0 || v === false ? v : "")).join("");
}

type Fn = (value: never, args: unknown[]) => unknown;

const EMAIL = /(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|("(?:[^"\\\r\n]|\\.)+"))@(?<domain>(\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}])|(([a-zA-Z\-0-9]+\.)+(?:[xX][nN]--[a-zA-Z0-9-]+|[a-zA-Z]{2,})))/;
const EMAIL_EXACT = new RegExp(`^\\s*(?:${EMAIL.source})\\s*$`);
const URL_EXACT = /^(?:(?:https?|ftp):\/\/)(?:www\.)?((?:(?:[-\w]+\.)+(?:[a-zA-Z]{2,}|xn--[a-zA-Z0-9]+)|localhost|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}))(?::\d+)?(?:\/[^\s?#]*)?(?:\?[^\s#]*)?(?=([^\s]+#.*)?)#?[^\s]*$/i;
const DOMAIN = /^(?:www\.)?((?:(?:[-\w]+\.)+(?:[a-zA-Z]{2,}|xn--[a-zA-Z0-9]+)|localhost|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}))(?::\d+)?(?:\/[^\s?]*)?(?:\?[^\s#]*)?(?:#[^\s]*)?$/i;
const DOMAIN_EXTRACT = /^(?:(?:https?|ftp):\/\/(?:[^\s/?#\\]*@)?)?(?:mailto:)?(?:\/\/)?((?:www\.)?(?:(?:[-\w]+\.)+(?:[a-zA-Z]{2,}|xn--[a-zA-Z0-9]+)|localhost|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}))(?::\d+)?(?:\/[^\s?#]*)?(?:\?[^\s#]*)?(?:#[^\s]*)?$/i;
// A URL inside text must start with a scheme; quotes and angle brackets end it (n8n's @n8n/utils extract-url).
const URL_IN_TEXT = new RegExp(URL_EXACT.source.slice(1, -1), "i");
const CURRENCY = /(Lek|؋|\$|ƒ|₼|Br|BZ\$|\$b|KM|P|лв|R\$|៛|¥|₡|kn|₱|Kč|kr|RD\$|£|€|¢|Q|L|Ft|₹|Rp|﷼|₪|J\$|₩|₭|ден|RM|₨|₮|MT|C\$|₦|B\/\.|Gs|S\/\.|zł|lei|₽|Дин\.|S|R|CHF|NT\$|฿|TT\$|₺|₴|\$U|Bs|₫|Z\$)/gu;

function fail(message: string): never {
  throw new ExpressionError(message);
}

// title-case 3.0.3, the version n8n uses.
const SMALL_WORDS = /\b(?:an?d?|a[st]|because|but|by|en|for|i[fn]|neither|nor|o[fnr]|only|over|per|so|some|tha[tn]|the|to|up|upon|vs?\.?|versus|via|when|with|without|yet)\b/i;
function titleCase(input: string): string {
  let result = "";
  for (const m of input.matchAll(/[^\s:–—-]+|./g)) {
    const token = m[0];
    const index = m.index ?? 0;
    if (
      !/.(?=[A-Z]|\..)/.test(token) &&
      (!SMALL_WORDS.test(token) || index === 0 || index + token.length === input.length) &&
      (input.charAt(index + token.length) !== ":" || /\s/.test(input.charAt(index + token.length + 1)))
    ) {
      result += token.replace(/[A-Za-z0-9À-ÿ]/, (c) => c.toUpperCase());
      continue;
    }
    result += token;
  }
  return result;
}

const toDT = (v: unknown): DateTime => (v instanceof DateTime ? v : v instanceof Date ? DateTime.fromJSDate(v) : (parseDateTime(v) ?? fail("cannot convert to Luxon DateTime")));
const DURATION_MAP: Record<string, string> = { day: "days", month: "months", year: "years", week: "weeks", hour: "hours", minute: "minutes", second: "seconds", millisecond: "milliseconds", ms: "milliseconds", sec: "seconds", secs: "seconds", hr: "hours", hrs: "hours", min: "minutes", mins: "minutes" };
const UNIT_MAP: Record<string, string> = { days: "day", months: "month", years: "year", hours: "hour", minutes: "minute", seconds: "second", milliseconds: "millisecond", hrs: "hour", hr: "hour", mins: "minute", min: "minute", secs: "second", sec: "second", ms: "millisecond" };

function onDate(d: Date | DateTime, f: (dt: DateTime) => DateTime): Date | DateTime {
  return d instanceof DateTime ? f(d) : f(DateTime.fromJSDate(d)).toJSDate();
}

function numberToDateTime(value: number, format = "ms"): DateTime {
  if (!["ms", "s", "us", "excel"].includes(format)) fail(`Unsupported format '${format}'. toDateTime() supports 'ms', 's', 'us' and 'excel'.`);
  if (format === "excel") return DateTime.fromSeconds((value - (25567 + 2)) * 86400);
  if (format === "s") return DateTime.fromSeconds(value);
  if (format === "us") return DateTime.fromMillis(value / 1000);
  return DateTime.fromMillis(value);
}

function uniqueBy(value: unknown[], fields: string[]): unknown[] {
  const key = (x: unknown) => (fields.length && x && typeof x === "object" ? Object.fromEntries(fields.map((f) => [f, Object.hasOwn(x, f) ? (x as Record<string, unknown>)[f] : undefined])) : x);
  const out: unknown[] = [];
  for (const v of value) if (!out.some((o) => isEqual(key(o), key(v)))) out.push(v);
  return out;
}

function compactObject(value: object): object {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === null || v === undefined || v === "nil" || v === "") continue;
    if (typeof v === "object") {
      if (Object.keys(v).length === 0) continue;
      out[k] = compactObject(v);
    } else out[k] = v;
  }
  return out;
}

function numbersOnly(arr: unknown[], name: string): void {
  if (arr.some((x) => typeof x !== "number")) fail(`${name}(): all array elements must be numbers`);
}

function mergeObjects(value: Record<string, unknown>, other: unknown): Record<string, unknown> {
  if (!other) return value;
  if (typeof other !== "object") fail("merge(): expected object arg");
  const out = { ...value };
  for (const [k, v] of Object.entries(other)) if (!Object.hasOwn(out, k)) out[k] = v;
  return out;
}

const STRING: Record<string, Fn> = {
  hash: (v: string, [alg]) => {
    const a = String(alg ?? "md5").toLowerCase();
    if (a === "base64") return Buffer.from(v).toString("base64");
    const map: Record<string, string> = { md5: "md5", sha1: "sha1", sha224: "sha224", sha256: "sha256", sha384: "sha384", sha512: "sha512", sha3: "sha3-512" };
    if (!map[a]) fail(`Unknown algorithm ${a}. Available algorithms are: md5,sha1,sha224,sha256,sha384,sha512,sha3, and Base64.`);
    return createHash(map[a]).update(v).digest("hex");
  },
  removeTags: (v: string) => v.replace(/<[\p{L}_:/!?][^>]*>?/gu, "").replace(/</g, ""),
  toDate: (v: string) => {
    const d = new Date(Date.parse(v));
    if (d.toString() === "Invalid Date") fail("cannot convert to date");
    if (!/:/.test(v)) d.setHours(0, 0, 0);
    return d;
  },
  toDateTime: (v: string, [format]) => {
    if (format) {
      if (["ms", "s", "us", "excel"].includes(String(format))) return numberToDateTime(Number(v), String(format));
      const d = DateTime.fromFormat(v, String(format));
      if (!d.isValid) fail("cannot convert to Luxon DateTime");
      return d;
    }
    return parseDateTime(v) ?? fail("cannot convert to Luxon DateTime");
  },
  toBoolean: (v: string) => {
    const n = v.toLowerCase();
    return n.length > 0 && !["false", "no", "0"].includes(n);
  },
  toFloat: (v: string) => {
    if (v.includes(",")) fail("cannot convert to float, expected . as decimal separator");
    const f = parseFloat(v.replace(CURRENCY, ""));
    if (Number.isNaN(f)) fail("cannot convert to float");
    return f;
  },
  toNumber: (v: string) => {
    const n = Number(v.replace(CURRENCY, ""));
    if (Number.isNaN(n)) fail("cannot convert to number");
    return n;
  },
  toInt: (v: string, [radix]) => {
    const n = parseInt(v.replace(CURRENCY, ""), radix as number | undefined);
    if (Number.isNaN(n)) fail("cannot convert to integer");
    return n;
  },
  toSentenceCase: (v: string) => {
    let current = v.slice();
    let buffer = "";
    while (/\p{L}/u.test(current)) {
      const i = current.search(/\p{L}/u);
      current = current.slice(0, i) + current[i].toLocaleUpperCase() + current.slice(i + 1).toLocaleLowerCase();
      const p = current.search(/[!?.]/);
      if (p === -1) {
        buffer += current;
        current = "";
        break;
      }
      buffer += current.slice(0, p + 1);
      current = current.slice(p + 1);
    }
    return buffer + current;
  },
  toSnakeCase: (v: string) =>
    v.toLocaleLowerCase().replace(/﻿/g, "").replace(/[\p{White_Space}-]/gu, "_").replace(/[ -⁯⸀-⹿\\'!"#$%&()*+,./:;<=>?@[\]^`{|}~]/g, ""),
  toTitleCase: (v: string) => titleCase(v),
  urlDecode: (v: string, [whole]) => (whole ? decodeURI(v) : decodeURIComponent(v)),
  urlEncode: (v: string, [whole]) => (whole ? encodeURI(v) : encodeURIComponent(v)),
  quote: (v: string, [q = '"']) => {
    const c = String(q);
    return `${c}${v.replace(/\\/g, "\\\\").split(c).join(`\\${c}`)}${c}`;
  },
  length: (v: string) => v.length,
  isDomain: (v: string) => DOMAIN.test(v),
  isEmail: (v: string) => EMAIL_EXACT.test(v) && !v.includes(" "),
  isNumeric: (v: string) => !v.includes(" ") && !Number.isNaN(v as unknown as number) && !Number.isNaN(parseFloat(v)),
  isUrl: (v: string) => URL_EXACT.test(v),
  isEmpty: (v: string) => v === "",
  isNotEmpty: (v: string) => v !== "",
  toJsonString: (v: string) => JSON.stringify(v),
  extractEmail: (v: string) => EMAIL.exec(v)?.[0],
  extractDomain: (v: string) => {
    const emailDomain = (s: string) => (s.includes(" ") ? undefined : EMAIL.exec(s)?.groups?.domain);
    if (EMAIL_EXACT.test(v) && !v.includes(" ")) return emailDomain(v);
    return v.match(DOMAIN_EXTRACT)?.[1] ?? emailDomain(v);
  },
  extractUrl: (v: string) => {
    const m = URL_IN_TEXT.exec(v)?.[0];
    if (!m) return undefined;
    const url = m.split(/[<>"]/)[0];
    // Sentence punctuation and ")" the URL did not open are not part of it.
    const unmatched = new Set<number>();
    let depth = 0;
    for (let i = 0; i < url.length; i++) {
      if (url[i] === "(") depth++;
      else if (url[i] === ")") depth > 0 ? depth-- : unmatched.add(i);
    }
    let end = url.length;
    while (end > 0 && (unmatched.has(end - 1) || ".,;:!?".includes(url[end - 1]))) end--;
    return url.slice(0, end);
  },
  extractUrlPath: (v: string) => {
    try {
      return new URL(v).pathname;
    } catch {
      return undefined;
    }
  },
  parseJson: (v: string) => {
    try {
      return JSON.parse(v);
    } catch {
      return fail(v.includes("'") ? "Parsing failed. Check you're using double quotes" : "Parsing failed");
    }
  },
  base64Encode: (v: string) => Buffer.from(v, "utf8").toString("base64"),
  base64Decode: (v: string) => Buffer.from(v, "base64").toString("utf8"),
};
STRING.toDecimalNumber = STRING.toFloat;
STRING.toWholeNumber = STRING.toInt;

const NUMBER: Record<string, Fn> = {
  ceil: (v: number) => Math.ceil(v),
  floor: (v: number) => Math.floor(v),
  abs: (v: number) => Math.abs(v),
  isInteger: (v: number) => Number.isInteger(v),
  isEven: (v: number) => (Number.isInteger(v) ? v % 2 === 0 : fail("isEven() is only callable on integers")),
  isOdd: (v: number) => (Number.isInteger(v) ? Math.abs(v) % 2 === 1 : fail("isOdd() is only callable on integers")),
  round: (v: number, [places = 0]) => +v.toFixed(places as number),
  format: (v: number, [locales = "en-US", config = {}]) => new Intl.NumberFormat(locales as string, config as Intl.NumberFormatOptions).format(v),
  toBoolean: (v: number) => v !== 0,
  toInt: (v: number) => +v.toFixed(0),
  toFloat: (v: number) => v,
  toDateTime: (v: number, [format = "ms"]) => numberToDateTime(v, String(format)),
};

const ARRAY: Record<string, Fn> = {
  first: (v: unknown[]) => v[0],
  last: (v: unknown[]) => v[v.length - 1],
  reverse: (v: unknown[]) => [...v].reverse(),
  isEmpty: (v: unknown[]) => v.length === 0,
  isNotEmpty: (v: unknown[]) => v.length > 0,
  pluck: (v: unknown[], fields) => {
    if (!fields.length) return v;
    const out: unknown[] = [];
    for (const cur of v) {
      if (!cur || typeof cur !== "object") continue;
      const p: unknown[] = [];
      for (const k of Object.keys(cur)) for (const f of fields) if (f === k) p.push((cur as Record<string, unknown>)[k]);
      if (p.length) out.push(p.length === 1 ? p[0] : p);
    }
    return out;
  },
  randomItem: (v: unknown[]) => (v.length ? v[Math.floor(Math.random() * v.length)] : undefined),
  unique: (v: unknown[], fields) => uniqueBy(v, fields as string[]),
  sum: (v: unknown[]) => {
    numbersOnly(v, "sum");
    return (v as number[]).reduce((a, b) => a + b, 0);
  },
  min: (v: unknown[]) => {
    numbersOnly(v, "min");
    return Math.min(Infinity, ...(v as number[]));
  },
  max: (v: unknown[]) => {
    numbersOnly(v, "max");
    return Math.max(-Infinity, ...(v as number[]));
  },
  average: (v: unknown[]) => {
    numbersOnly(v, "average");
    return v.length ? (v as number[]).reduce((a, b) => a + b, 0) / v.length : 0;
  },
  compact: (v: unknown[]) =>
    v.filter((x) => !(x && typeof x === "object" && Object.keys(x).length === 0) && x !== null && x !== undefined && x !== "nil" && x !== "")
      .map((x) => (typeof x === "object" && x !== null ? compactObject(x) : x)),
  smartJoin: (v: unknown[], [key, val]) => {
    if (typeof key !== "string" || typeof val !== "string" || !key || !val) fail('smartJoin(): expected two string args, e.g. .smartJoin("name", "value")');
    const out: Record<string, unknown> = {};
    for (const x of v) if (x && typeof x === "object" && key in x && val in x) out[String((x as Record<string, unknown>)[key])] = (x as Record<string, unknown>)[val];
    return out;
  },
  chunk: (v: unknown[], [size]) => {
    if (typeof size !== "number" || Number.isNaN(size) || size <= 0) fail("chunk(): expected positive numeric arg, e.g. .chunk(5)");
    const out: unknown[][] = [];
    for (let i = 0; i < v.length; i += size) out.push(v.slice(i, i + size));
    return out;
  },
  renameKeys: (v: unknown[], args) => {
    if (!args.length || args.length % 2) fail("renameKeys(): expected an even number of args: from1, to1, from2, to2, ...");
    return v.map((x) => {
      if (!x || typeof x !== "object") return x;
      const o: Record<string, unknown> = { ...(x as Record<string, unknown>) };
      for (let i = 0; i < args.length; i += 2) {
        const from = String(args[i]);
        if (Object.hasOwn(o, from)) {
          o[String(args[i + 1])] = o[from];
          delete o[from];
        }
      }
      return o;
    });
  },
  merge: (v: unknown[], [others]) => {
    if (others === undefined) return v.reduce<Record<string, unknown>>((acc, x) => (x !== null && typeof x === "object" && !Array.isArray(x) ? mergeObjects(acc, x) : acc), {});
    if (!Array.isArray(others)) fail("merge(): expected array arg, e.g. .merge([{ id: 1, otherValue: 3 }])");
    const out: Record<string, unknown> = {};
    for (let i = 0; i < Math.max(v.length, others.length); i++) {
      if (v[i] !== undefined && typeof v[i] === "object" && typeof others[i] === "object") Object.assign(out, mergeObjects(v[i] as Record<string, unknown>, others[i]));
    }
    return out;
  },
  mergeIntoObject: (v: unknown[], [others]) => {
    if (!Array.isArray(others)) fail("mergeIntoObject(): expected array arg, e.g. .mergeIntoObject([{ id: 1, otherValue: 3 }])");
    const out: Record<string, unknown> = {};
    for (let i = 0; i < Math.max(v.length, others.length); i++) {
      const a = v[i] !== null && typeof v[i] === "object";
      const b = others[i] !== null && typeof others[i] === "object";
      const src = a ? mergeObjects(v[i] as Record<string, unknown>, b ? others[i] : undefined) : b ? others[i] : undefined;
      if (src) Object.assign(out, src);
    }
    return out;
  },
  union: (v: unknown[], [others]) => {
    if (!Array.isArray(others)) fail("union(): expected array arg, e.g. .union([1, 2, 3, 4])");
    const out = [...v];
    for (const x of others) if (!out.some((w) => isEqual(w, x))) out.push(x);
    return uniqueBy(out, []);
  },
  difference: (v: unknown[], [others]) => {
    if (!Array.isArray(others)) fail("difference(): expected array arg, e.g. .difference([1, 2, 3, 4])");
    return uniqueBy(v.filter((x) => !others.some((w) => isEqual(w, x))), []);
  },
  intersection: (v: unknown[], [others]) => {
    if (!Array.isArray(others)) fail("intersection(): expected array arg, e.g. .intersection([1, 2, 3, 4])");
    return uniqueBy([...v.filter((x) => others.some((w) => isEqual(w, x))), ...others.filter((x) => v.some((w) => isEqual(w, x)))], []);
  },
  append: (v: unknown[], args) => v.concat(args),
  toJsonString: (v: unknown[]) => JSON.stringify(v),
  toInt: () => undefined,
  toFloat: () => undefined,
  toBoolean: () => undefined,
  toDateTime: () => undefined,
};
ARRAY.removeDuplicates = ARRAY.unique;

const OBJECT: Record<string, Fn> = {
  isEmpty: (v: object) => Object.keys(v).length === 0,
  isNotEmpty: (v: object) => Object.keys(v).length !== 0,
  hasField: (v: object, [name]) => Object.hasOwn(v, String(name)) || (String(name) in v && !(String(name) in (Object.getPrototypeOf(v) ?? {}))),
  removeField: (v: object, [name]) => {
    if (!(String(name) in v)) return v;
    const o: Record<string, unknown> = { ...v };
    delete o[String(name)];
    return o;
  },
  removeFieldsContaining: (v: object, [match]) => {
    if (typeof match !== "string" || match === "") fail("removeFieldsContaining(): expected non-empty string arg");
    return Object.fromEntries(Object.entries(v).filter(([, x]) => !(typeof x === "string" && x.includes(match))));
  },
  keepFieldsContaining: (v: object, [match]) => {
    if (typeof match !== "string" || match === "") fail("argument of keepFieldsContaining must be a non-empty string");
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string" && x.includes(match)));
  },
  compact: (v: object) => compactObject(v),
  urlEncode: (v: object) => new URLSearchParams(v as Record<string, string>).toString(),
  keys: (v: object) => Object.keys(v),
  values: (v: object) => Object.values(v),
  toJsonString: (v: object) => JSON.stringify(v),
  toInt: () => undefined,
  toFloat: () => undefined,
  toBoolean: () => undefined,
  toDateTime: () => undefined,
};

const DATE: Record<string, Fn> = {
  beginningOf: (d: Date | DateTime, [unit = "week"]) => onDate(d, (dt) => dt.startOf(UNIT_MAP[String(unit)] ?? String(unit))),
  endOfMonth: (d: Date | DateTime) => onDate(d, (dt) => dt.endOf("month")),
  extract: (d: Date | DateTime, [part = "week"]) => {
    const dt = d instanceof DateTime ? d : DateTime.fromJSDate(d);
    if (part === "yearDayNumber") return dt.ordinal;
    const p = part === "week" ? "weekNumber" : UNIT_MAP[String(part)] ?? String(part);
    return dt.get(p);
  },
  format: (d: Date | DateTime, [fmt]) => (d instanceof DateTime ? d : DateTime.fromJSDate(d)).toFormat(String(fmt)),
  isBetween: (d: Date | DateTime, args) => {
    if (args.length !== 2) fail("isBetween(): expected exactly two args");
    const a = parseDateTime(args[0]);
    const b = parseDateTime(args[1]);
    if (!a || !b) return undefined;
    const t = d.valueOf();
    return a > b ? b.ts < t && t < a.ts : b.ts > t && t > a.ts;
  },
  isDst: (d: Date | DateTime) => (d instanceof DateTime ? d : DateTime.fromJSDate(d)).isInDST,
  isInLast: (d: Date | DateTime, [n = 0, unit = "minutes"]) => {
    const past = DateTime.now().minus({ [DURATION_MAP[String(unit)] ?? String(unit)]: n as number });
    const t = d.valueOf();
    return past.ts <= t && t <= Date.now();
  },
  isWeekend: (d: Date | DateTime) => (d instanceof DateTime ? d : DateTime.fromJSDate(d)).weekday >= 6,
  minus: (d: Date | DateTime, args) => onDate(d, (dt) => dt.minus(args.length === 1 ? args[0] : { [DURATION_MAP[String(args[1] ?? "minutes")] ?? String(args[1] ?? "minutes")]: (args[0] as number) ?? 0 })),
  plus: (d: Date | DateTime, args) => onDate(d, (dt) => dt.plus(args.length === 1 ? args[0] : { [DURATION_MAP[String(args[1] ?? "minutes")] ?? String(args[1] ?? "minutes")]: (args[0] as number) ?? 0 })),
  diffTo: (d: DateTime, [other, unit = "days"]) => {
    const units = (Array.isArray(unit) ? unit : [unit]) as string[];
    const r = toDT(d).diff(toDT(other), units.length ? units : ["days"]);
    return units.length > 1 ? r.toObject() : r.as(units[0] ?? "days");
  },
  diffToNow: (d: DateTime, [unit]) => DATE.diffTo(d as never, [DateTime.now(), unit ?? "days"]),
  toDateTime: (d: Date | DateTime) => (d instanceof DateTime ? d : DateTime.fromJSDate(d)),
  toInt: (d: Date | DateTime) => d.valueOf(),
  toFloat: (d: Date | DateTime) => d.valueOf(),
  toBoolean: () => undefined,
  isEmpty: () => false,
  isNotEmpty: () => true,
};

const BOOLEAN: Record<string, Fn> = {
  toBoolean: (v: boolean) => v,
  toInt: (v: boolean) => (v ? 1 : 0),
  toFloat: (v: boolean) => (v ? 1 : 0),
  toNumber: (v: boolean) => (v ? 1 : 0),
  toDateTime: () => undefined,
};

const GENERIC: Record<string, Fn> = {
  isEmpty: (v: unknown) => v === null || v === undefined || (typeof v === "object" && Object.keys(v as object).length === 0),
  isNotEmpty: (v: unknown) => !(v === null || v === undefined || (typeof v === "object" && Object.keys(v as object).length === 0)),
};

const TYPES: Array<[string, Record<string, Fn>]> = [
  ["String", STRING], ["Number", NUMBER], ["Date", DATE], ["Array", ARRAY], ["Object", OBJECT], ["Boolean", BOOLEAN],
];

/** Every method name n8n turns into an extension call (the compiler rewrites exactly these). */
export const EXTENSION_NAMES = new Set([...TYPES.flatMap(([, f]) => Object.keys(f)), ...Object.keys(GENERIC), "removeMarkdown", "replaceSpecialChars"]);

/** String extensions n8n has that n8n2code does not port (they need third-party packages). */
const UNPORTED = new Set(["removeMarkdown", "replaceSpecialChars"]);

/** A string that is an exact ISO date with milliseconds and Z ("2025-01-02T03:04:05.000Z") counts as a date. */
function isDateString(v: unknown): boolean {
  if (typeof v !== "string" || !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/.test(v)) return false;
  const d = new Date(v);
  return !Number.isNaN(d.valueOf()) && d.toISOString() === v;
}

// Results are `any`: an extension returns whatever type its method does, and expressions use it freely.
export function ext(value: unknown, name: string, args: unknown[] = []): any {
  if (typeof value === "string" && UNPORTED.has(name)) throw new UnsupportedError(`The ${name}() extension`);
  let input = value;
  let found: Fn | undefined;
  if (Array.isArray(input)) found = ARRAY[name];
  else if (isDateString(input) && name !== "toDate" && name !== "toDateTime") {
    input = new Date(input as string);
    found = DATE[name];
  } else if (typeof input === "string") found = STRING[name];
  else if (typeof input === "number") found = NUMBER[name];
  else if (input instanceof DateTime || input instanceof Date) found = DATE[name];
  else if (input !== null && typeof input === "object") found = OBJECT[name];
  else if (typeof input === "boolean") found = BOOLEAN[name];
  if (found) return found(input as never, args);
  if (input !== null && input !== undefined && typeof (input as Record<string, unknown>)[name] === "function") {
    return ((input as Record<string, (...a: unknown[]) => unknown>)[name]).apply(input, args);
  }
  if (GENERIC[name]) return GENERIC[name](input as never, args);
  if (input === null || input === undefined) fail(`${name}() can't be called on ${input === null ? "null" : "undefined"}`);
  const types = TYPES.filter(([, f]) => name in f).map(([t]) => `"${t}"`);
  if (!types.length) fail(`Unknown expression function: ${name}`);
  fail(`${name}() is only callable on type${types.length > 1 ? "s" : ""} ${types.join(", ")}`);
}

/** `a?.name()` where `name` is an extension: undefined when `a` is null or undefined. */
export function extOpt(value: unknown, name: string, args: unknown[] = []): any {
  return value === null || value === undefined ? undefined : ext(value, name, args);
}

// The $if, $min and $max helpers n8n puts in every expression.
export function $if(condition: unknown, then: unknown, otherwise: unknown = false): any {
  return condition ? then : otherwise;
}
export function $min(...values: number[]): number {
  return Math.min(...values);
}
export function $max(...values: number[]): number {
  return Math.max(...values);
}

// The other helpers n8n puts in every expression (extended-functions.ts).
export function $not(value: unknown): boolean {
  return !value;
}
export function $average(...values: number[]): unknown {
  return ARRAY.average(values as never, []);
}
export function $ifEmpty(...args: unknown[]): any {
  if (args.length !== 2) throw new ExpressionError("expected two arguments (value, defaultValue) for this function");
  const [value, defaultValue] = args;
  if (value === undefined || value === null || value === "") return defaultValue;
  if (typeof value === "object") {
    if (Array.isArray(value) && !value.length) return defaultValue;
    if (!Object.keys(value).length) return defaultValue;
  }
  return value;
}
export function numberList(start: number, end: number): number[] {
  const size = Math.abs(start - end) + 1;
  const out = new Array<number>(size);
  let current = start;
  for (let i = 0; i < size; i++) out[i] = start < end ? current++ : current--;
  return out;
}
export function zip(keys: unknown[], values: unknown[]): Record<string, unknown> {
  if (!Array.isArray(keys) || !Array.isArray(values)) throw new ExpressionError("keys and values must be arrays");
  if (keys.length !== values.length) throw new ExpressionError("keys and values not of equal length");
  const out: Record<string, unknown> = {};
  keys.forEach((k, i) => Object.defineProperty(out, String(k), { value: values[i], enumerable: true, writable: true, configurable: true }));
  return out;
}

/** `a?.b.method()` where method is an extension: n8n skips the rest of the chain when `a` is null or undefined. */
export function opt<T, R>(value: T, rest: (v: NonNullable<T>) => R): R | undefined {
  return value === null || value === undefined ? undefined : rest(value as NonNullable<T>);
}

/**
 * Set's JSON mode and Fields of type Object: n8n puts each {{ }} result into the text before
 * parsing it as JSON. Objects go in as JSON, everything else as String(value).
 */
export function raw(strings: TemplateStringsArray, ...values: unknown[]): string {
  let out = strings[0];
  values.forEach((v, k) => {
    out += (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)) + strings[k + 1];
  });
  return out;
}

/** A variable or function n8n offers in expressions that n8n2code does not translate yet. */
export function unsupported(name: string): never {
  throw new UnsupportedError(name);
}

/** An expression n8n itself refuses to run (bad syntax, `.constructor`). */
export function invalid(message: string): never {
  throw new ExpressionError(message);
}

export { DateTime, Duration, tryToParseObject };
