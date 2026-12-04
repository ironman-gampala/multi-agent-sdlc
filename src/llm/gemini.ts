import { ApiError, FinishReason, GoogleGenAI, ThinkingLevel, type Content, type Part } from "@google/genai";
import { log } from "../logger.js";
import { LlmError, type Conversation, type ConversationOptions, type LlmProvider, type Turn, type TurnInput } from "./types.js";

/** Strips JSON Schema features Gemini does not accept and turns nullable type arrays into anyOf. */
export function geminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(geminiSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (["$schema", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"].includes(k)) continue;
    out[k] = geminiSchema(v);
  }
  if (Array.isArray(out.type)) {
    const types = out.type as string[];
    delete out.type;
    return { anyOf: types.map((t) => (t === "null" ? { type: "null" } : { ...out, type: t })) };
  }
  return out;
}

const LEVELS: Record<string, ThinkingLevel> = { low: ThinkingLevel.LOW, medium: ThinkingLevel.MEDIUM, high: ThinkingLevel.HIGH };

class GeminiConversation implements Conversation {
  private contents: Content[] = [];
  constructor(
    private client: GoogleGenAI,
    private opts: ConversationOptions,
    private thinking: string | null,
  ) {}

  async next(input: TurnInput, signal?: AbortSignal): Promise<Turn> {
    const parts: Part[] = [];
    for (const r of input.toolResults ?? []) {
      parts.push({ functionResponse: { id: r.id, name: r.name, response: r.isError ? { error: r.result } : { output: r.result } } });
    }
    if (input.text) parts.push({ text: input.text });
    this.contents.push({ role: "user", parts });

    const started = Date.now();
    let response;
    try {
      response = await this.client.models.generateContent({
        model: this.opts.model,
        contents: this.contents,
        config: {
          systemInstruction: this.opts.system,
          tools: [{ functionDeclarations: this.opts.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: geminiSchema(t.parameters) })) }],
          maxOutputTokens: this.opts.maxOutputTokens ?? 65536,
          ...(this.thinking ? { thinkingConfig: { thinkingLevel: LEVELS[this.thinking] } } : {}),
          abortSignal: signal,
        },
      });
    } catch (err) {
      this.contents.pop(); // let the caller retry the same turn
      if (signal?.aborted) throw new LlmError("Cancelled", false);
      if (err instanceof ApiError) {
        if (err.status === 400 && /API key/i.test(err.message)) throw new LlmError("Gemini API key was rejected.", false);
        if (err.status === 401 || err.status === 403) throw new LlmError(`Gemini refused the key (${err.status}).`, false);
        if (err.status === 429) throw new LlmError(`Gemini quota or rate limit hit on ${this.opts.model} (429). Enable billing in Google AI Studio or wait for the quota to reset, then Resume.`, true);
        if (err.status === 503 || err.status === 504) throw new LlmError(`Gemini ${this.opts.model} is overloaded (${err.status}) after retries. Resume in a minute.`, true);
        if (err.status === 400) throw new LlmError(`Gemini rejected the request: ${err.message.slice(0, 300)}`, false);
        throw new LlmError(`Gemini API error ${err.status}: ${err.message.slice(0, 200)}`, true);
      }
      throw new LlmError(`Gemini call failed: ${String(err)}`, true);
    }

    const m = response.usageMetadata ?? {};
    const cached = m.cachedContentTokenCount ?? 0;
    const usage = {
      inputTokens: Math.max(0, (m.promptTokenCount ?? 0) - cached),
      outputTokens: (m.candidatesTokenCount ?? 0) + (m.thoughtsTokenCount ?? 0), // thinking bills as output
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
    const model = response.modelVersion ?? this.opts.model;
    const cand = response.candidates?.[0];
    log.debug("llm.turn", { provider: "gemini", model, ms: Date.now() - started, finish: cand?.finishReason, ...usage });

    if (response.promptFeedback?.blockReason) throw new LlmError(`Gemini blocked the request (${response.promptFeedback.blockReason}).`, false, usage, model);
    if (!cand?.content) throw new LlmError(`Gemini returned no content (${cand?.finishReason ?? "unknown"}).`, true, usage, model);
    // Keep the model's parts exactly as returned (they carry thought signatures).
    this.contents.push(cand.content);

    const calls = (cand.content.parts ?? []).flatMap((p, i) =>
      p.functionCall ? [{ id: p.functionCall.id ?? `call-${this.contents.length}-${i}`, name: p.functionCall.name ?? "", args: (p.functionCall.args ?? {}) as Record<string, unknown> }] : [],
    );
    const text = (cand.content.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join("");
    const stop = cand.finishReason === FinishReason.MAX_TOKENS ? "max_tokens" : calls.length ? "tool_use" : "end";
    return { text, toolCalls: calls, usage, model, stop };
  }
}

export class GeminiProvider implements LlmProvider {
  readonly name = "gemini" as const;
  private client: GoogleGenAI;
  constructor(apiKey: string | undefined, private thinking: string | null = null, client?: GoogleGenAI) {
    // The SDK retries 408 / 429 / 5xx with exponential backoff (up to ~1 minute between tries).
    this.client = client ?? new GoogleGenAI({ apiKey, httpOptions: { timeout: 15 * 60_000, retryOptions: { attempts: 6, initialDelay: 2, maxDelay: 60 } } });
  }
  start(opts: ConversationOptions): Conversation {
    return new GeminiConversation(this.client, opts, this.thinking);
  }
}
