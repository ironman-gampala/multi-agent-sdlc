import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { setup, waitDone } from "./helpers.js";
import { RunStore } from "../src/store.js";
import { MockRunner, AgentError, type AgentRunner, type AgentResult } from "../src/agents/runner.js";
import { mockOutput } from "../src/agents/mock.js";
import type { StageContext } from "../src/agents/prompts.js";
import type { StageId, StageOutputMap } from "../src/agents/schemas.js";
import type { Run } from "../src/types.js";
import { runToMarkdown } from "../src/report.js";

/** Mock runner whose output for a stage can be overridden per call. */
class ScriptedRunner implements AgentRunner {
  calls: StageId[] = [];
  constructor(private patch: (stage: StageId, out: any, ctx: StageContext, n: number) => any = (_s, o) => o) {}
  async run<S extends StageId>(stage: S, ctx: StageContext): Promise<AgentResult<S>> {
    this.calls.push(stage);
    const n = this.calls.filter((c) => c === stage).length;
    const out = this.patch(stage, structuredClone(mockOutput(stage, ctx)), ctx, n);
    return { output: out as StageOutputMap[S], simulated: true, usage: null };
  }
}

const order = (r: Run) => r.tasks.map((t) => `${t.stage}:${t.status}`);

test("happy path with one QA rework loop ends DEPLOYED (Simulated)", async () => {
  const { store, pipeline } = await setup(new MockRunner(0));
  const run = await pipeline.createRun("create an ecommerce site");
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "deployed_simulated");
  assert.deepEqual(order(done), [
    "pm:passed",
    "engineer:passed",
    "qa:rejected",
    "engineer:passed",
    "qa:passed",
    "sre:passed",
  ]);
  assert.equal(done.reworkCycles.qa, 1);
  assert.ok(done.tasks.every((t) => t.simulated), "mock output must be marked simulated");
  assert.ok(done.tasks.every((t) => t.output?.handoff.nextOwnerRequiredAction), "every stage has a handoff packet");
  // The engineer rework got QA's reproduction steps.
  assert.match(done.tasks[3].reason, /Rework/);
  assert.match(done.finalSummary ?? "", /DEPLOYED \(Simulated\)/);
});

test("QA that keeps rejecting blocks the run after the max rework cycles", async () => {
  const runner = new ScriptedRunner((stage, out) => {
    if (stage === "qa") {
      out.verdict = "REJECT";
      out.findings = [{ severity: "Blocker", title: "Crash", reproductionSteps: "x", requiredFix: "y" }];
    }
    return out;
  });
  const { store, pipeline } = await setup(runner, { maxReworkCycles: 2 });
  const done = await waitDone(store, (await pipeline.createRun("idea")).id);
  assert.equal(done.status, "blocked");
  assert.equal(done.tasks.filter((t) => t.stage === "engineer").length, 3); // 1 + 2 rework
  assert.equal(done.tasks.filter((t) => t.stage === "sre").length, 0, "SRE must never run without a QA PASS");
});

test("a QA PASS that still lists a Major finding is treated as REJECT", async () => {
  const runner = new ScriptedRunner((stage, out, _ctx, n) => {
    if (stage === "qa" && n === 1) {
      out.verdict = "PASS";
      out.findings = [{ severity: "Major", title: "Data loss", reproductionSteps: "x", requiredFix: "y" }];
    }
    return out;
  });
  const { store, pipeline } = await setup(runner);
  const done = await waitDone(store, (await pipeline.createRun("idea")).id);
  assert.equal(done.tasks.find((t) => t.stage === "qa")?.status, "rejected");
  assert.equal(done.status, "deployed_simulated");
});

test("SRE scope/SLA block returns to PM and then re-runs Engineer and QA", async () => {
  const runner = new ScriptedRunner((stage, out, _ctx, n) => {
    if (stage === "sre" && n === 1) {
      out.releaseStatus = "BLOCKED_RETURN_TO_PM";
      out.findings = [{ category: "scope_sla", title: "99.99% SLA not operable", requiredFix: "Lower to 99.9%" }];
    }
    return out;
  });
  const { store, pipeline } = await setup(runner);
  const done = await waitDone(store, (await pipeline.createRun("idea")).id);
  assert.equal(done.status, "deployed_simulated");
  const stages = done.tasks.map((t) => t.stage);
  const sreIdx = stages.indexOf("sre");
  assert.equal(stages[sreIdx + 1], "pm");
  assert.equal(done.reworkCycles.sre, 1);
});

test("SRE reliability block returns to Engineer", async () => {
  const runner = new ScriptedRunner((stage, out, _ctx, n) => {
    if (stage === "sre" && n === 1) {
      out.releaseStatus = "BLOCKED_RETURN_TO_ENGINEER";
      out.findings = [{ category: "observability", title: "No error-rate metric", requiredFix: "Emit 5xx counter" }];
    }
    return out;
  });
  const { store, pipeline } = await setup(runner);
  const done = await waitDone(store, (await pipeline.createRun("idea")).id);
  const stages = done.tasks.map((t) => t.stage);
  assert.equal(stages[stages.indexOf("sre") + 1], "engineer");
  assert.equal(done.status, "deployed_simulated");
});

test("a failed PM gate is regroomed, not passed through", async () => {
  const runner = new ScriptedRunner((stage, out, _ctx, n) => {
    if (stage === "pm" && n === 1) {
      out.gateChecklist[0].status = "fail";
      out.gatePassed = false;
    }
    return out;
  });
  const { store, pipeline } = await setup(runner);
  const done = await waitDone(store, (await pipeline.createRun("idea")).id);
  assert.deepEqual(order(done).slice(0, 2), ["pm:rejected", "pm:passed"]);
});

test("an agent error fails the run and records the error on the card", async () => {
  const runner: AgentRunner = {
    async run() {
      throw new AgentError("Claude API key was rejected.", false);
    },
  };
  const { store, pipeline } = await setup(runner);
  const done = await waitDone(store, (await pipeline.createRun("idea")).id);
  assert.equal(done.status, "failed");
  assert.equal(done.tasks[0].status, "error");
  assert.equal(done.tasks[0].error, "Claude API key was rejected.");
});

test("cancel stops a running run", async () => {
  const { store, pipeline } = await setup(new MockRunner(300));
  const run = await pipeline.createRun("idea");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(pipeline.cancel(run.id), true);
  const done = await waitDone(store, run.id);
  assert.equal(done.status, "failed");
  assert.match(done.events.at(-1)!.message, /cancelled/i);
});

test("concurrency limit queues extra runs", async () => {
  const { store, pipeline } = await setup(new MockRunner(20), { maxConcurrentRuns: 1 });
  const a = await pipeline.createRun("a");
  const b = await pipeline.createRun("b");
  assert.equal(store.get(b.id)!.status, "queued");
  await waitDone(store, a.id);
  assert.equal((await waitDone(store, b.id)).status, "deployed_simulated");
});

test("runs interrupted by a restart are marked interrupted on reload", async () => {
  const { store, dir, pipeline } = await setup(new MockRunner(10_000));
  const run = await pipeline.createRun("idea");
  await new Promise((r) => setTimeout(r, 50));
  await store.flush();
  const reloaded = new RunStore(dir);
  await reloaded.init();
  assert.equal(reloaded.get(run.id)!.status, "interrupted");
  await pipeline.shutdown();
});

test("report uses the four required headings and shows the rework loop inline", async () => {
  const { store, pipeline } = await setup(new MockRunner(0));
  const done = await waitDone(store, (await pipeline.createRun("create an ecommerce site")).id);
  const md = runToMarkdown(done);
  for (const h of ["## 1. Product Manager", "## 2. Engineer", "## 3. QA", "## 4. SRE", "## Final Summary"]) assert.ok(md.includes(h), h);
  assert.ok(md.includes("## 2. Engineer (rework loop)"));
  assert.ok(md.includes("REJECT (Return to Engineer)"));
  assert.ok(md.includes("**Handoff Packet**"));
  assert.ok(md.includes("Next Owner & Required Action"));
});

test("config refuses live mode without an API key and bad numbers", () => {
  assert.throws(() => loadConfig({ LLM_MODE: "live" }), /ANTHROPIC_API_KEY/);
  assert.throws(() => loadConfig({ MAX_CONCURRENT_RUNS: "0" }), /MAX_CONCURRENT_RUNS/);
  assert.equal(loadConfig({}).llmMode, "mock");
  assert.equal(loadConfig({ ANTHROPIC_API_KEY: "x" }).llmMode, "live");
  assert.equal(loadConfig({ ANTHROPIC_API_KEY: "x" }).model, "claude-opus-5-5");
});
