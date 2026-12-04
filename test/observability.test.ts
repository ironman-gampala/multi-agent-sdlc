import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Tracer, exportConfigFromEnv } from "../src/tracing.js";
import { compareToBaseline, metricsFor, stat, summarizeCase } from "../src/evals.js";
import { judgeRun } from "../src/judge.js";
import { MockProvider, call, type Script } from "../src/llm/mock.js";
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

test("eval metrics come from the run record; repeats give mean and spread; baselines catch regressions", async () => {
  const { store, pipeline, userId } = await setup();
  const run = await waitDone(store, pipeline.createRun(userId, "idea").id);
  const judge = {
    criteria: [
      { id: "C1", verdict: "pass" as const, note: "", evidence: ["1"] },
      { id: "C2", verdict: "fail" as const, note: "", evidence: ["2"] },
      { id: "C3", verdict: "unclear" as const, note: "", evidence: [] },
      { id: "C4", verdict: "pass" as const, note: "", evidence: ["spec"] },
    ],
    rubric: { spec: 4, tests: 3, code: 4, security: 2, notes: "" },
    requests: [],
    costUsd: 0.05,
    model: "judge-model",
    error: null,
  };
  const m = metricsFor(run, [{ name: "health", passed: true, detail: "200" }], 1, judge);
  assert.equal(m.reallyDeployed, true);
  assert.equal(m.criteriaPassRate, 0.5);
  assert.equal(m.criteriaUnclear, 1);
  assert.equal(m.finalTestsGreen, true);
  assert.deepEqual(m.reworkCycles, { qa: 1, sre: 0, pm: 0 });
  assert.equal(m.stages.pm.firstTryPass, true);
  assert.equal(m.stages.qa.firstTryPass, false, "QA rejected on its first validation");
  assert.equal(m.stages.engineer.attempts, 2);
  assert.equal(m.judgeCostUsd, 0.05);

  const c = { id: "x", split: "dev" as const, expect: "release" as const, idea: "x", criteria: [], probes: [] };
  const s = summarizeCase(c, [m, { ...m, criteriaPassRate: 1, released: false }]);
  assert.equal(s.releaseRate, 0.5);
  assert.equal(s.passAtK, true);
  assert.equal(s.criteriaPassRate.mean, 0.75);
  assert.equal(s.criteriaPassRate.sd, 0.354);
  assert.equal(s.firstTryPass.qa, 0);
  assert.deepEqual(stat([1, 2, 3]), { n: 3, mean: 2, sd: 1, min: 1, max: 3 });

  const worse = { ...s, releaseRate: 0.2, criteriaPassRate: { ...s.criteriaPassRate, mean: 0.5 }, costUsd: { ...s.costUsd, mean: 1 } };
  const base = { ...s, costUsd: { ...s.costUsd, mean: 0.5 } };
  const regs = compareToBaseline([worse], [base]).map((r) => r.metric);
  assert.deepEqual(regs.sort(), ["costUsd", "criteriaPassRate", "releaseRate"]);
  assert.deepEqual(compareToBaseline([base], [base]), []);
});

test("the judge must back every PASS with evidence it actually gathered", async () => {
  const { store, pipeline, userId, dir } = await setup();
  const run = await waitDone(store, pipeline.createRun(userId, "idea").id);
  // A judge that first claims passes with made-up evidence, then gathers real evidence.
  const judge: Script = function* () {
    yield call("finish", { criteria: [{ id: "C1", verdict: "pass", evidence: ["7"], note: "trust me" }], rubric: { spec: 5, tests: 5, code: 5, security: 5, notes: "" } });
    const r = (yield call("http_request", { method: "GET", path: "/api/products", jsonBody: null, asAdmin: false })) as any;
    yield call("finish", { criteria: [{ id: "C1", verdict: "pass", evidence: [String(r[0].result.requestId)], note: "200 with products" }], rubric: { spec: 4, tests: 3, code: 4, security: 3, notes: "" } });
  };
  // The fake sandbox's URL has no server behind it, so stand one up for the judge to call.
  const app = createServer((_q, res) => res.end('{"products":[{"id":"p1"}]}')).listen(0);
  run.deployment = { ...run.deployment!, url: `http://127.0.0.1:${(app.address() as AddressInfo).port}` };
  const result = await judgeRun({ run, criteria: [{ id: "C1", text: "products are listed" }], dataDir: dir, provider: new MockProvider(0, { judge }), model: "mock" });
  app.close();
  assert.equal(result.error, null);
  assert.equal(result.criteria[0].verdict, "pass");
  assert.equal(result.requests.length, 1);
  assert.equal(result.requests[0].status, 200);
  // With no deployment, http_request is refused and the mock judge leaves everything unclear.
  const noDeploy = { ...run, deployment: null };
  const r2 = await judgeRun({ run: noDeploy, criteria: [{ id: "C1", text: "x" }, { id: "C2", text: "y" }], dataDir: dir, provider: new MockProvider(0), model: "mock" });
  assert.deepEqual(r2.criteria.map((c) => c.verdict), ["unclear", "unclear"]);
});
