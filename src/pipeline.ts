import { randomUUID } from "node:crypto";
import { setMaxListeners } from "node:events";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.js";
import { costUsd } from "./cost.js";
import { log } from "./logger.js";
import type { RunStore } from "./store.js";
import { NEXT_STAGE, type ExecResult, type Run, type RunEvent, type StageId, type Task } from "./types.js";
import { AgentError, type AgentRunner } from "./agents/runner.js";
import type { CallId, Finding, GateCheck, QaOutput, SreOutput, StageOutputMap } from "./agents/schemas.js";
import type { StageContext } from "./agents/prompts.js";
import type { Sandbox } from "./sandbox.js";
import { Workspace, WorkspaceError } from "./workspace.js";

const now = () => new Date().toISOString();

export class BlockedError extends Error {}
class Paused extends Error {}

export interface StartOptions {
  approvalMode?: "auto" | "manual";
  budgetUsd?: number;
}

export type Decision =
  | { action: "approve"; note?: string }
  | { action: "send_back"; note: string }
  | { action: "edit"; artifactMarkdown: string; note?: string };

/**
 * Runs the IDEA -> PM -> Engineer -> QA -> SRE state machine.
 * Plain code decides order, gates and rework limits, so stages can't be skipped
 * and loops always end. All progress lives in run.state, so a run can pause for
 * approval or survive a restart and continue from the stage it was on.
 */
export class Pipeline {
  private queue: string[] = [];
  private active = new Map<string, AbortController>();

  constructor(
    private cfg: Config,
    private store: RunStore,
    private runner: AgentRunner,
    private sandbox: Sandbox,
    private executionOn: boolean,
  ) {}

  get activeCount() {
    return this.active.size;
  }

  workspace(runId: string) {
    return Workspace.forRun(this.cfg.dataDir, runId);
  }

  createRun(userId: string, idea: string, opts: StartOptions = {}): Run {
    const budget = Math.min(opts.budgetUsd ?? this.cfg.defaultBudgetUsd, this.cfg.maxBudgetUsd);
    const run: Run = {
      id: randomUUID(),
      userId,
      idea,
      createdAt: now(),
      updatedAt: now(),
      status: "queued",
      currentStage: null,
      mode: this.cfg.llmMode,
      model: this.cfg.llmMode === "live" ? this.cfg.model : "mock",
      execution: this.executionOn ? "docker" : "off",
      approvalMode: opts.approvalMode ?? "auto",
      budgetUsd: Math.round(budget * 100) / 100,
      costUsd: 0,
      tasks: [],
      events: [],
      reworkCycles: { qa: 0, sre: 0, pm: 0 },
      state: { next: "pm" },
      deployment: null,
      finalSummary: null,
    };
    this.event(
      run,
      "info",
      `Idea received. Agents: ${run.mode === "live" ? run.model : "simulated (no API key)"}. Code execution: ${this.executionOn ? "real, in Docker" : "off, results are [Simulated]"}. Budget $${run.budgetUsd.toFixed(2)}. Approval: ${run.approvalMode === "manual" ? "you approve each stage" : "automatic"}.`,
    );
    this.store.save(run);
    this.enqueue(run.id);
    return run;
  }

  cancel(runId: string): boolean {
    const ctrl = this.active.get(runId);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    const i = this.queue.indexOf(runId);
    const run = this.store.get(runId);
    if (!run) return false;
    if (i >= 0) this.queue.splice(i, 1);
    if (i >= 0 || run.status === "awaiting_approval") {
      run.status = "failed";
      run.state.pendingApproval = undefined;
      this.event(run, "user", "Run cancelled.");
      run.finalSummary = summarize(run);
      this.store.save(run);
      return true;
    }
    return false;
  }

  /** Continues an interrupted, failed or budget-blocked run from the stage it stopped on. */
  resume(runId: string, extraBudgetUsd = 0): Run {
    const run = this.store.get(runId);
    if (!run) throw new Error("not found");
    if (!["interrupted", "failed", "blocked"].includes(run.status) || !run.state.next) throw new UserError("Only an interrupted, failed or blocked run can be resumed.");
    if (extraBudgetUsd > 0) run.budgetUsd = Math.min(Math.round((run.budgetUsd + extraBudgetUsd) * 100) / 100, this.cfg.maxBudgetUsd + run.costUsd);
    if (run.status === "blocked") run.reworkCycles = { qa: 0, sre: 0, pm: 0 }; // a fresh allowance of rework cycles
    run.status = "queued";
    this.event(run, "user", `Resumed at ${run.state.next}${extraBudgetUsd > 0 ? `, budget raised to $${run.budgetUsd.toFixed(2)}` : ""}.`);
    this.store.save(run);
    this.enqueue(run.id);
    return run;
  }

  /** The user's decision on a stage that is waiting for approval. */
  decide(runId: string, d: Decision): Run {
    const run = this.store.get(runId);
    if (!run) throw new Error("not found");
    const pending = run.state.pendingApproval;
    if (run.status !== "awaiting_approval" || !pending) throw new UserError("This run is not waiting for approval.");
    const task = run.tasks.find((t) => t.id === pending.taskId)!;
    run.state.pendingApproval = undefined;

    if (d.action === "send_back") {
      task.status = "rejected";
      task.userNote = d.note;
      run.state.next = pending.stage;
      run.state.sameStageFeedback = `Feedback from the user on your previous attempt:\n${d.note}`;
      this.event(run, "user", `You sent ${pending.stage} back: ${d.note}`);
    } else {
      if (d.action === "edit") {
        if (!task.output) throw new UserError("Nothing to edit.");
        task.output = { ...task.output, artifactMarkdown: d.artifactMarkdown };
        if (pending.stage === "pm") run.state.pmSpec = d.artifactMarkdown;
        if (pending.stage === "engineer") run.state.engineerArtifact = d.artifactMarkdown;
        if (pending.stage === "qa") run.state.qaReport = d.artifactMarkdown;
        task.userNote = `Edited by you${d.note ? `: ${d.note}` : ""}`;
        this.event(run, "user", `You edited and approved the ${pending.stage} artifact.`);
      } else {
        task.userNote = d.note ? `Approved: ${d.note}` : "Approved";
        this.event(run, "user", `You approved ${pending.stage}.`);
      }
      task.status = "passed";
      run.state.next = pending.next;
      if (!pending.next) {
        this.finalize(run);
        this.store.save(run);
        return run;
      }
    }
    run.status = "queued";
    this.store.save(run);
    this.enqueue(run.id);
    return run;
  }

  async stopDeployment(runId: string): Promise<Run> {
    const run = this.store.get(runId);
    if (!run?.deployment || run.deployment.stoppedAt) throw new UserError("Nothing is deployed for this run.");
    await this.sandbox.stop(run.deployment.containerName);
    run.deployment.stoppedAt = now();
    this.event(run, "user", "You stopped the deployment.");
    this.store.save(run);
    return run;
  }

  private stopping = false;

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const ctrl of this.active.values()) ctrl.abort();
  }

  // ------------------------------------------------------------------

  private enqueue(id: string) {
    // A run can be re-queued (approve / resume) while its previous execute() is
    // still unwinding; it stays queued until that finishes, then pump() picks it up.
    if (!this.queue.includes(id)) this.queue.push(id);
    this.pump();
  }

  private pump() {
    while (this.active.size < this.cfg.maxConcurrentRuns) {
      const idx = this.queue.findIndex((q) => !this.active.has(q));
      if (idx < 0) break;
      const id = this.queue.splice(idx, 1)[0];
      const run = this.store.get(id);
      if (!run || run.status !== "queued") continue;
      const ctrl = new AbortController();
      setMaxListeners(200, ctrl.signal); // one listener per agent call / sandbox command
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

  private newTask(run: Run, stage: StageId, reason: string): Task {
    const task: Task = {
      id: randomUUID(),
      runId: run.id,
      stage,
      attempt: run.tasks.filter((t) => t.stage === stage).length + 1,
      status: "running",
      reason,
      startedAt: now(),
      finishedAt: null,
      output: null,
      error: null,
      simulated: run.mode === "mock",
      usage: null,
      model: null,
      costUsd: 0,
      exec: [],
      userNote: null,
    };
    run.tasks.push(task);
    run.currentStage = stage;
    this.store.save(run);
    return task;
  }

  /** One model call, with budget enforcement and cost accounting on the task and the run. */
  private async call<C extends CallId>(run: Run, task: Task, call: C, ctx: Omit<StageContext, "idea" | "attempt">, signal: AbortSignal): Promise<StageOutputMap[C]> {
    if (run.costUsd >= run.budgetUsd) {
      throw new BlockedError(`Budget of $${run.budgetUsd.toFixed(2)} reached ($${run.costUsd.toFixed(2)} spent). Resume with more budget to continue.`);
    }
    const account = (usage: Task["usage"], model: string | null) => {
      if (!usage) return;
      const usd = costUsd(model ?? this.cfg.model, usage);
      task.usage = task.usage
        ? {
            inputTokens: task.usage.inputTokens + usage.inputTokens,
            outputTokens: task.usage.outputTokens + usage.outputTokens,
            cacheReadTokens: task.usage.cacheReadTokens + usage.cacheReadTokens,
            cacheWriteTokens: task.usage.cacheWriteTokens + usage.cacheWriteTokens,
          }
        : usage;
      task.model = model;
      task.costUsd = Math.round((task.costUsd + usd) * 10000) / 10000;
      run.costUsd = Math.round((run.costUsd + usd) * 10000) / 10000;
    };
    try {
      const r = await this.runner.run(call, { idea: run.idea, attempt: task.attempt, ...ctx }, signal);
      task.simulated = r.simulated;
      account(r.usage, r.model);
      this.store.save(run);
      return r.output;
    } catch (err) {
      if (err instanceof AgentError) account(err.usage, err.model);
      throw err;
    }
  }

  private async exec(run: Run, task: Task, p: Promise<ExecResult>): Promise<ExecResult> {
    const r = await p;
    task.exec.push(r);
    this.store.save(run);
    return r;
  }

  /** Gate passed: hand off now, or pause for the user's approval. */
  private finishStage(run: Run, task: Task, next: StageId | null): void {
    task.finishedAt = now();
    if (run.approvalMode === "manual") {
      task.status = "awaiting_approval";
      run.status = "awaiting_approval";
      run.state.pendingApproval = { stage: task.stage, taskId: task.id, next };
      this.event(run, "gate", `${label(task.stage)} gate passed. Waiting for your approval.`);
      this.store.save(run);
      throw new Paused();
    }
    task.status = "passed";
    run.state.next = next;
    this.store.save(run);
  }

  private reject(run: Run, task: Task, msg: string) {
    task.status = "rejected";
    task.finishedAt = now();
    this.event(run, "rework", msg);
    this.store.save(run);
  }

  private bump(run: Run, gate: "qa" | "sre" | "pm", why: string) {
    run.reworkCycles[gate]++;
    if (run.reworkCycles[gate] > this.cfg.maxReworkCycles) {
      throw new BlockedError(`${why} (rework limit of ${this.cfg.maxReworkCycles} cycles reached)`);
    }
  }

  private finalize(run: Run) {
    run.currentStage = null;
    run.state.next = null;
    run.status = run.deployment && !run.deployment.stoppedAt ? "deployed" : "deployed_simulated";
    this.event(run, "gate", run.status === "deployed" ? `Released. The app is live at ${run.deployment!.url}` : "Released (Simulated): no Docker, so nothing was really deployed.");
    run.finalSummary = summarize(run);
  }

  private async execute(run: Run, signal: AbortSignal): Promise<void> {
    run.status = "running";
    this.store.save(run);
    let task: Task | null = null;
    try {
      for (let guard = 0; guard < 60 && run.state.next; guard++) {
        if (signal.aborted) throw new AgentError("Cancelled", false);
        const stage: StageId = run.state.next;
        const userFb = run.state.sameStageFeedback;
        run.state.sameStageFeedback = undefined;
        if (stage === "pm") task = await this.runPm(run, signal, userFb);
        else if (stage === "engineer") task = await this.runEngineer(run, signal, userFb);
        else if (stage === "qa") task = await this.runQa(run, signal, userFb);
        else task = await this.runSre(run, signal, userFb);
      }
      if (run.state.next) throw new BlockedError("Pipeline exceeded its step limit.");
      this.finalize(run);
      this.store.save(run);
    } catch (err) {
      if (err instanceof Paused) return;
      const last = run.tasks[run.tasks.length - 1];
      if (last && last.status === "running") {
        last.status = "error";
        last.error = signal.aborted ? "Cancelled" : err instanceof Error ? err.message : String(err);
        last.finishedAt = now();
      }
      if (this.stopping) {
        run.status = "interrupted";
        this.event(run, "error", "Server stopped while this run was in progress. Press Resume to continue.");
      } else if (err instanceof BlockedError) {
        run.status = "blocked";
        this.event(run, "error", `BLOCKED: ${err.message}`);
      } else {
        run.status = "failed";
        this.event(run, "error", signal.aborted ? "Run cancelled." : `Run failed at ${run.state.next}: ${err instanceof Error ? err.message : String(err)}. You can resume it.`);
      }
      run.finalSummary = summarize(run);
      this.store.save(run);
    }
    void task;
  }

  // ---------------- stages ----------------

  private async runPm(run: Run, signal: AbortSignal, userFb?: string): Promise<Task> {
    const fb = userFb ?? run.state.pmFeedback;
    const task = this.newTask(run, "pm", fb ? "Rework: feedback" : "Groom the raw idea");
    const out = await this.call(run, task, "pm", { pmSpec: run.state.pmSpec, feedback: fb }, signal);
    task.output = out;
    run.state.pmSpec = out.artifactMarkdown;
    const failed = failedChecks(out.gateChecklist);
    if (!out.gatePassed || failed.length) {
      this.reject(run, task, `PM gate failed: ${failed.join("; ") || "gatePassed=false"}. Regrooming.`);
      this.bump(run, "pm", "PM gate keeps failing");
      run.state.pmFeedback = `Your exit gate failed on: ${failed.join("; ") || "gatePassed=false"}. Every requirement needs a measurable acceptance criterion.`;
      return task;
    }
    run.state.pmFeedback = undefined;
    this.event(run, "gate", `PM gate passed: ${out.requirementCount} requirements, ${out.acceptanceCriteriaCount} acceptance criteria.`);
    this.finishStage(run, task, "engineer");
    return task;
  }

  private async runEngineer(run: Run, signal: AbortSignal, userFb?: string): Promise<Task> {
    const fb = [userFb, run.state.engFeedback].filter(Boolean).join("\n\n") || undefined;
    const task = this.newTask(run, "engineer", fb ? "Rework: fix findings" : "Build the app");
    const ws = this.workspace(run.id);
    const files = await ws.readAll({ excludePrefix: "qa_tests/" });
    const out = await this.call(run, task, "engineer", { pmSpec: run.state.pmSpec, engineerArtifact: run.state.engineerArtifact, files, feedback: fb }, signal);
    task.output = out;
    run.state.engineerArtifact = out.artifactMarkdown;

    const problems: string[] = [];
    try {
      const written = await ws.apply(out.files, out.deletePaths);
      task.exec.push({ label: "Write files", command: `${written.length} file(s) written, ${out.deletePaths.length} deleted`, exitCode: 0, durationMs: 0, output: written.join("\n"), passed: true });
      problems.push(...(await ws.checkContract(this.cfg.allowedDeps)));
    } catch (err) {
      if (!(err instanceof WorkspaceError)) throw err;
      problems.push(err.message);
    }
    const failed = failedChecks(out.gateChecklist);
    if (problems.length || !out.gatePassed || failed.length) {
      const why = [...problems, ...failed].join("; ") || "gatePassed=false";
      this.reject(run, task, `Engineer gate failed: ${why}. Reworking.`);
      this.bump(run, "qa", "Engineer gate keeps failing");
      run.state.engFeedback = `Your exit gate failed: ${why}. Fix this and follow the app contract.`;
      return task;
    }
    run.state.engFeedback = undefined;
    this.event(run, "gate", `Engineer gate passed: ${out.files.length} file(s) written, ${out.acceptanceCriteriaCoverage.length} acceptance criteria mapped.`);
    this.finishStage(run, task, "qa");
    return task;
  }

  /** Builds the image and runs the Engineer's and QA's tests in it. */
  private async runTests(run: Run, task: Task, tag: string, signal: AbortSignal, hasQaTests: boolean): Promise<{ results: ExecResult[]; built: boolean }> {
    const ws = this.workspace(run.id);
    await ws.prepareBuild();
    const build = await this.exec(run, task, this.sandbox.build(ws.dir, tag, signal));
    if (!build.passed) return { results: [build], built: false };
    const results = [await this.exec(run, task, this.sandbox.test(tag, "Engineer tests (npm test)", "npm test 2>&1", signal))];
    if (hasQaTests) results.push(await this.exec(run, task, this.sandbox.test(tag, "QA tests (node --test qa_tests/)", "node --test qa_tests/ 2>&1", signal)));
    return { results, built: true };
  }

  private async runQa(run: Run, signal: AbortSignal, userFb?: string): Promise<Task> {
    const task = this.newTask(run, "qa", "Write tests and validate");
    const ws = this.workspace(run.id);
    const files = await ws.readAll({ excludePrefix: "qa_tests/" });
    const out: QaOutput = await this.call(run, task, "qa", { pmSpec: run.state.pmSpec, engineerArtifact: run.state.engineerArtifact, files, feedback: userFb }, signal);
    task.output = out;

    // QA's tests replace the previous round's tests.
    await rm(path.join(ws.dir, "qa_tests"), { recursive: true, force: true });
    let qaFileError: string | null = null;
    try {
      await ws.apply(out.testFiles, [], { prefix: "qa_tests/" });
    } catch (err) {
      if (!(err instanceof WorkspaceError)) throw err;
      qaFileError = err.message;
    }

    let defects: Finding[] = out.findings.filter((f) => f.severity === "Blocker" || f.severity === "Major");
    let testSummary = "";
    if (this.executionOn && !qaFileError) {
      const tag = `wo-app-${run.id.slice(0, 8)}:qa${task.attempt}`;
      let { results, built } = await this.runTests(run, task, tag, signal, out.testFiles.length > 0);
      if (!built) {
        defects.push({ severity: "Blocker", title: "The app does not build", reproductionSteps: `docker build failed:\n${tail(results[0].output, 3000)}`, requiredFix: "Fix package.json / dependencies so `npm install` succeeds." });
      } else if (results.some((r) => !r.passed)) {
        // A test can fail because of the product or because QA's own test is wrong: triage once.
        const triage = await this.call(run, task, "qa_triage", { pmSpec: run.state.pmSpec, files: await ws.readAll(), testResults: formatResults(results) }, signal);
        this.event(run, "info", `QA triage: ${triage.summary}`);
        if (triage.fixedTestFiles.length) {
          try {
            await ws.apply(triage.fixedTestFiles, [], { prefix: "qa_tests/" });
            ({ results, built } = await this.runTests(run, task, tag, signal, true));
          } catch (err) {
            if (!(err instanceof WorkspaceError)) throw err;
          }
        }
        if (results.some((r) => !r.passed)) {
          defects.push(...triage.productDefects);
          if (!triage.productDefects.length) {
            defects.push({ severity: "Major", title: "Tests fail", reproductionSteps: tail(formatResults(results.filter((r) => !r.passed)), 3000), requiredFix: "Make the failing tests pass." });
          }
        }
      }
      run.state.imageTag = built ? tag : undefined;
      testSummary = formatResults(results);
    } else if (qaFileError) {
      defects = [{ severity: "Major", title: "QA test files rejected", reproductionSteps: qaFileError, requiredFix: "QA must rewrite its tests (orchestrator issue, not the Engineer's)." }];
    }

    run.state.qaReport = `${out.artifactMarkdown}\n\n## Real test results\n${testSummary || "[Simulated] Code execution is off."}`;
    const execNote = this.executionOn ? "" : " [Simulated: no code was executed]";
    if (qaFileError) {
      this.reject(run, task, `QA's own test files were invalid (${qaFileError}). QA retries.`);
      this.bump(run, "qa", "QA cannot produce valid tests");
      run.state.sameStageFeedback = `Your test files were rejected: ${qaFileError}`;
      return task;
    }
    if (out.verdict === "REJECT" || defects.length) {
      this.reject(run, task, `QA REJECT${execNote}: ${defects.length} Blocker/Major issue(s). Returning to Engineer.`);
      this.bump(run, "qa", `QA still rejects: ${defects.map((f) => f.title).join("; ")}`);
      run.state.engFeedback = formatQaFeedback(defects, testSummary);
      run.state.next = "engineer";
      return task;
    }
    this.event(run, "gate", `QA PASS${execNote}: ${this.executionOn ? "all real tests passed" : "code review only"}, ${out.findings.length} minor finding(s).`);
    this.finishStage(run, task, "sre");
    return task;
  }

  private async runSre(run: Run, signal: AbortSignal, userFb?: string): Promise<Task> {
    const task = this.newTask(run, "sre", "Plan and deploy");
    const ws = this.workspace(run.id);
    const out: SreOutput = await this.call(
      run,
      task,
      "sre",
      { pmSpec: run.state.pmSpec, engineerArtifact: run.state.engineerArtifact, qaReport: run.state.qaReport, files: await ws.readAll(), feedback: userFb },
      signal,
    );
    task.output = out;

    const sendBack = (to: "engineer" | "pm", why: string, fb: string) => {
      this.reject(run, task, `SRE BLOCKED: ${why}. Returning to ${to === "pm" ? "PM" : "Engineer"}.`);
      this.bump(run, "sre", `SRE still blocks: ${why}`);
      if (to === "pm") run.state.pmFeedback = fb;
      else run.state.engFeedback = fb;
      run.state.next = to;
    };

    if (out.releaseStatus !== "READY_TO_DEPLOY") {
      const fb = formatSreFeedback(out);
      sendBack(out.releaseStatus === "BLOCKED_RETURN_TO_PM" ? "pm" : "engineer", `${out.findings.length} risk(s)`, fb);
      return task;
    }
    const failed = failedChecks(out.gateChecklist);
    if (!out.gatePassed || failed.length) {
      sendBack("engineer", `gate failed (${failed.join("; ")})`, `SRE exit gate failed on: ${failed.join("; ")}.`);
      return task;
    }

    if (this.executionOn && run.state.imageTag) {
      // Blue/green: start the new container next to the old one; only swap if it is healthy.
      const { result, deployment } = await this.sandbox.deploy(run.id, run.state.imageTag, task.attempt);
      task.exec.push(result);
      this.store.save(run);
      if (!deployment) {
        sendBack("engineer", "the new container failed its health check (previous version left running)", `Deployment failed. Fix the app so it starts and GET /healthz returns 200.\n${tail(result.output, 3000)}`);
        return task;
      }
      const smoke = await this.sandbox.smoke(deployment, out.smokeChecks);
      task.exec.push(...smoke);
      const bad = smoke.filter((s) => !s.passed);
      if (bad.length) {
        await this.sandbox.stop(deployment.containerName);
        task.exec.push({ label: "Rollback", command: `docker rm -f ${deployment.containerName}`, exitCode: 0, durationMs: 0, output: "New container removed. The previous deployment (if any) keeps serving.", passed: true });
        sendBack("engineer", `${bad.length} smoke check(s) failed on the live container (rolled back)`, `Smoke checks failed on the deployed app:\n${formatResults(bad)}`);
        return task;
      }
      const previous = run.deployment;
      run.deployment = deployment;
      if (previous && !previous.stoppedAt) {
        await this.sandbox.stop(previous.containerName);
        previous.stoppedAt = now();
      }
      this.event(run, "gate", `Deployed: container ${deployment.containerName} is healthy and passed ${smoke.length} smoke check(s) at ${deployment.url}.`);
    } else if (this.executionOn) {
      throw new BlockedError("No built image to deploy (QA did not build one).");
    }
    this.finishStage(run, task, null);
    return task;
  }
}

export class UserError extends Error {}

const label = (s: StageId) => ({ pm: "PM", engineer: "Engineer", qa: "QA", sre: "SRE" })[s];

function tail(s: string, n: number) {
  return s.length > n ? `...${s.slice(-n)}` : s;
}

function failedChecks(checks: GateCheck[]): string[] {
  return checks.filter((c) => c.status === "fail").map((c) => `${c.item} (${c.note})`);
}

export function formatResults(results: ExecResult[]): string {
  return results
    .map((r) => `### ${r.label}: ${r.passed ? "PASSED" : r.exitCode === null ? "DID NOT FINISH" : `FAILED (exit ${r.exitCode})`}\n$ ${r.command}\n${tail(r.output, 4000)}`)
    .join("\n\n");
}

function formatQaFeedback(defects: Finding[], testSummary: string): string {
  return [
    "QA verdict: REJECT. Fix every Blocker and Major finding:",
    ...defects.map((f, i) => `${i + 1}. [${f.severity}] ${f.title}\n   Reproduction: ${f.reproductionSteps}\n   Required fix: ${f.requiredFix}`),
    testSummary ? `\nReal test output:\n${tail(testSummary, 6000)}` : "",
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
    awaiting_approval: "Waiting for approval",
    deployed: "DEPLOYED",
    deployed_simulated: "DEPLOYED (Simulated)",
    blocked: "BLOCKED",
    failed: "FAILED",
    interrupted: "INTERRUPTED",
  };
  const lines = [
    `Release status: ${status[run.status]}${run.deployment && !run.deployment.stoppedAt ? ` at ${run.deployment.url}` : ""}.`,
    `Stage attempts: PM ${count("pm")}, Engineer ${count("engineer")}, QA ${count("qa")}, SRE ${count("sre")}.`,
    `Rework cycles: QA gate ${run.reworkCycles.qa}, SRE gate ${run.reworkCycles.sre}, PM gate ${run.reworkCycles.pm}.`,
    `Cost: $${run.costUsd.toFixed(2)} of a $${run.budgetUsd.toFixed(2)} budget.`,
  ];
  const tests = run.tasks.flatMap((t) => t.exec).filter((e) => /tests|Smoke|Deploy/.test(e.label));
  if (tests.length) lines.push(`Real executions: ${tests.filter((e) => e.passed).length} passed, ${tests.filter((e) => !e.passed).length} failed.`);
  if (run.mode === "mock") lines.push("Agent outputs are [Simulated] (offline mock agents).");
  if (run.execution === "off") lines.push("Code was not executed (no Docker): test results and deployment are [Simulated].");
  return lines.join(" ");
}
