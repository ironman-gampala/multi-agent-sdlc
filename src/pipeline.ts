import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import { log } from "./logger.js";
import type { RunStore } from "./store.js";
import type { Run, RunEvent, StageId, Task } from "./types.js";
import { AgentError, type AgentRunner } from "./agents/runner.js";
import type { EngineerOutput, QaOutput, SreOutput, StageOutputMap, GateCheck } from "./agents/schemas.js";

const now = () => new Date().toISOString();

export class BlockedError extends Error {}

/**
 * Runs the IDEA -> PM -> Engineer -> QA -> SRE state machine.
 * The orchestration (order, gates, rework limits) is plain code, never left
 * to a model, so a stage can never be skipped and loops always terminate.
 */
export class Pipeline {
  private queue: string[] = [];
  private active = new Map<string, AbortController>();

  constructor(
    private cfg: Config,
    private store: RunStore,
    private runner: AgentRunner,
  ) {}

  async createRun(idea: string): Promise<Run> {
    const run: Run = {
      id: randomUUID(),
      idea,
      createdAt: now(),
      updatedAt: now(),
      status: "queued",
      currentStage: null,
      mode: this.cfg.llmMode,
      model: this.cfg.llmMode === "live" ? this.cfg.model : "mock",
      tasks: [],
      events: [],
      reworkCycles: { qa: 0, sre: 0, pm: 0 },
      finalSummary: null,
    };
    this.event(run, "info", `Idea received. Running in ${run.mode === "live" ? `live mode (${run.model})` : "simulated mode (no API key)"}.`);
    await this.store.save(run);
    this.queue.push(run.id);
    this.pump();
    return run;
  }

  cancel(runId: string): boolean {
    const ctrl = this.active.get(runId);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    const i = this.queue.indexOf(runId);
    if (i >= 0) {
      this.queue.splice(i, 1);
      const run = this.store.get(runId);
      if (run) {
        run.status = "failed";
        this.event(run, "error", "Cancelled before it started.");
        void this.store.save(run);
      }
      return true;
    }
    return false;
  }

  get activeCount() {
    return this.active.size;
  }

  async shutdown(): Promise<void> {
    for (const ctrl of this.active.values()) ctrl.abort();
  }

  private pump() {
    while (this.active.size < this.cfg.maxConcurrentRuns && this.queue.length) {
      const id = this.queue.shift()!;
      const run = this.store.get(id);
      if (!run) continue;
      const ctrl = new AbortController();
      this.active.set(id, ctrl);
      this.execute(run, ctrl.signal)
        .catch((err) => log.error("run.crashed", { runId: id, err: String(err) }))
        .finally(() => {
          this.active.delete(id);
          this.pump();
        });
    }
  }

  private event(run: Run, kind: RunEvent["kind"], message: string) {
    run.events.push({ at: now(), kind, message });
  }

  private async stage<S extends StageId>(
    run: Run,
    stage: S,
    reason: string,
    ctx: { pmSpec?: string; engineerArtifact?: string; qaReport?: string; feedback?: string },
    signal: AbortSignal,
  ): Promise<StageOutputMap[S]> {
    const attempt = run.tasks.filter((t) => t.stage === stage).length + 1;
    const task: Task = {
      id: randomUUID(),
      runId: run.id,
      stage,
      attempt,
      status: "running",
      reason,
      startedAt: now(),
      finishedAt: null,
      output: null,
      error: null,
      simulated: run.mode === "mock",
      usage: null,
    };
    run.tasks.push(task);
    run.currentStage = stage;
    await this.store.save(run);

    try {
      const result = await this.runner.run(stage, { idea: run.idea, attempt, ...ctx }, signal);
      task.output = result.output;
      task.simulated = result.simulated;
      task.usage = result.usage;
      task.finishedAt = now();
      return result.output;
    } catch (err) {
      task.status = "error";
      task.error = signal.aborted ? "Cancelled" : err instanceof Error ? err.message : String(err);
      task.finishedAt = now();
      await this.store.save(run);
      throw err;
    }
  }

  private async finishTask(run: Run, status: Task["status"]) {
    const task = run.tasks[run.tasks.length - 1];
    task.status = status;
    await this.store.save(run);
  }

  private async execute(run: Run, signal: AbortSignal): Promise<void> {
    const max = this.cfg.maxReworkCycles;
    run.status = "running";
    await this.store.save(run);

    let pmSpec: string | undefined;
    let engineerArtifact: string | undefined;
    let qaReport: string | undefined;
    let pmFeedback: string | undefined;
    let engFeedback: string | undefined;
    let next: StageId = "pm";

    try {
      for (let guard = 0; guard < 40; guard++) {
        if (signal.aborted) throw new AgentError("Cancelled", false);

        if (next === "pm") {
          const out = await this.stage(run, "pm", pmFeedback ? "Rework: scope/SLA feedback" : "Groom the raw idea", { pmSpec, feedback: pmFeedback }, signal);
          pmSpec = out.artifactMarkdown;
          const failed = failedChecks(out.gateChecklist);
          if (!out.gatePassed || failed.length) {
            await this.finishTask(run, "rejected");
            run.reworkCycles.pm++;
            if (run.reworkCycles.pm > max) throw new BlockedError(`PM gate failed ${run.reworkCycles.pm} times: ${failed.join("; ")}`);
            pmFeedback = `Your exit gate failed on: ${failed.join("; ") || "gatePassed=false"}. Fix the spec so every requirement maps to a measurable acceptance criterion.`;
            this.event(run, "rework", `PM gate failed, regrooming (cycle ${run.reworkCycles.pm}/${max}).`);
            continue;
          }
          await this.finishTask(run, "passed");
          this.event(run, "gate", `PM gate passed: ${out.requirementCount} requirements, ${out.acceptanceCriteriaCount} acceptance criteria.`);
          pmFeedback = undefined;
          next = "engineer";
          continue;
        }

        if (next === "engineer") {
          const out: EngineerOutput = await this.stage(run, "engineer", engFeedback ? "Rework: fix findings" : "Implement the spec", { pmSpec, engineerArtifact, feedback: engFeedback }, signal);
          engineerArtifact = out.artifactMarkdown;
          const failed = failedChecks(out.gateChecklist);
          if (!out.gatePassed || failed.length) {
            await this.finishTask(run, "rejected");
            run.reworkCycles.qa++;
            if (run.reworkCycles.qa > max) throw new BlockedError(`Engineer gate failed: ${failed.join("; ")}`);
            engFeedback = `Your own exit gate failed on: ${failed.join("; ") || "gatePassed=false"}. Every acceptance criterion needs an implementation path and no edge case may be silent.`;
            this.event(run, "rework", `Engineer gate failed, reworking (cycle ${run.reworkCycles.qa}/${max}).`);
            continue;
          }
          await this.finishTask(run, "passed");
          this.event(run, "gate", `Engineer gate passed: ${out.acceptanceCriteriaCoverage.length} acceptance criteria mapped to code.`);
          next = "qa";
          continue;
        }

        if (next === "qa") {
          const out: QaOutput = await this.stage(run, "qa", "Validate against the spec", { pmSpec, engineerArtifact }, signal);
          qaReport = out.artifactMarkdown;
          // Enforce the gate in code: a PASS with open Blocker/Major findings is still a REJECT.
          const serious = out.findings.filter((f) => f.severity === "Blocker" || f.severity === "Major");
          if (out.verdict === "REJECT" || serious.length) {
            await this.finishTask(run, "rejected");
            run.reworkCycles.qa++;
            if (run.reworkCycles.qa > max) throw new BlockedError(`QA rejected after ${max} rework cycles: ${serious.map((f) => f.title).join("; ")}`);
            engFeedback = formatQaFeedback(out);
            this.event(run, "rework", `QA REJECT (${serious.length} Blocker/Major). Returning to Engineer (cycle ${run.reworkCycles.qa}/${max}).`);
            next = "engineer";
            continue;
          }
          await this.finishTask(run, "passed");
          this.event(run, "gate", `QA PASS with ${out.findings.length} minor finding(s).`);
          engFeedback = undefined;
          next = "sre";
          continue;
        }

        // SRE
        const out: SreOutput = await this.stage(run, "sre", "Prepare rollout, observability, rollback", { pmSpec, engineerArtifact, qaReport }, signal);
        if (out.releaseStatus === "BLOCKED_RETURN_TO_ENGINEER" || out.releaseStatus === "BLOCKED_RETURN_TO_PM") {
          await this.finishTask(run, "rejected");
          run.reworkCycles.sre++;
          if (run.reworkCycles.sre > max) throw new BlockedError(`SRE blocked after ${max} rework cycles: ${out.findings.map((f) => f.title).join("; ")}`);
          const fb = formatSreFeedback(out);
          if (out.releaseStatus === "BLOCKED_RETURN_TO_PM") {
            pmFeedback = fb;
            next = "pm";
            this.event(run, "rework", `SRE BLOCKED: scope/SLA misaligned. Returning to PM (cycle ${run.reworkCycles.sre}/${max}).`);
          } else {
            engFeedback = fb;
            next = "engineer";
            this.event(run, "rework", `SRE BLOCKED: ${out.findings.length} risk(s). Returning to Engineer (cycle ${run.reworkCycles.sre}/${max}).`);
          }
          continue;
        }
        const failed = failedChecks(out.gateChecklist);
        if (!out.gatePassed || failed.length) {
          await this.finishTask(run, "rejected");
          run.reworkCycles.sre++;
          if (run.reworkCycles.sre > max) throw new BlockedError(`SRE gate failed: ${failed.join("; ")}`);
          engFeedback = `SRE exit gate failed on: ${failed.join("; ")}.`;
          next = "engineer";
          this.event(run, "rework", `SRE gate failed. Returning to Engineer (cycle ${run.reworkCycles.sre}/${max}).`);
          continue;
        }
        await this.finishTask(run, "passed");
        run.status = out.releaseStatus === "DEPLOYED_SIMULATED" ? "deployed_simulated" : "ready_for_deploy";
        run.currentStage = null;
        this.event(run, "gate", `SRE gate passed. Release status: ${out.releaseStatus === "DEPLOYED_SIMULATED" ? "DEPLOYED (Simulated)" : "READY FOR DEPLOY"}.`);
        run.finalSummary = summarize(run);
        await this.store.save(run);
        return;
      }
      throw new BlockedError("Pipeline exceeded its step limit.");
    } catch (err) {
      if (err instanceof BlockedError) {
        run.status = "blocked";
        this.event(run, "error", `BLOCKED: ${err.message}`);
      } else {
        run.status = "failed";
        this.event(run, "error", signal.aborted ? "Run cancelled." : `Run failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      run.finalSummary = summarize(run);
      await this.store.save(run);
    }
  }
}

function failedChecks(checks: GateCheck[]): string[] {
  return checks.filter((c) => c.status === "fail").map((c) => `${c.item} (${c.note})`);
}

function formatQaFeedback(out: QaOutput): string {
  return [
    "QA verdict: REJECT. Fix every Blocker and Major finding:",
    ...out.findings.map(
      (f, i) => `${i + 1}. [${f.severity}] ${f.title}\n   Reproduction: ${f.reproductionSteps}\n   Required fix: ${f.requiredFix}`,
    ),
  ].join("\n");
}

function formatSreFeedback(out: SreOutput): string {
  return [
    `SRE release status: ${out.releaseStatus}. Resolve these before production:`,
    ...out.findings.map((f, i) => `${i + 1}. [${f.category}] ${f.title}\n   Required fix: ${f.requiredFix}`),
  ].join("\n");
}

export function summarize(run: Run): string {
  const count = (s: StageId) => run.tasks.filter((t) => t.stage === s).length;
  const status: Record<Run["status"], string> = {
    queued: "Queued",
    running: "Running",
    deployed_simulated: "DEPLOYED (Simulated)",
    ready_for_deploy: "READY FOR DEPLOY",
    blocked: "BLOCKED",
    failed: "FAILED",
    interrupted: "INTERRUPTED",
  };
  const lines = [
    `Release status: ${status[run.status]}.`,
    `Stage attempts: PM ${count("pm")}, Engineer ${count("engineer")}, QA ${count("qa")}, SRE ${count("sre")}.`,
    `Rework cycles: QA gate ${run.reworkCycles.qa}, SRE gate ${run.reworkCycles.sre}, PM gate ${run.reworkCycles.pm}.`,
  ];
  if (run.mode === "mock") lines.push("All agent outputs are [Simulated] (offline mock agents).");
  const tokens = run.tasks.reduce((a, t) => a + (t.usage ? t.usage.inputTokens + t.usage.outputTokens : 0), 0);
  if (tokens) lines.push(`Tokens used: ${tokens.toLocaleString("en-US")}.`);
  return lines.join(" ");
}
