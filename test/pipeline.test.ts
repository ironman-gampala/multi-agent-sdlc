import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { RunStore } from "../src/store.js";
import { MockRunner, AgentError, type AgentRunner, type AgentResult } from "../src/agents/runner.js";
import { mockOutput } from "../src/agents/mock.js";
import type { StageContext } from "../src/agents/prompts.js";
import type { CallId, StageOutputMap } from "../src/agents/schemas.js";
import type { Run } from "../src/types.js";
import { runToMarkdown } from "../src/report.js";
import { costUsd } from "../src/cost.js";
import { safeRelPath } from "../src/workspace.js";
import { FakeSandbox, setup, waitDone, waitFor } from "./helpers.js";

/** Mock runner whose output for a call can be patched, and which can report token usage. */
class ScriptedRunner implements AgentRunner {
  calls: CallId[] = [];
  constructor(
    private patch: (call: CallId, out: any, ctx: StageContext, n: number) => any = (_c, o) => o,
    private usage: AgentResult<CallId>["usage"] = null,
  ) {}
  async run<C extends CallId>(call: C, ctx: StageContext): Promise<AgentResult<C>> {
    this.calls.push(call);
    const n = this.calls.filter((c) => c === call).length;
    const out = this.patch(call, structuredClone(mockOutput(call, ctx)), ctx, n);
    if (out instanceof Error) throw out;
    return { output: out as StageOutputMap[C], simulated: !this.usage, usage: this.usage, model: this.usage ? "claude-opus-5-5" : null };
  }
}

const order = (r: Run) => r.tasks.map((t) => `${t.stage}:${t.status}`);

test("happy path: a real failing QA test sends work back, the fix passes, and the app deploys", async () => {
  const { store, pipeline, userId, sandbox, dir } = await setup(new MockRunner(0));
  const run = pipeline.createRun(userId, "create an ecommerce site");
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "deployed", done.events.map((e) => e.message).join("\n"));
  assert.deepEqual(order(done), ["pm:passed", "engineer:passed", "qa:rejected", "engineer:passed", "qa:passed", "sre:passed"]);
  assert.equal(done.reworkCycles.qa, 1);
  // The rework was driven by the real (fake-executed) test output, which reached the Engineer.
  const qa1 = done.tasks[2];
  assert.ok(qa1.exec.some((e) => e.label.startsWith("QA") && !e.passed));
  assert.match(done.tasks[3].reason, /Rework/);
  // The files really exist on disk, with the fix applied.
  const app = await readFile(path.join(dir, "workspaces", run.id, "src/app.js"), "utf8");
  assert.match(app, /q < 1/);
  assert.equal(sandbox.deployed.length, 1);
  assert.equal(done.deployment?.url, sandbox.deployed[0].url);
  assert.ok(done.tasks.every((t) => t.output?.handoff.nextOwnerRequiredAction), "every stage has a handoff packet");
});

test("with execution off the run ends DEPLOYED (Simulated) and says so", async () => {
  const runner = new ScriptedRunner((call, out) => {
    if (call === "qa") out.verdict = "PASS";
    return out;
  });
  const { store, pipeline, userId } = await setup(runner, {}, { executionOn: false });
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.status, "deployed_simulated");
  assert.equal(done.execution, "off");
  assert.match(done.finalSummary ?? "", /not executed/);
});

test("QA that keeps failing blocks the run after the rework limit, and SRE never runs", async () => {
  const sandbox = new FakeSandbox();
  sandbox.qaAlwaysFails = true;
  const { store, pipeline, userId } = await setup(new MockRunner(0), { maxReworkCycles: 2 }, { sandbox });
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.status, "blocked");
  assert.equal(done.tasks.filter((t) => t.stage === "engineer").length, 3);
  assert.equal(done.tasks.filter((t) => t.stage === "sre").length, 0);
});

test("a QA PASS that lists a Major code-review finding is still a REJECT", async () => {
  const runner = new ScriptedRunner((call, out, _ctx, n) => {
    if (call === "qa" && n === 1) out.findings = [{ severity: "Major", title: "Data loss", reproductionSteps: "x", requiredFix: "y" }];
    return out;
  });
  const sandbox = new FakeSandbox();
  const { store, pipeline, userId } = await setup(runner, {}, { sandbox, executionOn: false });
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.tasks.find((t) => t.stage === "qa")?.status, "rejected");
});

test("failed smoke checks roll back the new container and return to the Engineer", async () => {
  const sandbox = new FakeSandbox();
  sandbox.smokeFailsOnce = true;
  const { store, pipeline, userId } = await setup(new MockRunner(0), {}, { sandbox });
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.status, "deployed");
  const sre1 = done.tasks.find((t) => t.stage === "sre")!;
  assert.equal(sre1.status, "rejected");
  assert.ok(sre1.exec.some((e) => e.label === "Rollback"));
  assert.equal(sandbox.stopped[0], sandbox.deployed[0].containerName, "the failed container was removed");
  assert.equal(done.deployment?.containerName, sandbox.deployed[1].containerName);
});

test("a failed health check never replaces the running deployment", async () => {
  const sandbox = new FakeSandbox();
  const { store, pipeline, userId } = await setup(new MockRunner(0), { maxReworkCycles: 1 }, { sandbox });
  const first = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(first.status, "deployed");
  // A second run with a broken build must not touch the first run's container.
  sandbox.healthFails = true;
  const second = await waitDone(store, pipeline.createRun(userId, "idea 2").id);
  assert.equal(second.status, "blocked");
  assert.equal(second.deployment, null);
  assert.ok(!sandbox.stopped.includes(first.deployment!.containerName));
});

test("SRE scope/SLA block returns to PM", async () => {
  const runner = new ScriptedRunner((call, out, _ctx, n) => {
    if (call === "sre" && n === 1) {
      out.releaseStatus = "BLOCKED_RETURN_TO_PM";
      out.findings = [{ category: "scope_sla", title: "99.99% SLA not operable", requiredFix: "Lower to 99.9%" }];
    }
    return out;
  });
  const { store, pipeline, userId } = await setup(runner);
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  const stages = done.tasks.map((t) => t.stage);
  assert.equal(stages[stages.indexOf("sre") + 1], "pm");
  assert.equal(done.status, "deployed");
});

test("an Engineer that breaks the app contract is sent back before QA", async () => {
  const runner = new ScriptedRunner((call, out, _ctx, n) => {
    if (call === "engineer" && n === 1) {
      const pkg = out.files.find((f: any) => f.path === "package.json");
      pkg.content = JSON.stringify({ name: "x", scripts: { start: "node server.js", test: "node --test test/" }, dependencies: { "left-pad": "1.0.0" } });
    }
    if (call === "engineer" && n === 2) {
      out.files.push({ path: "package.json", content: JSON.stringify({ name: "x", scripts: { start: "node server.js", test: "node --test test/" } }) });
    }
    return out;
  });
  const { store, pipeline, userId } = await setup(runner);
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.deepEqual(order(done).slice(0, 2), ["pm:passed", "engineer:rejected"]);
  assert.match(done.events.find((e) => e.kind === "rework")!.message, /left-pad/);
});

test("file paths that escape the workspace are rejected", async () => {
  for (const p of ["../x", "/etc/passwd", "a/../../b", "node_modules/x.js", ".env", "Dockerfile", "a/.git/config"]) {
    assert.throws(() => safeRelPath(p), undefined, p);
  }
  assert.equal(safeRelPath("src/./app.js"), "src/app.js");
  assert.throws(() => safeRelPath("test/x.js", { prefix: "qa_tests/" }));
  const runner = new ScriptedRunner((call, out, _ctx, n) => {
    if (call === "engineer" && n === 1) out.files.push({ path: "../../escape.js", content: "x" });
    return out;
  });
  const { store, pipeline, userId } = await setup(runner);
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.tasks[1].status, "rejected");
});

test("manual approval: pause, send back with a note, edit, then approve through to deploy", async () => {
  const runner = new ScriptedRunner();
  const { store, pipeline, userId } = await setup(runner, {}, { executionOn: false });
  // execution off: make QA pass on code review
  const run = pipeline.createRun(userId, "idea", { approvalMode: "manual" });
  let r = await waitFor(store, run.id, ["awaiting_approval"]);
  assert.equal(r.tasks[0].status, "awaiting_approval");

  pipeline.decide(run.id, { action: "send_back", note: "Add a wishlist requirement" });
  r = await waitFor(store, run.id, ["awaiting_approval"]);
  assert.deepEqual(order(r), ["pm:rejected", "pm:awaiting_approval"]);

  pipeline.decide(run.id, { action: "edit", artifactMarkdown: "# Edited spec\nAC1 ..." });
  r = await waitFor(store, run.id, ["awaiting_approval"]);
  assert.equal(r.state.pmSpec, "# Edited spec\nAC1 ...");
  assert.equal(r.tasks[1].userNote, "Edited by you");

  for (let i = 0; i < 10 && r.status === "awaiting_approval"; i++) {
    pipeline.decide(run.id, { action: "approve" });
    r = await waitFor(store, run.id, ["awaiting_approval", "deployed_simulated", "blocked", "failed"]);
  }
  assert.equal(r.status, "deployed_simulated");
  assert.ok(runner.calls.filter((c) => c === "pm").length === 2);
});

test("the budget cap blocks the run, and resuming with more budget continues it", async () => {
  // Each call reports 100k input + 20k output tokens on Opus 5.5 = $0.80.
  const usage = { inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  assert.equal(costUsd("claude-opus-5-5", usage), 0.8);
  const runner = new ScriptedRunner(undefined, usage);
  const { store, pipeline, userId } = await setup(runner, {}, { executionOn: false });
  const run = pipeline.createRun(userId, "idea", { budgetUsd: 1 });
  const blocked = await waitDone(store, run.id);
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.events.at(-1)!.message, /Budget of \$1\.00 reached/);
  assert.equal(blocked.costUsd, 1.6);
  assert.equal(blocked.tasks.filter((t) => t.stage === "engineer").length, 1);

  pipeline.resume(run.id, 5);
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "deployed_simulated");
  assert.equal(done.budgetUsd, 6);
});

test("an agent error fails the run; resume continues from the same stage", async () => {
  let fail = true;
  const runner = new ScriptedRunner((call, out) => (call === "engineer" && fail ? new AgentError("Claude API rate limit hit after retries.", true) : out));
  const { store, pipeline, userId } = await setup(runner, {}, { executionOn: false });
  const run = pipeline.createRun(userId, "idea");
  const failed = await waitDone(store, run.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.tasks[1].error, "Claude API rate limit hit after retries.");
  fail = false;
  pipeline.resume(run.id);
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "deployed_simulated");
  assert.deepEqual(order(done).slice(0, 3), ["pm:passed", "engineer:error", "engineer:passed"]);
});

test("runs in flight during a restart are marked interrupted and can be resumed", async () => {
  const db = openDb(":memory:");
  const { store, pipeline, userId, dir } = await setup(new MockRunner(10_000), {}, { db, executionOn: false });
  const run = pipeline.createRun(userId, "idea");
  await new Promise((r) => setTimeout(r, 50));
  // Simulate a new process on the same database.
  const store2 = new RunStore(db);
  assert.equal(store2.recoverInterrupted(), 1);
  assert.equal(store2.get(run.id)!.status, "interrupted");
  await pipeline.shutdown();
  const { pipeline: p2 } = await setup(new MockRunner(0), {}, { db, dir, executionOn: false });
  const r = p2.resume(run.id);
  assert.equal(r.state.next, "pm");
  void store;
});

test("cancel stops a running run", async () => {
  const { store, pipeline, userId } = await setup(new MockRunner(300));
  const run = pipeline.createRun(userId, "idea");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(pipeline.cancel(run.id), true);
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "failed");
  assert.match(done.events.at(-1)!.message, /cancelled/i);
});

test("concurrency limit queues extra runs", async () => {
  const { store, pipeline, userId } = await setup(new MockRunner(5), { maxConcurrentRuns: 1 });
  const a = pipeline.createRun(userId, "a");
  const b = pipeline.createRun(userId, "b");
  assert.equal(store.get(b.id)!.status, "queued");
  await waitDone(store, a.id);
  assert.equal((await waitDone(store, b.id)).status, "deployed");
});

test("report has the four headings, rework inline, real execution and handoff packets", async () => {
  const { store, pipeline, userId } = await setup(new MockRunner(0));
  const done = await waitDone(store, pipeline.createRun(userId, "create an ecommerce site").id);
  const md = runToMarkdown(done);
  for (const h of ["## 1. Product Manager", "## 2. Engineer", "## 3. QA", "## 4. SRE", "## Final Summary"]) assert.ok(md.includes(h), h);
  assert.ok(md.includes("## 2. Engineer (rework loop)"));
  assert.ok(md.includes("REJECT (Return to Engineer)"));
  assert.ok(md.includes("**Real execution**"));
  assert.ok(md.includes("**Handoff Packet**"));
});

test("config validation", () => {
  assert.throws(() => loadConfig({ LLM_MODE: "live" }), /GEMINI_API_KEY/);
  assert.throws(() => loadConfig({ LLM_MODE: "live", AGENT_PROVIDER: "claude" }), /ANTHROPIC_API_KEY/);
  assert.throws(() => loadConfig({ MAX_CONCURRENT_RUNS: "0" }), /MAX_CONCURRENT_RUNS/);
  assert.throws(() => loadConfig({ DEFAULT_RUN_BUDGET_USD: "50", MAX_RUN_BUDGET_USD: "10" }), /DEFAULT_RUN_BUDGET_USD/);
  assert.throws(() => loadConfig({ EXECUTION: "maybe" }), /EXECUTION/);
  assert.equal(loadConfig({}).llmMode, "mock");
  assert.equal(loadConfig({ ANTHROPIC_API_KEY: "x" }).model, "claude-opus-5-5");
  assert.deepEqual(loadConfig({ ALLOWED_DEPENDENCIES: "express, zod" }).allowedDeps, ["express", "zod"]);
  assert.equal(loadConfig({}).allowSignup, false);
});
