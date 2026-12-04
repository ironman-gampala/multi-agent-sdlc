import { ApiError, FinishReason, GoogleGenAI, ThinkingLevel } from "@google/genai";
import { z } from "zod";
import type { Config } from "../config.js";
import { log } from "../logger.js";
import { systemPrompt, userPrompt, type StageContext } from "./prompts.js";
import { STAGE_SCHEMAS, type CallId, type StageOutputMap } from "./schemas.js";
import { AgentError, type AgentResult, type AgentRunner, type AgentUsage } from "./runner.js";

const MAX_OUTPUT_TOKENS = 65536;

/**
 * Converts a Zod schema to the JSON Schema subset Gemini's structured output
 * accepts: no $schema, no numeric bounds, and nullable types as anyOf.
 * The full Zod schema still validates the response afterwards.
 */
export function geminiJsonSchema(schema: z.ZodType): unknown {
  const clean = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(clean);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema" || k === "minimum" || k === "maximum" || k === "exclusiveMinimum" || k === "exclusiveMaximum") continue;
      out[k] = clean(v);
    }
    if (Array.isArray(out.type)) {
      const types = out.type as string[];
      delete out.type;
      const rest = { ...out };
      return { anyOf: types.map((t) => (t === "null" ? { type: "null" } : { ...rest, type: t })) };
    }
    return out;
  };
  return clean(z.toJSONSchema(schema));
}

const LEVELS: Record<string, ThinkingLevel> = {
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

/** Calls Gemini with a per-stage JSON schema (structured output). */
export class GeminiRunner implements AgentRunner {
  private client: GoogleGenAI;

  constructor(private cfg: Config, client?: GoogleGenAI) {
    // The SDK retries 408 / 429 / 5xx with exponential backoff.
    this.client = client ?? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { timeout: 20 * 60_000, retryOptions: { attempts: 4 } } });
  }

  async run<C extends CallId>(call: C, ctx: StageContext, signal?: AbortSignal): Promise<AgentResult<C>> {
    const started = Date.now();
    const schema = STAGE_SCHEMAS[call];
    let response;
    try {
      response = await this.client.models.generateContent({
        model: this.cfg.model,
        contents: [{ role: "user", parts: [{ text: userPrompt(call, ctx) }] }],
        config: {
          systemInstruction: systemPrompt(call, this.cfg.allowedDeps),
          responseMimeType: "application/json",
          responseJsonSchema: geminiJsonSchema(schema),
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          ...(this.cfg.geminiThinkingLevel ? { thinkingConfig: { thinkingLevel: LEVELS[this.cfg.geminiThinkingLevel] } } : {}),
          abortSignal: signal,
        },
      });
    } catch (err) {
      if (signal?.aborted) throw new AgentError("Cancelled", false);
      if (err instanceof ApiError) {
        if (err.status === 400 && /API key/i.test(err.message)) throw new AgentError("Gemini API key was rejected.", false);
        if (err.status === 401 || err.status === 403) throw new AgentError(`Gemini API refused the key (${err.status}): ${err.message.slice(0, 200)}`, false);
        if (err.status === 429) throw new AgentError("Gemini rate limit or quota hit after retries. Check your quota in Google AI Studio.", true);
        if (err.status === 400) throw new AgentError(`Gemini API rejected the request: ${err.message.slice(0, 300)}`, false);
        throw new AgentError(`Gemini API error ${err.status}: ${err.message.slice(0, 200)}`, true);
      }
      throw new AgentError(`Gemini call failed: ${String(err)}`, true);
    }

    const m = response.usageMetadata ?? {};
    const cached = m.cachedContentTokenCount ?? 0;
    const usage: AgentUsage = {
      inputTokens: Math.max(0, (m.promptTokenCount ?? 0) - cached),
      // Thinking tokens bill as output on Gemini.
      outputTokens: (m.candidatesTokenCount ?? 0) + (m.thoughtsTokenCount ?? 0),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
    const model = response.modelVersion ?? this.cfg.model;
    const finish = response.candidates?.[0]?.finishReason;
    log.info("agent.call", { provider: "gemini", call, attempt: ctx.attempt, ms: Date.now() - started, model, stop: finish, ...usage });

    if (response.promptFeedback?.blockReason) throw new AgentError(`Gemini blocked this ${call} request (${response.promptFeedback.blockReason}).`, false, usage, model);
    if (finish === FinishReason.MAX_TOKENS) throw new AgentError(`The ${call} agent ran out of output tokens before finishing. Try a smaller idea.`, true, usage, model);
    if (finish && finish !== FinishReason.STOP) throw new AgentError(`Gemini stopped the ${call} step early (${finish}).`, true, usage, model);

    const text = response.text ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AgentError(`The ${call} agent returned output that is not valid JSON.`, true, usage, model);
    }
    const result = schema.safeParse(parsed);
    if (!result.success) throw new AgentError(`The ${call} agent's output did not match its schema: ${result.error.message.slice(0, 300)}`, true, usage, model);
    return { output: result.data as StageOutputMap[C], simulated: false, usage, model };
  }
}
