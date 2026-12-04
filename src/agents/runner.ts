import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { Config } from "../config.js";
import { log } from "../logger.js";
import { systemPrompt, userPrompt, type StageContext } from "./prompts.js";
import { STAGE_SCHEMAS, type StageId, type StageOutputMap } from "./schemas.js";
import { mockOutput } from "./mock.js";

export interface AgentResult<S extends StageId> {
  output: StageOutputMap[S];
  simulated: boolean;
  usage: { inputTokens: number; outputTokens: number } | null;
}

export interface AgentRunner {
  run<S extends StageId>(stage: S, ctx: StageContext, signal?: AbortSignal): Promise<AgentResult<S>>;
}

export class AgentError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

/** Calls Claude with a per-stage JSON schema (structured outputs). */
export class ClaudeRunner implements AgentRunner {
  private client: Anthropic;

  constructor(private cfg: Config, client?: Anthropic) {
    // maxRetries covers 429 / 5xx / connection errors with backoff.
    this.client = client ?? new Anthropic({ maxRetries: 3, timeout: 20 * 60 * 1000 });
  }

  async run<S extends StageId>(stage: S, ctx: StageContext, signal?: AbortSignal): Promise<AgentResult<S>> {
    const started = Date.now();
    try {
      const response = await this.client.beta.messages.parse(
        {
          model: this.cfg.model,
          max_tokens: 32000,
          system: systemPrompt(stage),
          messages: [{ role: "user", content: userPrompt(stage, ctx) }],
          output_config: {
            effort: this.cfg.effort,
            format: betaZodOutputFormat(STAGE_SCHEMAS[stage]),
          },
          // If the model declines for policy reasons, the API retries on its default fallback model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal },
      );

      log.info("agent.call", {
        stage,
        attempt: ctx.attempt,
        ms: Date.now() - started,
        model: response.model,
        stop: response.stop_reason,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      });

      if (response.stop_reason === "refusal") {
        throw new AgentError(`The model declined this ${stage} step (${response.stop_details?.category ?? "no category"}).`, false);
      }
      if (response.stop_reason === "max_tokens") {
        throw new AgentError(`The ${stage} agent ran out of output tokens before finishing.`, true);
      }
      const parsed = response.parsed_output;
      if (!parsed) throw new AgentError(`The ${stage} agent returned output that did not match its schema.`, true);

      return {
        output: parsed as StageOutputMap[S],
        simulated: false,
        usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
      };
    } catch (err) {
      if (err instanceof AgentError) throw err;
      if (err instanceof Anthropic.AuthenticationError) throw new AgentError("Claude API key was rejected.", false);
      if (err instanceof Anthropic.BadRequestError) throw new AgentError(`Claude API rejected the request: ${err.message}`, false);
      if (err instanceof Anthropic.RateLimitError) throw new AgentError("Claude API rate limit hit after retries.", true);
      if (err instanceof Anthropic.APIError) throw new AgentError(`Claude API error ${err.status ?? ""}: ${err.message}`, true);
      throw new AgentError(`Agent call failed: ${String(err)}`, true);
    }
  }
}

/** Deterministic, offline agents. Every output is labelled [Simulated]. */
export class MockRunner implements AgentRunner {
  constructor(private delayMs = 600) {}

  async run<S extends StageId>(stage: S, ctx: StageContext, signal?: AbortSignal): Promise<AgentResult<S>> {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, this.delayMs);
      signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new AgentError("aborted", false));
      });
    });
    return { output: mockOutput(stage, ctx), simulated: true, usage: null };
  }
}

export function createRunner(cfg: Config): AgentRunner {
  return cfg.llmMode === "live" ? new ClaudeRunner(cfg) : new MockRunner();
}
