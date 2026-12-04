// Provider-neutral tool-calling chat. Each agent holds one Conversation and
// drives it turn by turn: send text and/or tool results, get text and tool calls.

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema (object)
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  name: string;
  result: unknown;
  isError?: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface Turn {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage | null; // null for simulated turns
  model: string;
  stop: "tool_use" | "end" | "max_tokens";
}

export interface TurnInput {
  text?: string;
  toolResults?: ToolResult[];
}

export interface Conversation {
  next(input: TurnInput, signal?: AbortSignal): Promise<Turn>;
}

export interface ConversationOptions {
  /** Agent role, used by the offline mock provider to pick its script. */
  role: string;
  model: string;
  system: string;
  tools: ToolDef[];
  maxOutputTokens?: number;
}

export interface LlmProvider {
  readonly name: "gemini" | "claude" | "mock";
  start(opts: ConversationOptions): Conversation;
}

/** A failed model call. `usage` is set when tokens were spent before the failure. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly usage: Usage | null = null,
    readonly model: string | null = null,
  ) {
    super(message);
  }
}
