import { ChatAnthropic } from "@langchain/anthropic";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { log } from "../logger.js";
import { geminiSchema } from "./gemini.js";
import { LlmError, type Conversation, type ConversationOptions, type LlmProvider, type Turn, type TurnInput } from "./types.js";

// LangChain chat models behind the same Conversation interface as the native
// SDK providers, so agents, guardrails, tracing and evals don't change. The
// assistant's messages are kept exactly as LangChain returns them, which keeps
// Gemini thought signatures and Claude thinking blocks intact across turns.

function text(content: AIMessage["content"]): string {
  if (typeof content === "string") return content;
  return content.map((b) => (typeof b === "string" ? b : b.type === "text" && "text" in b ? String(b.text) : "")).join("");
}

function statusOf(err: unknown): number | undefined {
  const e = err as { status?: number; response?: { status?: number }; message?: string };
  return e.status ?? e.response?.status ?? (e.message?.match(/\b(4\d\d|5\d\d)\b/) ? Number(e.message.match(/\b(4\d\d|5\d\d)\b/)![1]) : undefined);
}

class LangChainConversation implements Conversation {
  private messages: BaseMessage[];
  private bound: ReturnType<NonNullable<BaseChatModel["bindTools"]>>;

  constructor(
    model: BaseChatModel,
    private opts: ConversationOptions,
    gemini: boolean,
  ) {
    this.messages = [new SystemMessage(opts.system)];
    const tools = opts.tools.map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: (gemini ? geminiSchema(t.parameters) : t.parameters) as Record<string, unknown> },
    }));
    if (!model.bindTools) throw new Error(`${opts.model} does not support tool calling in LangChain`);
    this.bound = model.bindTools(tools, { tool_choice: "auto" } as never);
  }

  async next(input: TurnInput, signal?: AbortSignal): Promise<Turn> {
    const added: BaseMessage[] = [];
    for (const r of input.toolResults ?? []) {
      added.push(new ToolMessage({ tool_call_id: r.id, name: r.name, content: typeof r.result === "string" ? r.result : JSON.stringify(r.result), status: r.isError ? "error" : "success" }));
    }
    if (input.text) added.push(new HumanMessage(input.text));
    this.messages.push(...added);

    const started = Date.now();
    let msg: AIMessage;
    try {
      msg = (await this.bound.invoke(this.messages, { signal })) as AIMessage;
    } catch (err) {
      this.messages.splice(this.messages.length - added.length, added.length); // let the caller retry the same turn
      if (signal?.aborted) throw new LlmError("Cancelled", false);
      const status = statusOf(err);
      const m = err instanceof Error ? err.message : String(err);
      if (status === 401 || status === 403 || /api key/i.test(m)) throw new LlmError(`${this.opts.model}: the API key was rejected.`, false);
      if (status === 429) throw new LlmError(`${this.opts.model}: quota or rate limit hit (429). Resume later.`, true);
      if (status && status >= 500) throw new LlmError(`${this.opts.model} is unavailable (${status}). Resume in a minute.`, true);
      if (status === 400) throw new LlmError(`${this.opts.model} rejected the request: ${m.slice(0, 300)}`, false);
      throw new LlmError(`${this.opts.model} call failed: ${m.slice(0, 300)}`, true);
    }
    this.messages.push(msg);

    const u = msg.usage_metadata;
    const cacheRead = u?.input_token_details?.cache_read ?? 0;
    const cacheWrite = u?.input_token_details?.cache_creation ?? 0;
    const usage = u
      ? { inputTokens: Math.max(0, u.input_tokens - cacheRead - cacheWrite), outputTokens: u.output_tokens, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }
      : null;
    const model = String(msg.response_metadata?.model_name ?? msg.response_metadata?.model ?? this.opts.model);
    const finish = String(msg.response_metadata?.finish_reason ?? msg.response_metadata?.stop_reason ?? "");
    log.debug("llm.turn", { provider: "langchain", model, ms: Date.now() - started, finish, ...(usage ?? {}) });
    if (/refusal/i.test(finish)) throw new LlmError(`${model} declined this step.`, false, usage, model);
    const toolCalls = (msg.tool_calls ?? []).map((c, i) => ({ id: c.id ?? `call-${this.messages.length}-${i}`, name: c.name, args: (c.args ?? {}) as Record<string, unknown> }));
    const stop = /max_tokens|MAX_TOKENS|length/.test(finish) ? "max_tokens" : toolCalls.length ? "tool_use" : "end";
    return { text: text(msg.content), toolCalls, usage, model, stop };
  }
}

export class LangChainProvider implements LlmProvider {
  readonly name = "gemini" as const; // the provider family is decided per model in start()
  constructor(private make: (model: string, maxOutputTokens: number) => BaseChatModel = defaultModel) {}
  start(opts: ConversationOptions): Conversation {
    const gemini = !opts.model.startsWith("claude");
    return new LangChainConversation(this.make(opts.model, opts.maxOutputTokens ?? 32000), opts, gemini);
  }
}

function defaultModel(model: string, maxOutputTokens: number): BaseChatModel {
  if (model.startsWith("claude")) {
    return new ChatAnthropic({ model, maxTokens: Math.min(maxOutputTokens, 64000), maxRetries: 4 }) as unknown as BaseChatModel;
  }
  return new ChatGoogleGenerativeAI({ model, apiKey: process.env.GEMINI_API_KEY, maxOutputTokens, maxRetries: 6 }) as unknown as BaseChatModel;
}
