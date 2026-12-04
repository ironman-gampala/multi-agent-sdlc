import { randomUUID } from "node:crypto";
import { Client } from "langsmith";
import { RunTree } from "langsmith/run_trees";
import { log } from "./logger.js";
import type { SpanRecord } from "./tracing.js";

// Sends each run's trace to LangSmith through its SDK. Spans are buffered per
// trace and posted when the run span closes (end of a run, a pause for approval,
// or a failure), parents before children, so LangSmith gets a complete tree:
// run -> supervisor -> agents -> model calls (as "llm" runs with token usage),
// tool calls and sandbox commands (as "tool" runs).

export interface LangSmithConfig {
  apiKey: string;
  apiUrl?: string;
  project: string;
}

export function langSmithConfigFromEnv(env: NodeJS.ProcessEnv): LangSmithConfig | null {
  const apiKey = env.LANGSMITH_API_KEY || env.LANGCHAIN_API_KEY;
  if (!apiKey) return null;
  return { apiKey, apiUrl: env.LANGSMITH_ENDPOINT || undefined, project: env.LANGSMITH_PROJECT || "multi-agent-sdlc" };
}

const RUN_TYPE: Record<SpanRecord["kind"], string> = { run: "chain", agent: "chain", llm: "llm", tool: "tool", exec: "tool" };

function io(s: SpanRecord) {
  const a = s.attrs;
  switch (s.kind) {
    case "llm":
      return {
        inputs: { input: a["input.value"] ?? "" },
        outputs: {
          output: a["output.value"] ?? "",
          usage_metadata: {
            input_tokens: Number(a["gen_ai.usage.input_tokens"] ?? 0),
            output_tokens: Number(a["gen_ai.usage.output_tokens"] ?? 0),
            total_tokens: Number(a["gen_ai.usage.input_tokens"] ?? 0) + Number(a["gen_ai.usage.output_tokens"] ?? 0),
          },
        },
        metadata: { ls_provider: a["gen_ai.system"], ls_model_name: a["gen_ai.response.model"] ?? a["gen_ai.request.model"], cost_usd: a["llm.cost_usd"], stop: a["llm.stop"] },
      };
    case "tool":
      return { inputs: { args: a["tool.args"] ?? "" }, outputs: { result: a["tool.result"] ?? "" }, metadata: { refused: a["tool.refused"] } };
    case "exec":
      return { inputs: { command: a["exec.command"] ?? "" }, outputs: { exit_code: a["exec.exit_code"], output: a["exec.output"] ?? "" }, metadata: {} };
    default:
      return { inputs: Object.fromEntries(Object.entries(a).filter(([k]) => /idea|instructions|role|mode|model|budget/.test(k))), outputs: Object.fromEntries(Object.entries(a).filter(([k]) => /status|summary|cost|rework/.test(k))), metadata: {} };
  }
}

export class LangSmithExporter {
  private client: Client;
  private buffers = new Map<string, SpanRecord[]>();
  private pending: Promise<void>[] = [];

  constructor(private cfg: LangSmithConfig, client?: Client) {
    this.client = client ?? new Client({ apiKey: cfg.apiKey, apiUrl: cfg.apiUrl });
  }

  onSpan(s: SpanRecord) {
    const buf = this.buffers.get(s.traceId) ?? [];
    buf.push(s);
    this.buffers.set(s.traceId, buf);
    if (s.kind === "run") {
      this.buffers.delete(s.traceId);
      const p = this.post(buf).catch((err) => log.warn("langsmith.export_failed", { err: String(err) }));
      this.pending.push(p);
    }
  }

  /** Posts one closed run span and everything under it. */
  private async post(spans: SpanRecord[]) {
    const children = new Map<string | null, SpanRecord[]>();
    for (const s of spans) {
      const list = children.get(s.parentId) ?? [];
      list.push(s);
      children.set(s.parentId, list);
    }
    const ids = new Set(spans.map((s) => s.spanId));
    const roots = spans.filter((s) => !s.parentId || !ids.has(s.parentId));
    const walk = async (s: SpanRecord, parent: RunTree | null) => {
      const { inputs, outputs, metadata } = io(s);
      const config = {
        id: randomUUID(),
        name: s.name,
        run_type: RUN_TYPE[s.kind],
        start_time: s.startMs,
        inputs,
        project_name: this.cfg.project,
        metadata: { ...metadata, run_id: s.runId, span_kind: s.kind },
        tags: [s.kind],
      };
      const rt = parent ? parent.createChild(config) : new RunTree({ ...config, client: this.client });
      await rt.end(outputs, s.status === "error" ? String(s.attrs["error.message"] ?? "error") : undefined, s.endMs);
      await rt.postRun(true);
      for (const c of (children.get(s.spanId) ?? []).sort((a, b) => a.startMs - b.startMs)) await walk(c, rt);
    };
    for (const r of roots) await walk(r, null);
  }

  async flush() {
    await Promise.allSettled(this.pending.splice(0));
    await this.client.awaitPendingTraceBatches();
  }
}
