import { Annotation, END, START, Send, StateGraph } from "@langchain/langgraph";
import type { Role } from "./types.js";
import type { ToolCall, ToolResult, Turn, TurnInput } from "./llm/types.js";

// The orchestration as a LangGraph graph:
//
//   START -> supervisor --(assign)----------> pm | engineer | qa | sre --> supervisor
//                       --(assign_parallel)-> engineer + qa (prep), concurrently --> supervisor
//                       --(refused / talk)--> supervisor
//                       --(complete/block)--> END
//
// The supervisor node makes one model call per visit and proposes a move with a
// tool call. The move is checked against the pipeline rules in code before the
// graph routes anywhere; a refused move goes back to the supervisor as a tool
// error. Agent nodes run a tool-using agent to completion and report back.

const CLEAR = "__clear__" as const;
type Item = { agent: Role; mode: Mode; instructions: string };

export type Mode = "main" | "prep";

export interface Job {
  callId: string;
  tool: string;
  agent: Role;
  mode: Mode;
  instructions: string;
}

export type Outcome = { kind: "complete" | "block"; summary: string } | { kind: "paused" } | { kind: "error"; errors: unknown[] };

export interface GraphDeps {
  /** One supervisor model call (budget check, tracing and cost accounting included). */
  supervisorTurn(input: TurnInput): Promise<Turn>;
  /** Initial message for the supervisor. */
  kickoff(): string;
  /** The current state and allowed moves, appended to every result the supervisor sees. */
  stateSummary(): string;
  /** The pipeline rules: why a move is not allowed, or null. */
  refuse(agent: Role, mode: Mode): string | null;
  releaseAccepted(): boolean;
  record(action: string, detail: string, refusedBecause: string | null): void;
  toolSpan(call: ToolCall, ok: boolean, result: string): void;
  message(to: Role | "all", text: string): void;
  runAgent(job: Job): Promise<{ summary: string; pause: boolean }>;
  maxTurns: number;
}

const State = Annotation.Root({
  // Tool results waiting for the supervisor. Agent nodes append; the supervisor clears.
  inbox: Annotation<ToolResult[], (ToolResult | typeof CLEAR)[]>({
    reducer: (a, b) => (b[0] === CLEAR ? (b.slice(1) as ToolResult[]) : a.concat(b as ToolResult[])),
    default: () => [],
  }),
  note: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  turns: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  nudges: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  jobs: Annotation<Job[]>({ reducer: (_a, b) => b, default: () => [] }),
  outcome: Annotation<Outcome | null>({ reducer: (a, b) => b ?? a, default: () => null }),
  // Set per agent invocation through Send.
  job: Annotation<Job | null>({ reducer: (_a, b) => b, default: () => null }),
  // Errors from agent nodes. Nodes record them instead of throwing, so a parallel
  // sibling always finishes before the graph stops (no orphaned agent keeps writing).
  errors: Annotation<unknown[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});

type S = typeof State.State;

const RoleSet = new Set(["pm", "engineer", "qa", "sre"]);

/** Groups results by tool call (a parallel assignment returns two) and adds the state summary. */
function supervisorInput(s: S, deps: GraphDeps, first: boolean): TurnInput {
  if (first) return { text: deps.kickoff() };
  const byId = new Map<string, ToolResult>();
  for (const r of s.inbox) {
    const prev = byId.get(r.id);
    byId.set(r.id, prev ? { ...prev, result: `${prev.result}\n${r.result}`, isError: prev.isError || r.isError } : { ...r });
  }
  const toolResults = [...byId.values()].map((r) => ({ ...r, result: `${r.result}\n\n${deps.stateSummary()}` }));
  return { toolResults, text: s.note ?? undefined };
}

export function buildGraph(deps: GraphDeps) {
  const supervisor = async (s: S): Promise<Partial<S> & { inbox?: (ToolResult | typeof CLEAR)[] }> => {
    if (s.turns >= deps.maxTurns) return { outcome: { kind: "block", summary: `The supervisor used its ${deps.maxTurns} turns without finishing.` } };
    const turn = await deps.supervisorTurn(supervisorInput(s, deps, s.turns === 0));
    const results: ToolResult[] = [];
    let jobs: Job[] = [];
    let outcome: Outcome | null = null;

    const refuse = (call: ToolCall, why: string) => {
      const msg = `Refused by the pipeline rules: ${why}`;
      results.push({ id: call.id, name: call.name, result: msg, isError: true });
      deps.toolSpan(call, false, msg);
    };

    for (const call of turn.toolCalls) {
      const a = call.args as Record<string, any>;
      if (jobs.length || outcome) {
        results.push({ id: call.id, name: call.name, result: "Not run: one move at a time. Wait for the result of your previous call.", isError: true });
        continue;
      }
      if (call.name === "send_message") {
        if (!["pm", "engineer", "qa", "sre", "all"].includes(a.to) || typeof a.text !== "string" || !a.text.trim()) {
          results.push({ id: call.id, name: call.name, result: "Invalid arguments: to must be pm, engineer, qa, sre or all, and text must not be empty.", isError: true });
          continue;
        }
        deps.message(a.to, a.text.slice(0, 4000));
        results.push({ id: call.id, name: call.name, result: "Sent." });
        deps.toolSpan(call, true, "sent");
      } else if (call.name === "assign") {
        const agent = a.agent as Role;
        const mode: Mode = a.mode === "prep" ? "prep" : "main";
        const instructions = typeof a.instructions === "string" ? a.instructions : "";
        if (!RoleSet.has(agent) || instructions.trim().length < 5) {
          results.push({ id: call.id, name: call.name, result: "Invalid arguments: agent must be pm, engineer, qa or sre, and instructions must be at least 5 characters.", isError: true });
          continue;
        }
        const why = deps.refuse(agent, mode);
        deps.record(`assign ${agent}${mode === "prep" ? " (prep)" : ""}`, instructions, why);
        if (why) refuse(call, why);
        else {
          jobs = [{ callId: call.id, tool: call.name, agent, mode, instructions }];
          deps.toolSpan(call, true, `routed to ${agent}`);
        }
      } else if (call.name === "assign_parallel") {
        const list = Array.isArray(a.assignments) ? a.assignments : [];
        const items: Item[] = list.map((x: any) => ({ agent: x?.agent as Role, mode: (x?.mode === "prep" ? "prep" : "main") as Mode, instructions: String(x?.instructions ?? "") }));
        const key = items.map((x: Item) => `${x.agent}:${x.mode}`).sort().join("+");
        let why: string | null = key === "engineer:main+qa:prep" ? null : "Only the Engineer (main) with QA (prep) can run in parallel.";
        why ??= items.map((x: Item) => deps.refuse(x.agent, x.mode)).find(Boolean) ?? null;
        deps.record("assign_parallel", items.map((x: Item) => `${x.agent}${x.mode === "prep" ? "(prep)" : ""}: ${x.instructions}`).join(" || "), why);
        if (why) refuse(call, why);
        else {
          jobs = items.map((x: Item) => ({ ...x, callId: call.id, tool: call.name }));
          deps.toolSpan(call, true, "routed to engineer + qa (prep)");
        }
      } else if (call.name === "complete_run") {
        const why = deps.releaseAccepted() ? null : "There is no accepted SRE release yet.";
        deps.record("complete_run", String(a.summary ?? ""), why);
        if (why) refuse(call, why);
        else {
          outcome = { kind: "complete", summary: String(a.summary ?? "") };
          deps.toolSpan(call, true, "complete");
        }
      } else if (call.name === "block_run") {
        deps.record("block_run", String(a.reason ?? ""), null);
        outcome = { kind: "block", summary: String(a.reason ?? "") };
        deps.toolSpan(call, true, "block");
      } else {
        results.push({ id: call.id, name: call.name, result: `Unknown tool ${call.name}.`, isError: true });
      }
    }

    let note: string | null = null;
    let nudges = s.nudges;
    if (!turn.toolCalls.length) {
      nudges++;
      if (nudges > 2) outcome = { kind: "block", summary: "The supervisor stopped calling tools." };
      note = "Call one of your tools: assign, assign_parallel, send_message, complete_run or block_run.";
    }
    return { inbox: [CLEAR, ...results] as (ToolResult | typeof CLEAR)[] as never, jobs, outcome, note, nudges, turns: s.turns + 1 };
  };

  const agentNode = () => async (s: S) => {
    const job = s.job!;
    try {
      const r = await deps.runAgent(job);
      return {
        inbox: [{ id: job.callId, name: job.tool, result: `${job.agent}${job.mode === "prep" ? " (prep)" : ""}: ${r.summary}` }],
        outcome: r.pause ? ({ kind: "paused" } as Outcome) : null,
      };
    } catch (err) {
      return { errors: [err] };
    }
  };

  const afterSupervisor = (s: S) => {
    if (s.outcome) return END;
    if (s.jobs.length) return s.jobs.map((j) => new Send(j.agent, { job: j }));
    return "supervisor";
  };
  const afterAgent = (s: S) => (s.errors.length || s.outcome?.kind === "paused" ? END : "supervisor");

  return new StateGraph(State)
    .addNode("supervisor", supervisor)
    .addNode("pm", agentNode())
    .addNode("engineer", agentNode())
    .addNode("qa", agentNode())
    .addNode("sre", agentNode())
    .addEdge(START, "supervisor")
    .addConditionalEdges("supervisor", afterSupervisor, ["supervisor", "pm", "engineer", "qa", "sre", END])
    .addConditionalEdges("pm", afterAgent, ["supervisor", END])
    .addConditionalEdges("engineer", afterAgent, ["supervisor", END])
    .addConditionalEdges("qa", afterAgent, ["supervisor", END])
    .addConditionalEdges("sre", afterAgent, ["supervisor", END])
    .compile();
}

export async function runGraph(deps: GraphDeps, signal?: AbortSignal): Promise<Outcome> {
  const graph = buildGraph(deps);
  const final = await graph.invoke({}, { recursionLimit: deps.maxTurns * 3 + 10, signal });
  if (final.errors.length) return { kind: "error", errors: final.errors };
  return (final.outcome as Outcome | null) ?? { kind: "block", summary: "The graph ended without an outcome." };
}
