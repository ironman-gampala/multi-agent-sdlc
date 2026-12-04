export type LlmMode = "live" | "mock";

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}=${raw}: expected an integer from ${min} to ${max}`);
  }
  return n;
}

function num(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`Invalid ${name}=${raw}: expected a number from ${min} to ${max}`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = (env[name] ?? "").toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes"].includes(raw)) return true;
  if (["0", "false", "no"].includes(raw)) return false;
  throw new Error(`Invalid ${name}=${raw}: expected true or false`);
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const DEFAULT_ALLOWED_DEPS = ["express", "zod", "uuid", "cors", "helmet", "cookie-parser", "express-rate-limit"];

export interface Config {
  port: number;
  dataDir: string;
  llmMode: LlmMode;
  model: string;
  effort: Effort;
  execution: "docker" | "off";
  allowedDeps: string[];
  defaultBudgetUsd: number;
  maxBudgetUsd: number;
  allowSignup: boolean;
  secureCookies: boolean;
  maxConcurrentRuns: number;
  maxIdeaChars: number;
  maxReworkCycles: number;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const hasKey = Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
  const modeRaw = (env.LLM_MODE || (hasKey ? "live" : "mock")).toLowerCase();
  if (modeRaw !== "live" && modeRaw !== "mock") {
    throw new Error(`Invalid LLM_MODE=${modeRaw}: expected live or mock`);
  }
  if (modeRaw === "live" && !hasKey) {
    throw new Error("LLM_MODE=live needs ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN)");
  }
  const effort = (env.AGENT_EFFORT || "high") as Effort;
  if (!EFFORTS.includes(effort)) throw new Error(`Invalid AGENT_EFFORT=${effort}`);
  const level = (env.LOG_LEVEL || "info") as Config["logLevel"];
  if (!["debug", "info", "warn", "error"].includes(level)) throw new Error(`Invalid LOG_LEVEL=${level}`);
  const execution = (env.EXECUTION || "docker").toLowerCase();
  if (execution !== "docker" && execution !== "off") throw new Error(`Invalid EXECUTION=${execution}: expected docker or off`);
  const allowedDeps = env.ALLOWED_DEPENDENCIES !== undefined && env.ALLOWED_DEPENDENCIES !== ""
    ? env.ALLOWED_DEPENDENCIES.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_DEPS;
  const maxBudgetUsd = num(env, "MAX_RUN_BUDGET_USD", 25, 0.01, 1000);
  const defaultBudgetUsd = num(env, "DEFAULT_RUN_BUDGET_USD", 5, 0.01, 1000);
  if (defaultBudgetUsd > maxBudgetUsd) throw new Error("DEFAULT_RUN_BUDGET_USD cannot be above MAX_RUN_BUDGET_USD");

  return {
    port: int(env, "PORT", 8080, 1, 65535),
    dataDir: env.DATA_DIR || "./data",
    llmMode: modeRaw,
    model: env.ANTHROPIC_MODEL || "claude-opus-5-5",
    effort,
    execution,
    allowedDeps,
    defaultBudgetUsd,
    maxBudgetUsd,
    allowSignup: bool(env, "ALLOW_SIGNUP", false),
    secureCookies: bool(env, "SECURE_COOKIES", env.NODE_ENV === "production"),
    maxConcurrentRuns: int(env, "MAX_CONCURRENT_RUNS", 2, 1, 50),
    maxIdeaChars: int(env, "MAX_IDEA_CHARS", 4000, 20, 50000),
    maxReworkCycles: int(env, "MAX_REWORK_CYCLES", 2, 0, 5),
    logLevel: level,
  };
}
