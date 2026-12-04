import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { RunStore } from "../src/store.js";
import { MockProvider, SCRIPTS, call, gate, handoff, type Script } from "../src/llm/mock.js";
import { LlmError, type Conversation, type ConversationOptions, type LlmProvider } from "../src/llm/types.js";
import type { Run } from "../src/types.js";
import { runToMarkdown } from "../src/report.js";
import { costUsd } from "../src/cost.js";
import { safeRelPath } from "../src/workspace.js";
import { FakeSandbox, setup, waitDone, waitFor } from "./helpers.js";

const order = (r: Run) => r.tasks.map((t) => `${t.stage}${t.mode === "prep" ? "(prep)" : ""}:${t.status}`);
const refusals = (r: Run) => r.tasks.flatMap((t) => t.steps.filter((s) => !s.ok).map((s) => `${t.stage}:${s.detail}`));

test("multi-agent run: guardrail refusal, parallel build + QA prep, real QA reject, fix, deploy", async () => {
  const { store, pipeline, userId, sandbox, dir } = await setup();
  const run = pipeline.createRun(userId, "create an ecommerce site");
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "deployed", done.events.map((e) => e.message).join("\n"));
  assert.deepEqual(order(done), ["pm:passed", "engineer:passed", "qa(prep):passed", "qa:rejected", "engineer:passed", "qa:passed", "sre:passed"]);
  // The supervisor's illegal first move was refused by code.
  assert.equal(done.decisions[0].allowed, false);
  assert.match(done.decisions[0].reason ?? "", /SRE needs a QA PASS/);
  // Engineer and QA prep both ran; the rework came from a real failing test.
  assert.equal(done.tasks.filter((t) => t.mode === "prep").length, 1);
  const qaReject = done.tasks.find((t) => t.stage === "qa" && t.status === "rejected")!;
  assert.ok(qaReject.exec.some((e) => e.label.startsWith("QA") && !e.passed));
  assert.equal(done.reworkCycles.qa, 1);
  // Agents talked to each other.
  assert.ok(done.messages.some((m) => m.from === "engineer" && m.to === "qa"));
  assert.ok(done.messages.some((m) => m.from === "qa" && m.to === "engineer"));
  // Agents worked through tools and the files are on disk with the fix.
  assert.ok(done.tasks.every((t) => t.steps.some((s) => s.kind === "tool")));
  assert.match(await readFile(path.join(dir, "workspaces", run.id, "src/app.js"), "utf8"), /q < 1/);
  assert.equal(done.deployment?.url, sandbox.deployed.at(-1)!.url);
  assert.ok(done.tasks.filter((t) => t.mode === "main").every((t) => t.output?.handoff.nextOwnerRequiredAction));
});

test("the Engineer and QA prep really run at the same time", async () => {
  const { store, pipeline, userId } = await setup(new MockProvider(20));
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id, 20000);
  const eng = done.tasks.find((t) => t.stage === "engineer")!;
  const prep = done.tasks.find((t) => t.mode === "prep")!;
  assert.ok(prep.startedAt! < eng.finishedAt! && eng.startedAt! < prep.finishedAt!, "the two tasks overlap in time");
});

test("no fake passes: QA cannot PASS without a green test run on the current code", async () => {
  const qa: Script = function* () {
    yield call("finish", { verdict: "PASS", findings: [], reportMarkdown: "Looks fine to me, no need to run anything.", gateChecklist: gate("x"), handoff: handoff("QA", "SRE") });
    yield call("run_all_tests");
    yield call("finish", { verdict: "PASS", findings: [], reportMarkdown: "Ran it, still saying pass.", gateChecklist: gate("x"), handoff: handoff("QA", "SRE") });
    yield* SCRIPTS.qa("");
  };
  const { store, pipeline, userId } = await setup(new MockProvider(0, { qa }));
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  const r = refusals(done).filter((s) => s.startsWith("qa:"));
  assert.match(r[0], /Run run_all_tests before passing/);
  assert.match(r[1], /latest test run failed/);
  assert.equal(done.tasks.find((t) => t.stage === "qa" && t.mode === "main")!.status, "rejected");
});

test("the Engineer cannot finish until its tests pass on the current code", async () => {
  const engineer: Script = function* (kickoff) {
    yield call("finish", { notesMarkdown: "Done, trust me, it all works fine.", acceptanceCriteriaCoverage: [{ criterionId: "AC1", implementationPath: "x" }], gateChecklist: gate("x"), handoff: handoff("Eng", "QA") });
    yield* SCRIPTS.engineer(kickoff);
  };
  const { store, pipeline, userId } = await setup(new MockProvider(0, { engineer }));
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.match(refusals(done).find((s) => s.startsWith("engineer:"))!, /App contract not met|have not passed/);
  assert.equal(done.status, "deployed");
});

test("supervisor guardrails refuse out-of-order moves and premature completion", async () => {
  const supervisor: Script = function* (kickoff) {
    yield call("assign", { agent: "qa", instructions: "Validate now." });
    yield call("complete_run", { summary: "All good." });
    yield call("assign_parallel", { assignments: [{ agent: "pm", mode: "main", instructions: "Write the spec." }, { agent: "sre", mode: "main", instructions: "Deploy it now." }] });
    yield* SCRIPTS.supervisor(kickoff);
  };
  const { store, pipeline, userId } = await setup(new MockProvider(0, { supervisor }));
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  const refused = done.decisions.filter((d) => !d.allowed).map((d) => d.reason);
  assert.ok(refused.some((r) => /QA validation needs an Engineer gate/.test(r!)));
  assert.ok(refused.some((r) => /no accepted SRE release/.test(r!)));
  assert.ok(refused.some((r) => /Only the Engineer \(main\) with QA \(prep\)/.test(r!)));
  assert.equal(done.status, "deployed");
});

test("QA that keeps failing blocks the run after 2 rework cycles; SRE never runs", async () => {
  const sandbox = new FakeSandbox();
  sandbox.qaAlwaysFails = true;
  const { store, pipeline, userId } = await setup(undefined, { maxReworkCycles: 2 }, { sandbox });
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.status, "blocked");
  assert.equal(done.tasks.filter((t) => t.stage === "engineer").length, 3);
  assert.equal(done.tasks.filter((t) => t.stage === "sre").length, 0);
});

test("failed smoke checks: SRE rolls back, blocks, and the Engineer gets the work back", async () => {
  const sandbox = new FakeSandbox();
  sandbox.smokeFailsOnce = true;
  const { store, pipeline, userId } = await setup(undefined, {}, { sandbox });
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.status, "deployed");
  const sre1 = done.tasks.find((t) => t.stage === "sre")!;
  assert.equal(sre1.status, "rejected");
  assert.ok(sre1.exec.some((e) => e.label === "Rollback"));
  assert.ok(sandbox.stopped.includes(sandbox.deployed[0].containerName));
  const stages = done.tasks.map((t) => t.stage);
  assert.equal(stages[stages.indexOf("sre") + 1], "engineer");
});

test("SRE cannot release without a passing smoke check", async () => {
  const sre: Script = function* () {
    yield call("deploy");
    yield call("finish", { releaseStatus: "READY_TO_DEPLOY", releasePlanMarkdown: "Ship it, it's healthy.", findings: [], gateChecklist: gate("x"), handoff: handoff("SRE", "human") });
    yield* SCRIPTS.sre("");
  };
  const { store, pipeline, userId } = await setup(new MockProvider(0, { sre }));
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.match(refusals(done).find((s) => s.startsWith("sre:"))!, /at least one passing smoke check/);
  assert.equal(done.status, "deployed");
});

test("file paths that escape the workspace are refused", async () => {
  for (const p of ["../x", "/etc/passwd", "a/../../b", "node_modules/x.js", ".env", "Dockerfile", "a/.git/config"]) assert.throws(() => safeRelPath(p), undefined, p);
  const engineer: Script = function* (kickoff) {
    yield call("write_file", { path: "../../escape.js", content: "x" });
    yield call("write_file", { path: "qa_tests/sneaky.test.js", content: "x" });
    yield* SCRIPTS.engineer(kickoff);
  };
  const { store, pipeline, userId } = await setup(new MockProvider(0, { engineer }));
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  const r = refusals(done).filter((s) => s.startsWith("engineer:"));
  assert.match(r[0], /Unsafe file path/);
  assert.match(r[1], /belongs to QA/);
});

test("manual approval: pause, send back, edit, approve through to release", async () => {
  const { store, pipeline, userId } = await setup(undefined, {}, { executionOn: false });
  const run = pipeline.createRun(userId, "idea", { approvalMode: "manual" });
  let r = await waitFor(store, run.id, ["awaiting_approval"]);
  assert.equal(r.pendingApproval?.stage, "pm");

  pipeline.decide(run.id, { action: "send_back", note: "Add a wishlist requirement" });
  r = await waitFor(store, run.id, ["awaiting_approval"]);
  assert.deepEqual(order(r).slice(0, 2), ["pm:rejected", "pm:awaiting_approval"]);

  pipeline.decide(run.id, { action: "edit", artifactMarkdown: "# Edited spec\nR1 AC1" });
  r = await waitFor(store, run.id, ["awaiting_approval"]);
  assert.equal(r.blackboard.spec, "# Edited spec\nR1 AC1");

  for (let i = 0; i < 10 && r.status === "awaiting_approval"; i++) {
    pipeline.decide(run.id, { action: "approve" });
    r = await waitFor(store, run.id, ["awaiting_approval", "deployed_simulated", "blocked", "failed"]);
  }
  assert.equal(r.status, "deployed_simulated");
});

/** Wraps the mock with real-looking token usage, and can fail chosen roles once. */
class MeteredProvider implements LlmProvider {
  readonly name = "mock" as const;
  failOnce = new Set<string>();
  fatal = new Set<string>();
  constructor(private inner = new MockProvider(0)) {}
  start(opts: ConversationOptions): Conversation {
    const conv = this.inner.start(opts);
    return {
      next: async (input, signal) => {
        if (this.fatal.has(opts.role)) throw new LlmError("Gemini API key was rejected.", false);
        if (this.failOnce.delete(opts.role)) throw new LlmError("Gemini gemini-4-carbon is overloaded (503) after retries. Resume in a minute.", true);
        const t = await conv.next(input, signal);
        return { ...t, usage: { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "gemini-4-hydrogen" };
      },
    };
  }
}

test("budget cap blocks the run; resuming with more budget continues it", async () => {
  assert.equal(costUsd("gemini-4-hydrogen", { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 }), 0.03);
  const { store, pipeline, userId } = await setup(new MeteredProvider(), {}, { executionOn: false });
  const run = pipeline.createRun(userId, "idea", { budgetUsd: 0.2 });
  const blocked = await waitDone(store, run.id);
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.events.at(-1)!.message, /Budget of \$0\.20 reached/);
  assert.ok(blocked.costUsd >= 0.2 && blocked.costUsd < 0.3);
  assert.ok(blocked.supervisorCostUsd > 0);
  pipeline.resume(run.id, 5);
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "deployed_simulated");
});

test("a retryable model error fails that agent; the supervisor reassigns it and the run completes", async () => {
  const provider = new MeteredProvider();
  provider.failOnce.add("pm");
  const { store, pipeline, userId } = await setup(provider, {}, { executionOn: false });
  const done = await waitDone(store, pipeline.createRun(userId, "idea").id);
  assert.equal(done.status, "deployed_simulated");
  assert.deepEqual(order(done).slice(0, 2), ["pm:error", "pm:passed"]);
  assert.match(done.tasks[0].error!, /overloaded/);
});

test("a fatal model error fails the run; resume continues from the blackboard", async () => {
  const provider = new MeteredProvider();
  provider.fatal.add("engineer");
  const { store, pipeline, userId } = await setup(provider, {}, { executionOn: false });
  const run = pipeline.createRun(userId, "idea");
  const failed = await waitDone(store, run.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.events.at(-1)!.message, /key was rejected/);
  provider.fatal.clear();
  pipeline.resume(run.id);
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "deployed_simulated");
  assert.equal(done.tasks.filter((t) => t.stage === "pm").length, 1, "the approved spec was not redone");
});

test("runs in flight during a restart are marked interrupted and can be resumed", async () => {
  const db = openDb(":memory:");
  const { pipeline, userId, dir } = await setup(new MockProvider(5000), {}, { db, executionOn: false });
  const run = pipeline.createRun(userId, "idea");
  await new Promise((r) => setTimeout(r, 50));
  const store2 = new RunStore(db);
  assert.equal(store2.recoverInterrupted(), 1);
  assert.equal(store2.get(run.id)!.status, "interrupted");
  await pipeline.shutdown();
  const { pipeline: p2 } = await setup(new MockProvider(0), {}, { db, dir, executionOn: false });
  assert.equal(p2.resume(run.id).status, "queued");
});

test("cancel stops a running run", async () => {
  const { store, pipeline, userId } = await setup(new MockProvider(300));
  const run = pipeline.createRun(userId, "idea");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(pipeline.cancel(run.id), true);
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "failed");
  assert.match(done.events.at(-1)!.message, /cancelled/i);
});

test("report: four headings, rework inline, supervisor decisions, messages, handoff packets", async () => {
  const { store, pipeline, userId } = await setup();
  const done = await waitDone(store, pipeline.createRun(userId, "create an ecommerce site").id);
  const md = runToMarkdown(done);
  for (const h of ["## 1. Product Manager", "## 2. Engineer", "## 3. QA", "## 4. SRE", "## Final Summary", "### Supervisor decisions", "### Agent messages"]) assert.ok(md.includes(h), h);
  assert.ok(md.includes("## 2. Engineer (rework loop)"));
  assert.ok(md.includes("REJECT (Return to Engineer)"));
  assert.ok(md.includes("⛔ refused"));
  assert.ok(md.includes("**Handoff Packet**"));
});

test("config: per-role models, defaults, and key checks", () => {
  const c = loadConfig({ GEMINI_API_KEY: "g" });
  assert.equal(c.models.engineer, "gemini-4-carbon");
  assert.equal(c.models.pm, "gemini-4-hydrogen");
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", GEMINI_MODEL: "gemini-3.8-flash" }).models.engineer, "gemini-3.8-flash");
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", GEMINI_MODEL: "x", ENGINEER_MODEL: "gemini-4-neon" }).models.engineer, "gemini-4-neon");
  // Mixing providers needs both keys.
  assert.throws(() => loadConfig({ GEMINI_API_KEY: "g", ENGINEER_MODEL: "claude-opus-5-5", LLM_MODE: "live" }), /ANTHROPIC_API_KEY/);
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", ENGINEER_MODEL: "claude-opus-5-5" }).llmMode, "mock");
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a", ENGINEER_MODEL: "claude-opus-5-5" }).llmMode, "live");
  assert.equal(loadConfig({ ANTHROPIC_API_KEY: "a", AGENT_PROVIDER: "claude" }).models.qa, "claude-opus-5-5");
  assert.throws(() => loadConfig({ MAX_CONCURRENT_RUNS: "0" }), /MAX_CONCURRENT_RUNS/);
  assert.equal(loadConfig({}).llmMode, "mock");
});
