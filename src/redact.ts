// Keeps secrets out of logs, traces, stored tool output and anything sent to a model.

const SECRET_ENV = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
const PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{10,}/g, // Anthropic
  /sk-[A-Za-z0-9_-]{20,}/g, // generic "sk-" keys
  /AIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /\bAQ\.[A-Za-z0-9_-]{20,}/g, // Google AI Studio keys
  /gh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

let values: string[] = [];

/** Collects secret values from the environment (call again after loading .env). */
export function loadSecrets(env: NodeJS.ProcessEnv = process.env, extra: string[] = []) {
  values = [
    ...Object.entries(env)
      .filter(([k, v]) => SECRET_ENV.test(k) && typeof v === "string" && v.trim().length >= 8)
      .map(([, v]) => (v as string).trim()),
    ...extra.filter((v) => v.length >= 8),
  ].sort((a, b) => b.length - a.length);
}

export function addSecret(v: string) {
  if (v.length >= 8 && !values.includes(v)) values.push(v);
}

export function redact(text: string): string {
  let out = text;
  for (const v of values) if (out.includes(v)) out = out.split(v).join("[REDACTED]");
  for (const p of PATTERNS) out = out.replace(p, "[REDACTED]");
  return out;
}

/** Redacts every string inside a JSON-able value. */
export function redactDeep<T>(v: T): T {
  if (typeof v === "string") return redact(v) as T;
  if (Array.isArray(v)) return v.map(redactDeep) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)])) as T;
  return v;
}

loadSecrets();
