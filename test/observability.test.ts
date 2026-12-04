import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Tracer, exportConfigFromEnv } from "../src/tracing.js";
import { metricsFor, score } from "../src/evals.js";
import { setup, waitDone } from "./helpers.js";

test("a run produces a trace: run → supervisor → agents → model calls, tool calls and sandbox commands", async () => {
  const { store, pipeline, userId } = await setup();
  const run = await waitDone(store, pipeline.createRun(userId, "create an ecommerce site").id);
  // The run span closes just after the final status is saved.
  for (let i = 0; i < 50 && !pipeline.tracer.list(run.id).some((s) => s.kind === "run"); i++) await new Promise((r) => setTimeout(r, 20));
  const spans = pipeline.tracer.list(run.id);
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const root = spans.filter((s) => s.kind === "run");
  assert.equal(root.length, 1);
  assert.equal(new Set(spans.map((s) => s.traceId)).size, 1, "one trace per run");
  const sup = spans.find((s) => s.name === "supervisor")!;
  assert.equal(sup.parentId, root[0].spanId);
  for (const role of ["pm", "engineer", "qa", "sre"]) {
    const agent = spans.find((s) => s.kind === "agent" && s.name === role)!;
    assert.ok(agent, role);
    assert.equal(agent.parentId, sup.spanId, `${role} runs under the supervisor`);
    assert.ok(spans.some((s) => s.kind === "llm" && s.parentId === agent.spanId), `${role} has model calls`);
    assert.ok(spans.some((s) => s.kind === "tool" && s.parentId === agent.spanId), `${role} has tool calls`);
  }
  assert.ok(spans.some((s) => s.kind === "exec" && /QA tests/.test(s.name) && s.status === "error"), "the failing QA test run is a span");
  assert.ok(spans.some((s) => s.kind === "tool" && s.attrs["tool.refused"] === true && s.parentId === sup.spanId), "the refused supervisor move is a span");
  for (const s of spans) if (s.parentId) assert.ok(byId.has(s.parentId), `parent of ${s.name} exists`);
  const llm = spans.find((s) => s.kind === "llm")!;
  assert.equal(llm.attrs["langfuse.observation.type"], "generation");
  assert.ok("gen_ai.usage.input_tokens" in llm.attrs && "input.value" in llm.attrs && "output.value" in llm.attrs);
});

test("traces export as OTLP/HTTP JSON, with Langfuse auth when its keys are set", async () => {
  const bodies: any[] = [];
  const headers: any[] = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      headers.push(req.headers);
      res.end("{}");
    });
  }).listen(0);
  const port = (srv.address() as AddressInfo).port;
  try {
    const cfg = exportConfigFromEnv({ LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk-lf-2", LANGFUSE_HOST: `http://127.0.0.1:${port}` })!;
    assert.equal(cfg.endpoint, `http://127.0.0.1:${port}/api/public/otel/v1/traces`);
    const t = new Tracer(null, cfg);
    const root = t.start("run-1", "run", "run", null);
    t.span("run-1", "llm", "llm gemini-4-hydrogen", root, Date.now() - 50, Date.now(), "ok", { "gen_ai.usage.input_tokens": 10, "input.value": `key is ${"sk-ant-" + "k".repeat(24)}` });
    root.end();
    await t.shutdown();
    assert.equal(headers[0].authorization, `Basic ${Buffer.from("pk-lf-1:sk-lf-2").toString("base64")}`);
    const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.length, 2);
    assert.match(spans[0].traceId, /^[0-9a-f]{32}$/);
    assert.match(spans[0].spanId, /^[0-9a-f]{16}$/);
    const child = spans.find((s: any) => s.parentSpanId);
    assert.ok(child.attributes.some((a: any) => a.key === "gen_ai.usage.input_tokens" && a.value.intValue === "10"));
    assert.ok(!JSON.stringify(bodies).includes("sk-ant-" + "k".repeat(24)), "secrets are redacted before export");
    assert.equal(exportConfigFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318", OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc" })!.endpoint, "http://otel:4318/v1/traces");
    assert.equal(exportConfigFromEnv({}), null);
  } finally {
    srv.close();
  }
});

test("eval scoring comes from what happened in the run", async () => {
  const { store, pipeline, userId } = await setup();
  const run = await waitDone(store, pipeline.createRun(userId, "idea").id);
  const m = metricsFor(run, [{ name: "health", passed: true, detail: "200" }, { name: "home", passed: false, detail: "404" }], 1);
  assert.equal(m.reallyDeployed, true);
  assert.equal(m.finalTestsGreen, true);
  assert.equal(m.reworkCycles, 1);
  assert.equal(m.supervisorRefusals, 1);
  const s = score(m);
  assert.deepEqual(s.parts, { release: 35, probes: 10, tests: 15, rework: 8, reliability: 10, handoffs: 5, cost: 5 });
  assert.equal(s.total, 88);
  assert.equal(score({ ...m, released: false, reallyDeployed: false, finalTestsGreen: false }).parts.release, 0);
});
