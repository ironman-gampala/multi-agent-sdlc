import { randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { log } from "./logger.js";
import { redactDeep } from "./redact.js";

/** Anything that wants every finished span (for example the LangSmith exporter). */
export interface SpanSink {
  onSpan(s: SpanRecord): void;
  flush(): Promise<void>;
}

// Tracing for every run: one span for the run, one per agent assignment, one
// per model call, tool call and sandbox command. Spans are stored in SQLite
// (shown on the board) and, when configured, exported as OTLP/HTTP JSON to any
// OpenTelemetry backend: Langfuse, Jaeger, Honeycomb, Grafana Tempo, ...

export type SpanKind = "run" | "agent" | "llm" | "tool" | "exec";
type AttrValue = string | number | boolean | null;

export interface SpanRecord {
  spanId: string;
  runId: string;
  traceId: string;
  parentId: string | null;
  kind: SpanKind;
  name: string;
  startMs: number;
  endMs: number;
  status: "ok" | "error";
  attrs: Record<string, AttrValue>;
}

export interface SpanHandle {
  readonly id: string;
  readonly traceId: string;
  end(status?: "ok" | "error", attrs?: Record<string, AttrValue>): void;
}

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const clip = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}… [${s.length - n} more chars]` : s);

export interface ExportConfig {
  endpoint: string; // full URL of the OTLP/HTTP traces endpoint
  headers: Record<string, string>;
}

/** Reads OTLP export settings. Langfuse keys are a shortcut for its OTLP endpoint. */
export function exportConfigFromEnv(env: NodeJS.ProcessEnv): ExportConfig | null {
  if (env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY) {
    const host = (env.LANGFUSE_HOST || "https://cloud.langfuse.com").replace(/\/$/, "");
    const auth = Buffer.from(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`).toString("base64");
    return { endpoint: `${host}/api/public/otel/v1/traces`, headers: { Authorization: `Basic ${auth}` } };
  }
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    const base = env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, "");
    const headers: Record<string, string> = {};
    for (const pair of (env.OTEL_EXPORTER_OTLP_HEADERS ?? "").split(",")) {
      const i = pair.indexOf("=");
      if (i > 0) headers[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
    }
    return { endpoint: base.endsWith("/v1/traces") ? base : `${base}/v1/traces`, headers };
  }
  return null;
}

export class Tracer {
  private queue: SpanRecord[] = [];
  private timer: NodeJS.Timeout | null = null;
  private traceIds = new Map<string, string>();

  constructor(
    private db: DB | null,
    private exporter: ExportConfig | null = null,
    private serviceName = "multi-agent-sdlc",
    private sinks: SpanSink[] = [],
  ) {
    if (exporter) {
      this.timer = setInterval(() => void this.flush(), 5000);
      this.timer.unref();
    }
  }

  get exporting() {
    return Boolean(this.exporter) || this.sinks.length > 0;
  }

  /** One trace per run, stable across resumes (derived once and kept in memory; new process = new trace). */
  traceFor(runId: string) {
    let t = this.traceIds.get(runId);
    if (!t) {
      t = hex(16);
      this.traceIds.set(runId, t);
    }
    return t;
  }

  start(runId: string, kind: SpanKind, name: string, parent: SpanHandle | null, attrs: Record<string, AttrValue> = {}, startMs = Date.now()): SpanHandle {
    const traceId = parent?.traceId ?? this.traceFor(runId);
    const spanId = hex(8);
    let done = false;
    return {
      id: spanId,
      traceId,
      end: (status = "ok", more = {}) => {
        if (done) return;
        done = true;
        this.record({ spanId, runId, traceId, parentId: parent?.id ?? null, kind, name, startMs, endMs: Date.now(), status, attrs: { ...attrs, ...more } });
      },
    };
  }

  /** Records a span that already happened (for example a tool call timed by the agent loop). */
  span(runId: string, kind: SpanKind, name: string, parent: SpanHandle | null, startMs: number, endMs: number, status: "ok" | "error", attrs: Record<string, AttrValue>) {
    const traceId = parent?.traceId ?? this.traceFor(runId);
    this.record({ spanId: hex(8), runId, traceId, parentId: parent?.id ?? null, kind, name, startMs, endMs, status, attrs });
  }

  private record(s: SpanRecord) {
    // Previews of prompts, outputs and tool I/O are clipped and redacted before they are stored or exported.
    const attrs = redactDeep(Object.fromEntries(Object.entries(s.attrs).map(([k, v]) => [k, typeof v === "string" ? clip(v) : v])));
    const rec = { ...s, attrs };
    try {
      this.db
        ?.prepare("INSERT INTO spans (span_id, run_id, trace_id, parent_id, kind, name, start_ms, end_ms, status, attrs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(rec.spanId, rec.runId, rec.traceId, rec.parentId, rec.kind, rec.name, rec.startMs, rec.endMs, rec.status, JSON.stringify(rec.attrs));
    } catch (err) {
      log.warn("trace.store_failed", { err: String(err) });
    }
    if (this.exporter) {
      this.queue.push(rec);
      if (this.queue.length >= 200) void this.flush();
    }
    for (const sink of this.sinks) {
      try {
        sink.onSpan(rec);
      } catch (err) {
        log.warn("trace.sink_failed", { err: String(err) });
      }
    }
  }

  list(runId: string): SpanRecord[] {
    if (!this.db) return [];
    return (this.db.prepare("SELECT * FROM spans WHERE run_id = ? ORDER BY start_ms, rowid").all(runId) as any[]).map((r) => ({
      spanId: r.span_id,
      runId: r.run_id,
      traceId: r.trace_id,
      parentId: r.parent_id,
      kind: r.kind,
      name: r.name,
      startMs: r.start_ms,
      endMs: r.end_ms,
      status: r.status,
      attrs: JSON.parse(r.attrs),
    }));
  }

  /** OTLP/HTTP JSON body for a batch of spans. */
  static otlp(spans: SpanRecord[], serviceName: string) {
    const value = (v: AttrValue) =>
      typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { boolValue: v } : { stringValue: v === null ? "" : String(v) };
    return {
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: serviceName } }] },
          scopeSpans: [
            {
              scope: { name: "multi-agent-sdlc" },
              spans: spans.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentId ? { parentSpanId: s.parentId } : {}),
                name: s.name,
                kind: s.kind === "llm" || s.kind === "exec" ? 3 : 1, // CLIENT for outbound calls, INTERNAL otherwise
                startTimeUnixNano: `${s.startMs}000000`,
                endTimeUnixNano: `${s.endMs}000000`,
                attributes: [
                  { key: "run.id", value: { stringValue: s.runId } },
                  { key: "span.category", value: { stringValue: s.kind } },
                  ...Object.entries(s.attrs).map(([key, v]) => ({ key, value: value(v) })),
                ],
                status: { code: s.status === "ok" ? 1 : 2 },
              })),
            },
          ],
        },
      ],
    };
  }

  async flush(): Promise<void> {
    if (!this.exporter || !this.queue.length) return;
    const batch = this.queue.splice(0, this.queue.length);
    try {
      const res = await fetch(this.exporter.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.exporter.headers },
        body: JSON.stringify(Tracer.otlp(batch, this.serviceName)),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) log.warn("trace.export_failed", { status: res.status, body: (await res.text()).slice(0, 300), spans: batch.length });
    } catch (err) {
      log.warn("trace.export_failed", { err: String(err), spans: batch.length });
    }
  }

  async shutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
    await Promise.allSettled(this.sinks.map((k) => k.flush()));
  }
}
