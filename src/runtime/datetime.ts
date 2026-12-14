// A small date-time type with the parts of Luxon's DateTime that n8n expressions use:
// $now, $today, toFormat, plus/minus, startOf/endOf, setZone, diff, and the ISO, SQL, HTTP and
// RFC 2822 parsers n8n tries in turn. Calendar math follows Luxon: years, months and days move
// the wall clock in the date's own zone; hours and smaller units move the instant.
// Formatting is English (n8n's default locale is en-US).

export type Zone = { iana: string } | { fixed: number };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const UNITS = ["years", "quarters", "months", "weeks", "days", "hours", "minutes", "seconds", "milliseconds"] as const;
type Unit = (typeof UNITS)[number];
const SINGULAR: Record<string, Unit> = {
  year: "years", years: "years", quarter: "quarters", quarters: "quarters", month: "months", months: "months",
  week: "weeks", weeks: "weeks", day: "days", days: "days", hour: "hours", hours: "hours", minute: "minutes",
  minutes: "minutes", second: "seconds", seconds: "seconds", millisecond: "milliseconds", milliseconds: "milliseconds",
};
const MS: Record<Unit, number> = {
  years: 365 * 864e5, quarters: 91 * 864e5, months: 30 * 864e5, weeks: 7 * 864e5, days: 864e5,
  hours: 36e5, minutes: 6e4, seconds: 1e3, milliseconds: 1,
};

let defaultZoneName = "America/New_York";
export function setDefaultZone(name: string): void {
  defaultZoneName = name;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function partsIn(iana: string, ts: number): number[] {
  let f = formatters.get(iana);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: iana, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric", era: "short",
    });
    formatters.set(iana, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(ts))) p[x.type] = x.value;
  let year = Number(p.year);
  if (p.era === "BC" || p.era === "B") year = 1 - year;
  return [year, Number(p.month), Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second)];
}

function zoneOffset(zone: Zone, ts: number): number {
  if ("fixed" in zone) return zone.fixed;
  if (zone.iana === "UTC") return 0;
  const [y, mo, d, h, mi, s] = partsIn(zone.iana, ts);
  const asUTC = Date.UTC(y, mo - 1, d, h, mi, s);
  const floorTs = ts - (((ts % 1000) + 1000) % 1000);
  return Math.round((asUTC - floorTs) / 6e4);
}

export function parseZone(name: string | Zone | undefined): Zone | null {
  if (name === undefined) return { iana: defaultZoneName };
  if (typeof name !== "string") return name;
  const n = name.trim();
  if (/^(utc|gmt|z)$/i.test(n)) return { iana: "UTC" };
  if (n.toLowerCase() === "local" || n.toLowerCase() === "system") return { iana: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const m = /^(?:utc|gmt)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(n);
  if (m) return { fixed: (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) };
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: n });
    return { iana: n };
  } catch {
    return null;
  }
}

function zoneName(zone: Zone): string {
  if ("iana" in zone) return zone.iana;
  if (zone.fixed === 0) return "UTC";
  return "UTC" + formatOffset(zone.fixed, "short");
}

function formatOffset(minutes: number, style: "short" | "narrow" | "techie"): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const h = Math.trunc(abs / 60);
  const m = abs % 60;
  if (style === "narrow") return `${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
  if (style === "techie") return `${sign}${String(h).padStart(2, "0")}${String(m).padStart(2, "0")}`;
  return `${sign}${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

type Fields = { year: number; month: number; day: number; hour: number; minute: number; second: number; millisecond: number };

/** The instant at which the wall clock in `zone` shows `c` (Luxon's objToTS with offset fixing). */
function fieldsToTs(c: Fields, zone: Zone): number {
  const local = Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second, c.millisecond);
  if (c.year < 100 && c.year >= 0) {
    const d = new Date(local);
    d.setUTCFullYear(c.year);
    return fieldsToTsFrom(d.getTime(), zone);
  }
  return fieldsToTsFrom(local, zone);
}

function fieldsToTsFrom(local: number, zone: Zone): number {
  const o1 = zoneOffset(zone, local);
  let ts = local - o1 * 6e4;
  const o2 = zoneOffset(zone, ts);
  if (o1 === o2) return ts;
  ts = local - o2 * 6e4;
  const o3 = zoneOffset(zone, ts);
  return o2 === o3 ? ts : local - Math.max(o2, o3) * 6e4;
}

export class Duration {
  readonly values: Partial<Record<Unit, number>>;
  constructor(values: Partial<Record<Unit, number>>) {
    this.values = values;
  }
  static fromObject(obj: Record<string, number>): Duration {
    const v: Partial<Record<Unit, number>> = {};
    for (const [k, n] of Object.entries(obj ?? {})) {
      const u = SINGULAR[k];
      if (!u) throw new Error(`Invalid unit ${k}`);
      v[u] = (v[u] ?? 0) + Number(n);
    }
    return new Duration(v);
  }
  static fromMillis(ms: number): Duration {
    return new Duration({ milliseconds: ms });
  }
  get isDuration(): true {
    return true;
  }
  as(unit: string): number {
    const u = SINGULAR[unit] ?? (unit as Unit);
    const ms = this.toMillis();
    return ms / MS[u];
  }
  toMillis(): number {
    return UNITS.reduce((sum, u) => sum + (this.values[u] ?? 0) * MS[u], 0);
  }
  toObject(): Record<string, number> {
    return { ...this.values };
  }
  get(unit: string): number {
    return this.values[SINGULAR[unit] ?? (unit as Unit)] ?? 0;
  }
  toISO(): string {
    const v = this.values;
    let s = "P";
    if (v.years) s += `${v.years}Y`;
    if (v.months || v.quarters) s += `${(v.months ?? 0) + (v.quarters ?? 0) * 3}M`;
    if (v.weeks) s += `${v.weeks}W`;
    if (v.days) s += `${v.days}D`;
    const secs = (v.seconds ?? 0) + (v.milliseconds ?? 0) / 1000;
    if (v.hours || v.minutes || secs) {
      s += "T";
      if (v.hours) s += `${v.hours}H`;
      if (v.minutes) s += `${v.minutes}M`;
      if (secs) s += `${Math.round(secs * 1000) / 1000}S`;
    }
    return s === "P" ? "PT0S" : s;
  }
  toString(): string {
    return this.toISO();
  }
  toJSON(): string {
    return this.toISO();
  }
}

function toDuration(d: unknown): Duration {
  if (d instanceof Duration) return d;
  if (typeof d === "number") return Duration.fromMillis(d);
  if (d && typeof d === "object") return Duration.fromObject(d as Record<string, number>);
  throw new Error("Invalid duration");
}

/** Whole calendar days between two wall-clock dates (Luxon's dayDiff). */
function dayDiff(a: DateTime, b: DateTime): number {
  return Math.floor((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);
}

const DIFFERS: Array<[Unit, (a: DateTime, b: DateTime) => number]> = [
  ["years", (a, b) => b.year - a.year],
  ["quarters", (a, b) => b.quarter - a.quarter + (b.year - a.year) * 4],
  ["months", (a, b) => b.month - a.month + (b.year - a.year) * 12],
  ["weeks", (a, b) => { const d = dayDiff(a, b); return (d - (d % 7)) / 7; }],
  ["days", dayDiff],
];

function calendarDiff(earlier: DateTime, later: DateTime, units: Unit[]): Partial<Record<Unit, number>> {
  const results: Partial<Record<Unit, number>> = {};
  let cursor = earlier;
  let highWater = earlier;
  let lowest: Unit | undefined;
  for (const [unit, differ] of DIFFERS) {
    if (!units.includes(unit)) continue;
    lowest = unit;
    results[unit] = differ(cursor, later);
    highWater = earlier.plus(results);
    if (highWater.ts > later.ts) {
      results[unit]!--;
      cursor = earlier.plus(results);
      if (cursor.ts > later.ts) {
        highWater = cursor;
        results[unit]!--;
        cursor = earlier.plus(results);
      }
    } else {
      cursor = highWater;
    }
  }
  let rest = later.ts - cursor.ts;
  const clock = units.filter((u) => u === "hours" || u === "minutes" || u === "seconds" || u === "milliseconds");
  if (!clock.length) {
    if (lowest) {
      if (highWater.ts < later.ts) highWater = cursor.plus({ [lowest]: 1 });
      if (highWater.ts !== cursor.ts) results[lowest] = (results[lowest] ?? 0) + rest / (highWater.ts - cursor.ts);
    }
    return results;
  }
  clock.forEach((u, k) => {
    if (k === clock.length - 1) results[u] = rest / MS[u];
    else {
      results[u] = Math.trunc(rest / MS[u]);
      rest -= results[u]! * MS[u];
    }
  });
  return results;
}

export class DateTime {
  readonly ts: number;
  readonly zone: Zone;
  readonly invalidReason: string | null;
  private _c?: Fields;
  private _o?: number;

  private constructor(ts: number, zone: Zone, invalidReason: string | null = null) {
    this.ts = ts;
    this.zone = zone;
    this.invalidReason = Number.isFinite(ts) ? invalidReason : invalidReason ?? "unparsable";
  }

  static isDateTime(x: unknown): x is DateTime {
    return x instanceof DateTime;
  }
  static invalid(reason: string): DateTime {
    return new DateTime(NaN, { iana: "UTC" }, reason);
  }
  private static z(opts?: { zone?: string | Zone }): Zone | null {
    return parseZone(opts?.zone);
  }
  static now(): DateTime {
    return new DateTime(Date.now(), { iana: defaultZoneName });
  }
  static local(...args: number[]): DateTime {
    if (!args.length) return DateTime.now();
    const [year, month = 1, day = 1, hour = 0, minute = 0, second = 0, millisecond = 0] = args;
    return DateTime.fromObject({ year, month, day, hour, minute, second, millisecond });
  }
  static utc(...args: number[]): DateTime {
    if (!args.length) return new DateTime(Date.now(), { iana: "UTC" });
    const [year, month = 1, day = 1, hour = 0, minute = 0, second = 0, millisecond = 0] = args;
    return DateTime.fromObject({ year, month, day, hour, minute, second, millisecond }, { zone: "UTC" });
  }
  static fromMillis(ms: number, opts?: { zone?: string }): DateTime {
    const zone = DateTime.z(opts);
    if (!zone) return DateTime.invalid("unsupported zone");
    if (typeof ms !== "number" || !Number.isFinite(ms)) return DateTime.invalid("invalid input");
    return new DateTime(ms, zone);
  }
  static fromSeconds(s: number, opts?: { zone?: string }): DateTime {
    return DateTime.fromMillis(s * 1000, opts);
  }
  static fromJSDate(d: Date, opts?: { zone?: string }): DateTime {
    return DateTime.fromMillis(d instanceof Date ? d.getTime() : NaN, opts);
  }
  static fromObject(obj: Partial<Fields>, opts?: { zone?: string }): DateTime {
    const zone = DateTime.z(opts);
    if (!zone) return DateTime.invalid("unsupported zone");
    const now = DateTime.now().setZone(zone);
    const hasDate = obj.year !== undefined || obj.month !== undefined || obj.day !== undefined;
    const c: Fields = {
      year: obj.year ?? now.year,
      month: obj.month ?? (hasDate ? 1 : now.month),
      day: obj.day ?? (hasDate ? 1 : now.day),
      hour: obj.hour ?? 0, minute: obj.minute ?? 0, second: obj.second ?? 0, millisecond: obj.millisecond ?? 0,
    };
    if (c.month < 1 || c.month > 12 || c.day < 1 || c.day > daysInMonth(c.year, c.month)) return DateTime.invalid("unit out of range");
    return new DateTime(fieldsToTs(c, zone), zone);
  }

  /** Builds a date from wall-clock fields and an offset written in the input (if any). */
  private static fromParsed(c: Fields, offset: number | null, opts?: { zone?: string; setZone?: boolean }): DateTime {
    const zone = DateTime.z(opts);
    if (!zone) return DateTime.invalid("unsupported zone");
    if (c.month < 1 || c.month > 12 || c.day < 1 || c.day > daysInMonth(c.year, c.month) || c.hour > 24 || c.minute > 59 || c.second > 59) {
      return DateTime.invalid("unit out of range");
    }
    if (offset === null) return new DateTime(fieldsToTs(c, zone), zone);
    const ts = Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second, c.millisecond) - offset * 6e4;
    return new DateTime(ts, opts?.setZone ? (offset === 0 ? { fixed: 0 } : { fixed: offset }) : zone);
  }

  static fromISO(text: string, opts?: { zone?: string; setZone?: boolean }): DateTime {
    const m = /^([+-]\d{6}|\d{4})(?:-?(\d{2})(?:-?(\d{2}))?)?(?:[T ](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,9}))?)?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(String(text).trim());
    if (!m || (m[4] === undefined && m[8] !== undefined && !m[3])) return DateTime.invalid("unparsable");
    if (/ /.test(String(text).trim()) && m[4] !== undefined) return DateTime.invalid("unparsable");
    const offset = m[8] === undefined ? null : m[8].toUpperCase() === "Z" ? 0 : offsetMinutes(m[8]);
    return DateTime.fromParsed({
      year: Number(m[1]), month: Number(m[2] ?? 1), day: Number(m[3] ?? 1), hour: Number(m[4] ?? 0),
      minute: Number(m[5] ?? 0), second: Number(m[6] ?? 0), millisecond: m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0,
    }, offset, opts);
  }

  static fromSQL(text: string, opts?: { zone?: string; setZone?: boolean }): DateTime {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?)?(?: ?(Z|[+-]\d{2}(?::?\d{2})?|[A-Za-z_]+\/[A-Za-z_/]+))?$/.exec(String(text).trim());
    if (!m) return DateTime.invalid("unparsable");
    let offset: number | null = null;
    let o = opts;
    if (m[8]) {
      if (/\//.test(m[8])) o = { ...opts, zone: m[8] };
      else offset = m[8] === "Z" ? 0 : offsetMinutes(m[8]);
    }
    return DateTime.fromParsed({
      year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4] ?? 0), minute: Number(m[5] ?? 0),
      second: Number(m[6] ?? 0), millisecond: m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0,
    }, offset, o);
  }

  /** RFC 2822 and HTTP dates ("Tue, 01 Jul 2025 10:00:00 GMT"). */
  static fromRFC2822(text: string, opts?: { zone?: string; setZone?: boolean }): DateTime {
    const m = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{2,4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+(UT|GMT|[ECMP][SD]T|[+-]\d{4}|Z)$/i.exec(String(text).trim());
    if (!m) return DateTime.invalid("unparsable");
    const named: Record<string, number> = { UT: 0, GMT: 0, Z: 0, EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420 };
    const tz = m[7].toUpperCase();
    const offset = tz in named ? named[tz] : offsetMinutes(tz);
    let year = Number(m[3]);
    if (m[3].length === 2) year += year < 50 ? 2000 : 1900;
    return DateTime.fromParsed({
      year, month: MONTHS.findIndex((x) => x.slice(0, 3).toLowerCase() === m[2].toLowerCase()) + 1, day: Number(m[1]),
      hour: Number(m[4]), minute: Number(m[5]), second: Number(m[6] ?? 0), millisecond: 0,
    }, offset, opts);
  }
  static fromHTTP(text: string, opts?: { zone?: string; setZone?: boolean }): DateTime {
    return DateTime.fromRFC2822(text, opts);
  }

  /** Parses `text` with a Luxon format string (numeric tokens, month and weekday names, literals). */
  static fromFormat(text: string, fmt: string, opts?: { zone?: string; setZone?: boolean }): DateTime {
    const c: Fields = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 };
    let pm: boolean | null = null;
    let offset: number | null = null;
    let pattern = "^";
    const setters: Array<(v: string) => void> = [];
    for (const tok of tokenizeFormat(fmt)) {
      if (tok.literal) { pattern += escapeRe(tok.val); continue; }
      const t = tok.val;
      const num = (re: string, f: (n: number) => void) => { pattern += `(${re})`; setters.push((v) => f(Number(v))); };
      switch (t) {
        case "yyyy": num("\\d{4}", (n) => (c.year = n)); break;
        case "yy": num("\\d{2}", (n) => (c.year = n + (n < 60 ? 2000 : 1900))); break;
        case "y": num("\\d{1,6}", (n) => (c.year = n)); break;
        case "MM": case "LL": num("\\d{2}", (n) => (c.month = n)); break;
        case "M": case "L": num("\\d{1,2}", (n) => (c.month = n)); break;
        case "MMM": case "LLL": pattern += `(${MONTHS.map((x) => x.slice(0, 3)).join("|")})`; setters.push((v) => (c.month = MONTHS.findIndex((x) => x.slice(0, 3).toLowerCase() === v.toLowerCase()) + 1)); break;
        case "MMMM": case "LLLL": pattern += `(${MONTHS.join("|")})`; setters.push((v) => (c.month = MONTHS.findIndex((x) => x.toLowerCase() === v.toLowerCase()) + 1)); break;
        case "dd": num("\\d{2}", (n) => (c.day = n)); break;
        case "d": num("\\d{1,2}", (n) => (c.day = n)); break;
        case "HH": num("\\d{2}", (n) => (c.hour = n)); break;
        case "H": num("\\d{1,2}", (n) => (c.hour = n)); break;
        case "hh": num("\\d{2}", (n) => (c.hour = n % 12)); break;
        case "h": num("\\d{1,2}", (n) => (c.hour = n % 12)); break;
        case "mm": num("\\d{2}", (n) => (c.minute = n)); break;
        case "m": num("\\d{1,2}", (n) => (c.minute = n)); break;
        case "ss": num("\\d{2}", (n) => (c.second = n)); break;
        case "s": num("\\d{1,2}", (n) => (c.second = n)); break;
        case "SSS": num("\\d{3}", (n) => (c.millisecond = n)); break;
        case "S": num("\\d{1,3}", (n) => (c.millisecond = n)); break;
        case "a": pattern += "(AM|PM)"; setters.push((v) => (pm = v.toUpperCase() === "PM")); break;
        case "EEE": case "ccc": pattern += `(?:${WEEKDAYS.map((x) => x.slice(0, 3)).join("|")})`; break;
        case "EEEE": case "cccc": pattern += `(?:${WEEKDAYS.join("|")})`; break;
        case "ZZ": case "ZZZ": case "Z": pattern += "(Z|[+-]\\d{1,2}(?::?\\d{2})?)"; setters.push((v) => (offset = v === "Z" ? 0 : offsetMinutes(v))); break;
        case "X": num("-?\\d+", (n) => { const d = new Date(n * 1000); Object.assign(c, utcFields(d)); offset = 0; }); break;
        case "x": num("-?\\d+", (n) => { const d = new Date(n); Object.assign(c, utcFields(d)); offset = 0; }); break;
        default: return DateTime.invalid(`unsupported format token ${t}`);
      }
    }
    const m = new RegExp(pattern + "$", "i").exec(String(text));
    if (!m) return DateTime.invalid("unparsable");
    setters.forEach((f, k) => f(m[k + 1]));
    if (pm !== null) c.hour = (c.hour % 12) + (pm ? 12 : 0);
    return DateTime.fromParsed(c, offset, opts);
  }

  get isValid(): boolean {
    return this.invalidReason === null;
  }
  get isLuxonDateTime(): true {
    return true;
  }
  get offset(): number {
    if (this._o === undefined) this._o = this.isValid ? zoneOffset(this.zone, this.ts) : NaN;
    return this._o;
  }
  private get c(): Fields {
    if (!this._c) {
      const d = new Date(this.ts + this.offset * 6e4);
      this._c = utcFields(d);
    }
    return this._c;
  }
  get year(): number { return this.isValid ? this.c.year : NaN; }
  get month(): number { return this.isValid ? this.c.month : NaN; }
  get day(): number { return this.isValid ? this.c.day : NaN; }
  get hour(): number { return this.isValid ? this.c.hour : NaN; }
  get minute(): number { return this.isValid ? this.c.minute : NaN; }
  get second(): number { return this.isValid ? this.c.second : NaN; }
  get millisecond(): number { return this.isValid ? this.c.millisecond : NaN; }
  get quarter(): number { return Math.ceil(this.month / 3); }
  get weekday(): number {
    const d = new Date(Date.UTC(this.year, this.month - 1, this.day)).getUTCDay();
    return d === 0 ? 7 : d;
  }
  get weekdayLong(): string { return WEEKDAYS[this.weekday - 1]; }
  get weekdayShort(): string { return this.weekdayLong.slice(0, 3); }
  get monthLong(): string { return MONTHS[this.month - 1]; }
  get monthShort(): string { return this.monthLong.slice(0, 3); }
  get ordinal(): number {
    return Math.round((Date.UTC(this.year, this.month - 1, this.day) - Date.UTC(this.year, 0, 1)) / 864e5) + 1;
  }
  get weekNumber(): number { return isoWeek(this.year, this.month, this.day).week; }
  get weekYear(): number { return isoWeek(this.year, this.month, this.day).year; }
  get daysInMonth(): number { return daysInMonth(this.year, this.month); }
  get daysInYear(): number { return daysInMonth(this.year, 2) === 29 ? 366 : 365; }
  get isInLeapYear(): boolean { return this.daysInYear === 366; }
  get isWeekend(): boolean { return this.weekday >= 6; }
  get zoneName(): string { return zoneName(this.zone); }
  get offsetNameShort(): string { return this.zoneName; }
  get isOffsetFixed(): boolean { return "fixed" in this.zone || this.zone.iana === "UTC"; }
  get isInDST(): boolean {
    if (this.isOffsetFixed) return false;
    const jan = zoneOffset(this.zone, Date.UTC(this.year, 0, 1));
    const jul = zoneOffset(this.zone, Date.UTC(this.year, 6, 1));
    return jan !== jul && this.offset === Math.max(jan, jul);
  }

  get(unit: string): number {
    return (this as unknown as Record<string, number>)[unit];
  }
  toMillis(): number { return this.ts; }
  valueOf(): number { return this.ts; }
  toSeconds(): number { return this.ts / 1000; }
  toUnixInteger(): number { return Math.floor(this.ts / 1000); }
  toJSDate(): Date { return new Date(this.ts); }
  toObject(): Fields { return { ...this.c }; }

  toISO(opts: { suppressMilliseconds?: boolean; includeOffset?: boolean } = {}): string | null {
    if (!this.isValid) return null;
    return `${this.toISODate()}T${this.toISOTime(opts)}`;
  }
  toISODate(): string | null {
    if (!this.isValid) return null;
    const y = this.year;
    const ys = y > 9999 || y < 0 ? (y < 0 ? "-" : "+") + String(Math.abs(y)).padStart(6, "0") : String(y).padStart(4, "0");
    return `${ys}-${pad(this.month)}-${pad(this.day)}`;
  }
  toISOTime(opts: { suppressMilliseconds?: boolean; includeOffset?: boolean } = {}): string | null {
    if (!this.isValid) return null;
    let s = `${pad(this.hour)}:${pad(this.minute)}:${pad(this.second)}`;
    if (!(opts.suppressMilliseconds && this.millisecond === 0)) s += `.${pad(this.millisecond, 3)}`;
    if (opts.includeOffset !== false) s += this.offset === 0 && this.isOffsetFixed ? "Z" : formatOffset(this.offset, "short");
    return s;
  }
  toSQLDate(): string | null { return this.toISODate(); }
  toSQL(): string | null {
    if (!this.isValid) return null;
    return `${this.toISODate()} ${pad(this.hour)}:${pad(this.minute)}:${pad(this.second)}.${pad(this.millisecond, 3)} ${formatOffset(this.offset, "short")}`;
  }
  toRFC2822(): string | null {
    if (!this.isValid) return null;
    return this.toFormat("EEE, dd LLL yyyy HH:mm:ss ZZZ");
  }
  toHTTP(): string | null {
    if (!this.isValid) return null;
    return this.toUTC().toFormat("EEE, dd LLL yyyy HH:mm:ss 'GMT'");
  }
  toString(): string {
    return this.isValid ? (this.toISO() as string) : "Invalid DateTime";
  }
  toJSON(): string | null {
    return this.toISO();
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `DateTime { ${this.toString()} }`;
  }

  toFormat(fmt: string): string {
    if (!this.isValid) return "Invalid DateTime";
    let out = "";
    for (const tok of tokenizeFormat(fmt)) {
      out += tok.literal ? tok.val : this.formatToken(tok.val);
    }
    return out;
  }

  private formatToken(t: string): string {
    const h12 = this.hour % 12 === 0 ? 12 : this.hour % 12;
    switch (t) {
      case "yyyy": return String(this.year).padStart(4, "0");
      case "yy": return pad(Math.abs(this.year) % 100);
      case "y": return String(this.year);
      case "yyyyyy": return String(this.year).padStart(6, "0");
      case "kkkk": return String(this.weekYear).padStart(4, "0");
      case "kk": return pad(this.weekYear % 100);
      case "q": return String(this.quarter);
      case "qq": return pad(this.quarter);
      case "M": case "L": return String(this.month);
      case "MM": case "LL": return pad(this.month);
      case "MMM": case "LLL": return this.monthShort;
      case "MMMM": case "LLLL": return this.monthLong;
      case "MMMMM": case "LLLLL": return this.monthLong[0];
      case "d": return String(this.day);
      case "dd": return pad(this.day);
      case "o": return String(this.ordinal);
      case "ooo": return pad(this.ordinal, 3);
      case "E": case "c": return String(this.weekday);
      case "EEE": case "ccc": return this.weekdayShort;
      case "EEEE": case "cccc": return this.weekdayLong;
      case "EEEEE": case "ccccc": return this.weekdayLong[0];
      case "W": return String(this.weekNumber);
      case "WW": return pad(this.weekNumber);
      case "H": return String(this.hour);
      case "HH": return pad(this.hour);
      case "h": return String(h12);
      case "hh": return pad(h12);
      case "m": return String(this.minute);
      case "mm": return pad(this.minute);
      case "s": return String(this.second);
      case "ss": return pad(this.second);
      case "S": return String(this.millisecond);
      case "SSS": return pad(this.millisecond, 3);
      case "u": return pad(this.millisecond, 3);
      case "a": return this.hour < 12 ? "AM" : "PM";
      case "Z": return formatOffset(this.offset, "narrow");
      case "ZZ": return formatOffset(this.offset, "short");
      case "ZZZ": return formatOffset(this.offset, "techie");
      case "z": return this.zoneName;
      case "X": return String(Math.floor(this.ts / 1000));
      case "x": return String(this.ts);
      case "D": return `${this.month}/${this.day}/${this.year}`;
      case "DD": return `${this.monthShort} ${this.day}, ${this.year}`;
      case "DDD": return `${this.monthLong} ${this.day}, ${this.year}`;
      case "DDDD": return `${this.weekdayLong}, ${this.monthLong} ${this.day}, ${this.year}`;
      case "t": return `${h12}:${pad(this.minute)} ${this.hour < 12 ? "AM" : "PM"}`;
      case "tt": return `${h12}:${pad(this.minute)}:${pad(this.second)} ${this.hour < 12 ? "AM" : "PM"}`;
      case "T": return `${pad(this.hour)}:${pad(this.minute)}`;
      case "TT": return `${pad(this.hour)}:${pad(this.minute)}:${pad(this.second)}`;
      case "f": return `${this.formatToken("D")}, ${this.formatToken("t")}`;
      case "ff": return `${this.formatToken("DD")}, ${this.formatToken("t")}`;
      case "F": return `${this.formatToken("D")}, ${this.formatToken("tt")}`;
      case "FF": return `${this.formatToken("DD")}, ${this.formatToken("tt")}`;
      default: return t;
    }
  }

  toLocaleString(preset?: Intl.DateTimeFormatOptions, opts?: { locale?: string }): string {
    if (!this.isValid) return "Invalid DateTime";
    const timeZone = "iana" in this.zone ? this.zone.iana : "UTC";
    const shifted = "fixed" in this.zone ? new Date(this.ts + this.zone.fixed * 6e4) : new Date(this.ts);
    return new Intl.DateTimeFormat(opts?.locale ?? "en-US", { timeZone, ...(preset ?? { year: "numeric", month: "numeric", day: "numeric" }) }).format(shifted);
  }

  private with(ts: number, zone: Zone = this.zone): DateTime {
    return new DateTime(ts, zone);
  }

  setZone(zone: string | Zone, opts?: { keepLocalTime?: boolean }): DateTime {
    const z = parseZone(zone);
    if (!z) return DateTime.invalid("unsupported zone");
    if (opts?.keepLocalTime) return this.with(fieldsToTs(this.c, z), z);
    return this.with(this.ts, z);
  }
  toUTC(): DateTime { return this.setZone("UTC"); }
  toLocal(): DateTime { return this.setZone({ iana: defaultZoneName }); }

  set(values: Partial<Fields> & { weekday?: number }): DateTime {
    if (!this.isValid) return this;
    const c = { ...this.c };
    for (const k of Object.keys(values) as Array<keyof Fields>) if (k in c) c[k] = Number(values[k]);
    if (values.month !== undefined || values.year !== undefined) c.day = Math.min(c.day, daysInMonth(c.year, c.month));
    let dt = this.with(fieldsToTs(c, this.zone));
    if (values.weekday !== undefined) dt = dt.plus({ days: Number(values.weekday) - dt.weekday });
    return dt;
  }

  plus(d: unknown): DateTime {
    if (!this.isValid) return this;
    const v = toDuration(d).values;
    const c = { ...this.c };
    const year = c.year + Math.trunc(v.years ?? 0);
    const month = c.month + Math.trunc(v.months ?? 0) + Math.trunc(v.quarters ?? 0) * 3;
    const ny = year + Math.floor((month - 1) / 12);
    const nm = (((month - 1) % 12) + 12) % 12 + 1;
    const day = Math.min(c.day, daysInMonth(ny, nm)) + Math.trunc(v.days ?? 0) + Math.trunc(v.weeks ?? 0) * 7;
    const local = Date.UTC(ny, nm - 1, day, c.hour, c.minute, c.second, c.millisecond);
    let ts = fieldsToTsFrom(local, this.zone);
    const frac = new Duration({
      years: (v.years ?? 0) - Math.trunc(v.years ?? 0), quarters: (v.quarters ?? 0) - Math.trunc(v.quarters ?? 0),
      months: (v.months ?? 0) - Math.trunc(v.months ?? 0), weeks: (v.weeks ?? 0) - Math.trunc(v.weeks ?? 0),
      days: (v.days ?? 0) - Math.trunc(v.days ?? 0), hours: v.hours ?? 0, minutes: v.minutes ?? 0,
      seconds: v.seconds ?? 0, milliseconds: v.milliseconds ?? 0,
    }).toMillis();
    ts += frac;
    return this.with(ts);
  }
  minus(d: unknown): DateTime {
    const dur = toDuration(d);
    const neg: Partial<Record<Unit, number>> = {};
    for (const [k, n] of Object.entries(dur.values)) neg[k as Unit] = -(n as number);
    return this.plus(new Duration(neg));
  }

  startOf(unit: string): DateTime {
    if (!this.isValid) return this;
    const u = SINGULAR[unit];
    const c = { ...this.c };
    switch (u) {
      case "years": c.month = 1; // falls through
      case "quarters": if (u === "quarters") c.month = (Math.ceil(c.month / 3) - 1) * 3 + 1; // falls through
      case "months": c.day = 1; // falls through
      case "weeks": case "days": c.hour = 0; // falls through
      case "hours": c.minute = 0; // falls through
      case "minutes": c.second = 0; // falls through
      case "seconds": c.millisecond = 0; break;
      case "milliseconds": break;
      default: throw new Error(`Invalid unit ${unit}`);
    }
    let dt = this.with(fieldsToTs(c, this.zone));
    if (u === "weeks") dt = dt.minus({ days: dt.weekday - 1 });
    return dt;
  }
  endOf(unit: string): DateTime {
    const u = SINGULAR[unit];
    return this.startOf(unit).plus({ [u]: 1 }).minus({ milliseconds: 1 });
  }

  /** Luxon's diff: calendar units (years ... days) counted on the calendar, the lowest one with a fraction; clock units from what is left. */
  diff(other: DateTime, unit: string | string[] = "milliseconds"): Duration {
    const wanted = (Array.isArray(unit) ? unit : [unit]).map((u) => SINGULAR[u] ?? (u as Unit));
    const units = UNITS.filter((u) => wanted.includes(u));
    const otherIsLater = other.ts > this.ts;
    const result = calendarDiff(otherIsLater ? this : other, otherIsLater ? other : this, units);
    if (otherIsLater) for (const k of Object.keys(result) as Unit[]) result[k] = -result[k]!;
    return new Duration(result);
  }

  diffNow(unit?: string | string[]): Duration {
    return this.diff(DateTime.now(), unit);
  }
  hasSame(other: DateTime, unit: string): boolean {
    const o = other.setZone(this.zone);
    return this.startOf(unit).ts === o.startOf(unit).ts;
  }
  equals(other: DateTime): boolean {
    return other instanceof DateTime && this.ts === other.ts && zoneName(this.zone) === zoneName(other.zone);
  }
}

function pad(n: number, w = 2): string {
  const s = String(Math.abs(Math.trunc(n))).padStart(w, "0");
  return n < 0 ? "-" + s : s;
}

function utcFields(d: Date): Fields {
  return {
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(),
    minute: d.getUTCMinutes(), second: d.getUTCSeconds(), millisecond: d.getUTCMilliseconds(),
  };
}

function offsetMinutes(s: string): number {
  const m = /^([+-])(\d{2}):?(\d{2})?$/.exec(s.trim());
  if (!m) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

function isoWeek(year: number, month: number, day: number): { year: number; week: number } {
  const d = new Date(Date.UTC(year, month - 1, day));
  const wd = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - wd);
  const y = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7);
  return { year: y, week };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Splits a Luxon format string into runs of the same letter and quoted or non-letter literals. */
function tokenizeFormat(fmt: string): Array<{ literal: boolean; val: string }> {
  const out: Array<{ literal: boolean; val: string }> = [];
  let i = 0;
  while (i < fmt.length) {
    const ch = fmt[i];
    if (ch === "'") {
      const end = fmt.indexOf("'", i + 1);
      const text = end < 0 ? fmt.slice(i + 1) : fmt.slice(i + 1, end);
      out.push({ literal: true, val: text === "" && end === i + 1 ? "'" : text });
      i = end < 0 ? fmt.length : end + 1;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let j = i;
      while (j < fmt.length && fmt[j] === ch) j++;
      out.push({ literal: false, val: fmt.slice(i, j) });
      i = j;
      continue;
    }
    out.push({ literal: true, val: ch });
    i++;
  }
  return out;
}

/** n8n's order of attempts when it turns a value into a date (type-validation.ts tryToParseDateTime). */
export function parseDateTime(value: unknown, zone?: string): DateTime | null {
  if (value instanceof DateTime && value.isValid) return value;
  if (value instanceof Date) {
    const d = DateTime.fromJSDate(value, { zone });
    if (d.isValid) return d;
  }
  const s = String(value).trim();
  for (const parse of [DateTime.fromISO, DateTime.fromHTTP, DateTime.fromRFC2822, DateTime.fromSQL]) {
    const d = parse(s, { zone, setZone: true });
    if (d.isValid) return d;
  }
  const ms = Date.parse(s);
  if (Number.isFinite(ms)) return DateTime.fromMillis(ms, { zone });
  return null;
}
