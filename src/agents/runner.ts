import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { Config } from "../config.js";
import { log } from "../logger.js";
import { systemPrompt, userPrompt, type StageContext } from "./prompts.js";
import { STAGE_SCHEMAS, type CallId, type StageOutputMap } from "./schemas.js";
import { mockOutput } from "./mock.js";

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AgentResult<C extends CallId> {
  output: StageOutputMap[C];
  simulated: boolean;
  usage: AgentUsage | null;
  model: string | null;
}

export interface AgentRunner {
  run<C extends CallId>(call: C, ctx: StageContext, signal?: AbortSignal): Promise<AgentResult<C>>;
}

export class AgentError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly usage: AgentUsage | null = null,
    readonly model: string | null = null,
  ) {
    super(message);
  }
}

const MAX_TOKENS: Record<CallId, number> = { pm: 32000, engineer: 64000, qa: 48000, qa_triage: 32000, sre: 32000 };

/** Calls Claude with a per-stage JSON schema (structured outputs), streamed so long outputs never time out. */
export class ClaudeRunner implements AgentRunner {
  private client: Anthropic;

  constructor(private cfg: Config, client?: Anthropic) {
    // maxRetries covers 429 / 5xx / connection errors with backoff.
    this.client = client ?? new Anthropic({ maxRetries: 3, timeout: 30 * 60 * 1000 });
  }

  async run<C extends CallId>(call: C, ctx: StageContext, signal?: AbortSignal): Promise<AgentResult<C>> {
    const started = Date.now();
    const schema = STAGE_SCHEMAS[call];
    let message: Anthropic.Beta.Messages.BetaMessage;
    try {
      const stream = this.client.beta.messages.stream(
        {
          model: this.cfg.model,
          max_tokens: MAX_TOKENS[call],
          system: systemPrompt(call, this.cfg.allowedDeps),
          messages: [{ role: "user", content: userPrompt(call, ctx) }],
          output_config: { effort: this.cfg.effort, format: betaZodOutputFormat(schema) },
          // If the model declines for policy reasons, the API retries on its default fallback model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal },
      );
      message = await stream.finalMessage();
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) throw new AgentError("Claude API key was rejected.", false);
      if (err instanceof Anthropic.BadRequestError) throw new AgentError(`Claude API rejected the request: ${err.message}`, false);
      if (err instanceof Anthropic.RateLimitError) throw new AgentError("Claude API rate limit hit after retries.", true);
      if (err instanceof Anthropic.APIUserAbortError || signal?.aborted) throw new AgentError("Cancelled", false);
      if (err instanceof Anthropic.APIError) throw new AgentError(`Claude API error ${err.status ?? ""}: ${err.message}`, true);
      throw new AgentError(`Agent call failed: ${String(err)}`, true);
    }

    const u = message.usage;
    const usage: AgentUsage = {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    };
    log.info("agent.call", { provider: "claude", call, attempt: ctx.attempt, ms: Date.now() - started, model: message.model, stop: message.stop_reason, ...usage });

    if (message.stop_reason === "refusal") {
      throw new AgentError(`The model declined this ${call} step (${message.stop_details?.category ?? "no category"}).`, false, usage, message.model);
    }
    if (message.stop_reason === "max_tokens") {
      throw new AgentError(`The ${call} agent ran out of output tokens before finishing. Try a smaller idea.`, true, usage, message.model);
    }
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AgentError(`The ${call} agent returned output that is not valid JSON.`, true, usage, message.model);
    }
    const result = schema.safeParse(parsed);
    if (!result.success) throw new AgentError(`The ${call} agent's output did not match its schema: ${result.error.message.slice(0, 300)}`, true, usage, message.model);
    return { output: result.data as StageOutputMap[C], simulated: false, usage, model: message.model };
  }
}

/** Deterministic, offline agents that write a small but real app. Every artifact is labelled [Simulated]. */
export class MockRunner implements AgentRunner {
  constructor(private delayMs = 300) {}

  async run<C extends CallId>(call: C, ctx: StageContext, signal?: AbortSignal): Promise<AgentResult<C>> {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, this.delayMs);
      signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new AgentError("Cancelled", false));
      });
    });
    return { output: mockOutput(call, ctx), simulated: true, usage: null, model: null };
  }
}

export async function createRunner(cfg: Config): Promise<AgentRunner> {
  if (cfg.llmMode === "mock") return new MockRunner();
  if (cfg.provider === "gemini") {
    const { GeminiRunner } = await import("./gemini.js");
    return new GeminiRunner(cfg);
  }
  return new ClaudeRunner(cfg);
}
