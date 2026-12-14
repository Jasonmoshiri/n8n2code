// Keeps keys out of the generated code.
//
// n8n keeps credentials in its own encrypted store and the workflow only names them, so each
// credential a node uses becomes environment variables (listed in .env.example). Keys typed
// straight into a workflow (an Authorization header, a token in a URL) are found by shape and
// by the name of the field they sit in, and replaced with a read of an environment variable.
// The values themselves are never written anywhere.

import { isExpression, splitTemplate } from "./template.ts";

export interface SecretUse {
  name: string;
  /** Node and field, for .env.example and the report. */
  where: string;
  why: string;
}

const PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{20,}/, "ANTHROPIC_API_KEY"],
  [/sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/, "OPENAI_API_KEY"],
  [/github_pat_[A-Za-z0-9_]{22,}/, "GITHUB_TOKEN"],
  [/gh[pousr]_[A-Za-z0-9]{36,}/, "GITHUB_TOKEN"],
  [/xox[abposr]-[A-Za-z0-9-]{10,}/, "SLACK_TOKEN"],
  [/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/, "SLACK_WEBHOOK_URL"],
  [/https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+/, "DISCORD_WEBHOOK_URL"],
  [/AKIA[0-9A-Z]{16}/, "AWS_ACCESS_KEY_ID"],
  [/AIza[0-9A-Za-z_-]{35}/, "GOOGLE_API_KEY"],
  [/(?:sk|rk)_live_[0-9a-zA-Z]{20,}/, "STRIPE_SECRET_KEY"],
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/, "TELEGRAM_BOT_TOKEN"],
  [/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, "API_TOKEN"],
];

/** Header and query names whose value is a key whatever it looks like. */
const SENSITIVE_FIELD = /^(authorization|proxy-authorization|x-api-key|api-key|apikey|api_key|x-auth-token|x-access-token|access_token|token|auth_token|secret|client_secret|password|key)$/i;

export function envName(text: string): string {
  const s = text.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
  return /^[A-Z]/.test(s) ? s : `N8N_${s || "SECRET"}`;
}

export class Secrets {
  readonly uses: SecretUse[] = [];
  /** Things a person must do by hand, for the report. */
  readonly warnings: string[] = [];
  private readonly byValue = new Map<string, string>();
  private readonly taken = new Set<string>();

  /** A fresh environment variable name (ACME_API_TOKEN, then ACME_API_TOKEN_2, ...). */
  claim(base: string, where: string, why: string): string {
    let name = envName(base);
    for (let k = 2; this.taken.has(name); k++) name = `${envName(base)}_${k}`;
    this.taken.add(name);
    this.uses.push({ name, where, why });
    return name;
  }

  private nameFor(value: string, hint: string, where: string): string {
    const known = this.byValue.get(value);
    if (known) return known;
    const name = this.claim(hint, where, "a key was typed into the workflow");
    this.byValue.set(value, name);
    return name;
  }

  /** The first hard-coded key in `text`, if any: [the key, a name hint]. */
  static find(text: string): [string, string] | null {
    for (const [re, hint] of PATTERNS) {
      const m = re.exec(text);
      if (m) return [m[0], hint];
    }
    return null;
  }

  /**
   * Returns the parameter tree with keys replaced by {{ $secret("NAME") }}. `field` is the name of
   * the header or query parameter the value belongs to, when there is one.
   */
  scrub(value: unknown, where: string, field?: string): unknown {
    if (typeof value === "string") return this.scrubString(value, where, field);
    if (Array.isArray(value)) return value.map((v, k) => this.scrub(v, `${where}[${k}]`));
    if (value !== null && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      // A { name, value } pair (HTTP headers, query parameters): the name says whether the value is a key.
      const pairName = typeof obj.name === "string" && "value" in obj ? obj.name : undefined;
      return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, this.scrub(v, `${where}.${k}`, k === "value" ? pairName : undefined)]));
    }
    return value;
  }

  private scrubString(value: string, where: string, field?: string): string {
    if (!isExpression(value)) {
      if (field && SENSITIVE_FIELD.test(field) && value.trim().length >= 8 && !value.includes("{{")) {
        const scheme = /^(Bearer|Basic|Token|Bot)\s+(\S+)$/i.exec(value.trim());
        const secret = scheme ? scheme[2] : value.trim();
        // Named after the node and the field: "Post to chat" + Authorization -> POST_TO_CHAT_TOKEN.
        const node = /^"([^"]+)"/.exec(where)?.[1];
        const base = /^(proxy-)?authorization$/i.test(field) ? "TOKEN" : field;
        const name = this.nameFor(secret, node ? `${node} ${base}` : base, where);
        return scheme ? `=${scheme[1]} {{ $secret("${name}") }}` : `={{ $secret("${name}") }}`;
      }
      let out = value;
      let changed = false;
      for (let hit = Secrets.find(out); hit; hit = Secrets.find(out)) {
        if (out.includes("{{")) {
          // Turning this text into an expression would change what its {{ }} mean.
          const name = this.nameFor(hit[0], hit[1], where);
          out = out.replace(hit[0], `[set ${name}]`);
          this.warnings.push(`${where}: a key was removed from text that also contains {{ }}; put $secret("${name}") back in by hand`);
          continue;
        }
        out = out.replace(hit[0], `{{ $secret("${this.nameFor(hit[0], hit[1], where)}") }}`);
        changed = true;
      }
      return changed ? `=${out}` : out;
    }
    // An expression: keys in its text parts become {{ $secret() }}; a key that is a whole string literal in code becomes $secret().
    let out = value;
    for (let hit = Secrets.find(out); hit; hit = Secrets.find(out)) {
      const name = this.nameFor(hit[0], hit[1], where);
      const inText = splitTemplate(out.slice(1)).some((c) => c.type === "text" && c.text.includes(hit[0]));
      if (inText) {
        out = out.replace(hit[0], `{{ $secret("${name}") }}`);
        continue;
      }
      const literal = new RegExp(`(['"\`])${hit[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`);
      if (literal.test(out)) {
        out = out.replace(literal, `$secret("${name}")`);
        continue;
      }
      out = out.replace(hit[0], `[set ${name}]`);
      this.warnings.push(`${where}: a key inside an expression was removed; put $secret("${name}") back in by hand`);
    }
    return out;
  }

  /** Hard-coded keys in Code node JavaScript: whole string literals become $secret("NAME"). */
  scrubCode(code: string, where: string): string {
    let out = code;
    for (let hit = Secrets.find(out); hit; hit = Secrets.find(out)) {
      const name = this.nameFor(hit[0], hit[1], where);
      const literal = new RegExp(`(['"\`])${hit[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`);
      if (literal.test(out)) {
        out = out.replace(literal, `$secret("${name}")`);
      } else {
        out = out.replace(hit[0], `[set ${name}]`);
        this.warnings.push(`${where}: a key in the code was removed; read it with $secret("${name}") instead`);
      }
    }
    return out;
  }

  /** .env.example: every name, empty, with where it is used. */
  envExample(workflowName: string): string {
    const lines = [`# Keys for "${workflowName}". Fill these in where the workflow runs; never commit real values.`, ""];
    for (const u of this.uses) lines.push(`# ${u.where}: ${u.why}`, `${u.name}=`, "");
    return lines.join("\n");
  }
}
