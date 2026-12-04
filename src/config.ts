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

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface Config {
  port: number;
  dataDir: string;
  llmMode: LlmMode;
  model: string;
  effort: Effort;
  appToken: string | null;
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

  return {
    port: int(env, "PORT", 8080, 1, 65535),
    dataDir: env.DATA_DIR || "./data",
    llmMode: modeRaw,
    model: env.ANTHROPIC_MODEL || "claude-opus-5-5",
    effort,
    appToken: env.APP_TOKEN ? env.APP_TOKEN : null,
    maxConcurrentRuns: int(env, "MAX_CONCURRENT_RUNS", 2, 1, 50),
    maxIdeaChars: int(env, "MAX_IDEA_CHARS", 4000, 20, 50000),
    maxReworkCycles: int(env, "MAX_REWORK_CYCLES", 2, 0, 5),
    logLevel: level,
  };
}
