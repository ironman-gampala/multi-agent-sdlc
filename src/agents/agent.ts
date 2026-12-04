import { z } from "zod";
import type { Conversation, ToolCall, ToolDef, ToolResult, Turn, Usage } from "../llm/types.js";
import { LlmError } from "../llm/types.js";

/** A tool an agent can call. `run` returns a JSON-able result for the model. */
export interface AgentTool<A = any> {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  run(args: A): Promise<unknown>;
}

/** Defines a tool with its argument type inferred from the Zod schema. */
export function tool<S extends z.ZodType>(t: { name: string; description: string; schema: S; run(args: z.infer<S>): Promise<unknown> }): AgentTool {
  return t as AgentTool;
}

/** Thrown by a finish tool once code has accepted the agent's work. */
export class Finished<T = unknown> {
  constructor(readonly output: T) {}
}

/** A tool refusal the model should see and react to (guardrails, bad input). */
export class ToolRefusal extends Error {}

export function toolDef(t: AgentTool): ToolDef {
  const json = z.toJSONSchema(t.schema) as Record<string, unknown>;
  delete json.$schema;
  return { name: t.name, description: t.description, parameters: json };
}

export interface LoopHooks {
  /** Called before every model turn: throw to stop (budget, cancel). */
  beforeTurn(): void;
  /** Called after every model turn with its usage. */
  onTurn(turn: Turn | null, usage: Usage | null, model: string | null): void;
  /** Called after every tool call. */
  onTool(call: ToolCall, ok: boolean, result: unknown, ms: number): void;
  /** Called when the model replies with text. */
  onText(text: string): void;
  /** New messages for this agent, delivered at the start of its next turn. */
  takeInbox(): string | null;
}

export type LoopResult<T> =
  | { status: "finished"; output: T; steps: number }
  | { status: "step_limit"; steps: number }
  | { status: "no_finish"; steps: number; lastText: string };

const MAX_RESULT_CHARS = 16_000;

function clip(v: unknown): unknown {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (s.length <= MAX_RESULT_CHARS) return v;
  return `${s.slice(0, 4000)}\n...[${s.length - 12_000} chars cut]...\n${s.slice(-8000)}`;
}

/**
 * The plan/act/observe loop: the model sees the task, calls tools, reads the
 * results and keeps going until a finish tool accepts its work (code-verified)
 * or it runs out of steps. The model decides what to do and when it is done;
 * code decides whether "done" is true.
 */
export async function runLoop<T>(opts: {
  conversation: Conversation;
  kickoff: string;
  tools: AgentTool[];
  maxSteps: number;
  hooks: LoopHooks;
  signal?: AbortSignal;
}): Promise<LoopResult<T>> {
  const byName = new Map(opts.tools.map((t) => [t.name, t]));
  let input: { text?: string; toolResults?: ToolResult[] } = { text: opts.kickoff };
  let steps = 0;
  let nudges = 0;
  let lastText = "";

  while (true) {
    if (opts.signal?.aborted) throw new LlmError("Cancelled", false);
    opts.hooks.beforeTurn();
    const inbox = opts.hooks.takeInbox();
    if (inbox) input = { ...input, text: [input.text, inbox].filter(Boolean).join("\n\n") };

    let turn: Turn;
    try {
      turn = await opts.conversation.next(input, opts.signal);
    } catch (err) {
      if (err instanceof LlmError) opts.hooks.onTurn(null, err.usage, err.model);
      throw err;
    }
    opts.hooks.onTurn(turn, turn.usage, turn.model);
    if (turn.text.trim()) {
      lastText = turn.text;
      opts.hooks.onText(turn.text);
    }

    if (!turn.toolCalls.length) {
      if (turn.stop === "max_tokens") throw new LlmError("The agent ran out of output tokens in one turn. Ask it to write smaller files.", true);
      if (++nudges > 2) return { status: "no_finish", steps, lastText };
      input = { text: "You have not called a tool. Continue working with your tools, or call your finish tool if you are done." };
      continue;
    }

    const results: ToolResult[] = [];
    let finished: Finished<T> | null = null;
    for (const call of turn.toolCalls) {
      steps++;
      const t0 = Date.now();
      const tool = byName.get(call.name);
      if (!tool) {
        results.push({ id: call.id, name: call.name, result: `Unknown tool ${call.name}. Available: ${[...byName.keys()].join(", ")}`, isError: true });
        opts.hooks.onTool(call, false, "unknown tool", Date.now() - t0);
        continue;
      }
      const parsed = tool.schema.safeParse(call.args);
      if (!parsed.success) {
        const msg = `Invalid arguments for ${call.name}: ${parsed.error.message.slice(0, 600)}`;
        results.push({ id: call.id, name: call.name, result: msg, isError: true });
        opts.hooks.onTool(call, false, msg, Date.now() - t0);
        continue;
      }
      try {
        const out = await tool.run(parsed.data);
        if (out instanceof Finished) {
          finished = out as Finished<T>;
          results.push({ id: call.id, name: call.name, result: "Accepted." });
          opts.hooks.onTool(call, true, "accepted", Date.now() - t0);
          break;
        }
        results.push({ id: call.id, name: call.name, result: clip(out) });
        opts.hooks.onTool(call, true, out, Date.now() - t0);
      } catch (err) {
        if (!(err instanceof ToolRefusal)) throw err;
        results.push({ id: call.id, name: call.name, result: err.message, isError: true });
        opts.hooks.onTool(call, false, err.message, Date.now() - t0);
      }
    }
    if (finished) return { status: "finished", output: finished.output, steps };
    if (steps >= opts.maxSteps) return { status: "step_limit", steps };
    // Every tool call must be answered; results for calls skipped after a finish are not needed (loop ended).
    input = { toolResults: results, text: steps >= opts.maxSteps - 3 ? `You have ${opts.maxSteps - steps} tool calls left. Wrap up and call your finish tool.` : undefined };
  }
}
