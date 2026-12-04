import Anthropic from "@anthropic-ai/sdk";
import { log } from "../logger.js";
import { LlmError, type Conversation, type ConversationOptions, type LlmProvider, type Turn, type TurnInput } from "./types.js";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

class ClaudeConversation implements Conversation {
  private messages: Anthropic.Messages.MessageParam[] = [];
  constructor(
    private client: Anthropic,
    private opts: ConversationOptions,
    private effort: Effort,
  ) {}

  async next(input: TurnInput, signal?: AbortSignal): Promise<Turn> {
    const content: Anthropic.Messages.ContentBlockParam[] = [];
    for (const r of input.toolResults ?? []) {
      content.push({ type: "tool_result", tool_use_id: r.id, content: typeof r.result === "string" ? r.result : JSON.stringify(r.result), is_error: r.isError });
    }
    if (input.text) content.push({ type: "text", text: input.text });
    this.messages.push({ role: "user", content });

    const started = Date.now();
    let message: Anthropic.Messages.Message;
    try {
      const stream = this.client.messages.stream(
        {
          model: this.opts.model,
          max_tokens: this.opts.maxOutputTokens ?? 64000,
          system: this.opts.system,
          messages: this.messages,
          tools: this.opts.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Messages.Tool.InputSchema })),
          tool_choice: { type: "auto" },
          output_config: { effort: this.effort },
        },
        { signal },
      );
      message = await stream.finalMessage();
    } catch (err) {
      this.messages.pop();
      if (signal?.aborted || err instanceof Anthropic.APIUserAbortError) throw new LlmError("Cancelled", false);
      if (err instanceof Anthropic.AuthenticationError) throw new LlmError("Claude API key was rejected.", false);
      if (err instanceof Anthropic.RateLimitError) throw new LlmError("Claude rate limit hit after retries. Resume shortly.", true);
      if (err instanceof Anthropic.BadRequestError) throw new LlmError(`Claude API rejected the request: ${err.message.slice(0, 300)}`, false);
      if (err instanceof Anthropic.APIError) throw new LlmError(`Claude API error ${err.status ?? ""}: ${err.message.slice(0, 200)}`, true);
      throw new LlmError(`Claude call failed: ${String(err)}`, true);
    }

    const u = message.usage;
    const usage = {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    };
    log.debug("llm.turn", { provider: "claude", model: message.model, ms: Date.now() - started, stop: message.stop_reason, ...usage });
    if (message.stop_reason === "refusal") throw new LlmError(`Claude declined this step (${message.stop_details?.category ?? "no category"}).`, false, usage, message.model);
    // Append the full assistant content (thinking blocks included) so the history stays valid.
    this.messages.push({ role: "assistant", content: message.content });
    const toolCalls = message.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }] : []));
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const stop = message.stop_reason === "max_tokens" ? "max_tokens" : toolCalls.length ? "tool_use" : "end";
    return { text, toolCalls, usage, model: message.model, stop };
  }
}

export class ClaudeProvider implements LlmProvider {
  readonly name = "claude" as const;
  private client: Anthropic;
  constructor(private effort: Effort = "high", client?: Anthropic) {
    this.client = client ?? new Anthropic({ maxRetries: 4, timeout: 30 * 60_000 });
  }
  start(opts: ConversationOptions): Conversation {
    return new ClaudeConversation(this.client, opts, this.effort);
  }
}
