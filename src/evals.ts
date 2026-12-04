import type { Role, Run } from "./types.js";
import type { JudgeResult } from "./judge.js";

// Eval metrics. Operational numbers come straight from the run record (gates,
// real test and deploy results, cost, time). Functional quality comes from the
// judge, which checks hidden acceptance criteria against the deployed app with
// evidence that code verifies.

export interface Probe {
  name: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  jsonBody?: string;
  asAdmin?: boolean;
  expectStatus: number;
  expectBodyContains?: string;
}

export interface EvalCase {
  id: string;
  split: "dev" | "heldout" | "adversarial";
  expect: "release" | "either";
  idea: string;
  budgetUsd?: number;
  criteria: { id: string; text: string }[];
  probes: Probe[];
}

export interface ProbeResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface StageMetrics {
  attempts: number;
  firstTryPass: boolean | null; // null = stage never ran
  errors: number;
  costUsd: number;
  durationS: number;
  toolCalls: number;
}

export interface RunMetrics {
  status: Run["status"];
  released: boolean;
  reallyDeployed: boolean;
  probesPassed: number;
  probesTotal: number;
  criteriaPassed: number;
  criteriaFailed: number;
  criteriaUnclear: number;
  criteriaTotal: number;
  criteriaPassRate: number | null; // null when there is no judge result
  rubric: { spec: number; tests: number; code: number; security: number } | null;
  finalTestsGreen: boolean;
  qaTestFiles: number;
  reworkCycles: { qa: number; sre: number; pm: number };
  stages: Record<Role, StageMetrics>;
  toolRefusals: number;
  supervisorRefusals: number;
  messages: number;
  handoffsComplete: boolean;
  costUsd: number; // the team's spend (judge excluded)
  judgeCostUsd: number;
  durationS: number;
}

const secs = (a?: string | null, b?: string | null) => (a && b ? Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000) : 0);

export function metricsFor(run: Run, probes: ProbeResult[], qaTestFiles: number, judge: JudgeResult | null): RunMetrics {
  const main = run.tasks.filter((t) => t.mode === "main");
  const lastQa = [...main].reverse().find((t) => t.stage === "qa");
  const lastQaRun = lastQa ? [...lastQa.exec].reverse().find((e) => e.label.startsWith("QA tests")) : undefined;
  const steps = run.tasks.flatMap((t) => t.steps);
  const finished = main.filter((t) => t.output);
  const stages = {} as Record<Role, StageMetrics>;
  for (const role of ["pm", "engineer", "qa", "sre"] as Role[]) {
    const ts = run.tasks.filter((t) => t.stage === role);
    const firstMain = ts.find((t) => t.mode === "main");
    stages[role] = {
      attempts: ts.filter((t) => t.mode === "main").length,
      firstTryPass: firstMain ? firstMain.status === "passed" || firstMain.status === "awaiting_approval" : null,
      errors: ts.filter((t) => t.status === "error").length,
      costUsd: Math.round(ts.reduce((a, t) => a + t.costUsd, 0) * 10000) / 10000,
      durationS: Math.round(ts.reduce((a, t) => a + secs(t.startedAt, t.finishedAt), 0)),
      toolCalls: ts.reduce((a, t) => a + t.steps.filter((s) => s.kind === "tool").length, 0),
    };
  }
  const crit = judge?.criteria ?? [];
  const passed = crit.filter((c) => c.verdict === "pass").length;
  const ends = run.tasks.map((t) => t.finishedAt ?? t.startedAt).filter(Boolean) as string[];
  return {
    status: run.status,
    released: run.status === "deployed" || run.status === "deployed_simulated",
    reallyDeployed: run.status === "deployed",
    probesPassed: probes.filter((p) => p.passed).length,
    probesTotal: probes.length,
    criteriaPassed: passed,
    criteriaFailed: crit.filter((c) => c.verdict === "fail").length,
    criteriaUnclear: crit.filter((c) => c.verdict === "unclear").length,
    criteriaTotal: crit.length,
    criteriaPassRate: judge && crit.length ? passed / crit.length : null,
    rubric: judge?.rubric ? { spec: judge.rubric.spec, tests: judge.rubric.tests, code: judge.rubric.code, security: judge.rubric.security } : null,
    finalTestsGreen: lastQa?.output?.verdict === "PASS" && (run.execution === "off" || Boolean(lastQaRun?.passed)),
    qaTestFiles,
    reworkCycles: { ...run.reworkCycles },
    stages,
    toolRefusals: steps.filter((s) => s.kind === "tool" && !s.ok).length,
    supervisorRefusals: run.decisions.filter((d) => !d.allowed).length,
    messages: run.messages.length,
    handoffsComplete: finished.length > 0 && finished.every((t) => Boolean(t.output!.handoff.stageCompleted.trim() && t.output!.handoff.nextOwnerRequiredAction.trim())),
    costUsd: run.costUsd,
    judgeCostUsd: judge?.costUsd ?? 0,
    durationS: Math.round(secs(run.createdAt, ends.sort().at(-1) ?? run.updatedAt)),
  };
}

export interface Stat {
  n: number;
  mean: number;
  sd: number;
  min: number;
  max: number;
}

export function stat(xs: number[]): Stat {
  if (!xs.length) return { n: 0, mean: NaN, sd: NaN, min: NaN, max: NaN };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = xs.length > 1 ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1)) : 0;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return { n: xs.length, mean: r(mean), sd: r(sd), min: r(Math.min(...xs)), max: r(Math.max(...xs)) };
}

export interface CaseSummary {
  case: string;
  split: EvalCase["split"];
  repeats: number;
  releaseRate: number; // share of repeats that released
  passAtK: boolean; // released in at least one repeat
  criteriaPassRate: Stat; // over repeats that have a judge result
  costUsd: Stat;
  durationS: Stat;
  reworkCycles: Stat;
  firstTryPass: Record<Role, number | null>; // share of repeats where the stage passed first time
  rubric: { spec: Stat; tests: Stat; code: Stat; security: Stat } | null;
}

export function summarizeCase(c: EvalCase, runs: RunMetrics[]): CaseSummary {
  const judged = runs.filter((m) => m.criteriaPassRate !== null);
  const rub = runs.map((m) => m.rubric).filter(Boolean) as NonNullable<RunMetrics["rubric"]>[];
  const share = (xs: (boolean | null)[]) => {
    const ran = xs.filter((x) => x !== null) as boolean[];
    return ran.length ? Math.round((ran.filter(Boolean).length / ran.length) * 1000) / 1000 : null;
  };
  return {
    case: c.id,
    split: c.split,
    repeats: runs.length,
    releaseRate: Math.round((runs.filter((m) => m.released).length / runs.length) * 1000) / 1000,
    passAtK: runs.some((m) => m.released),
    criteriaPassRate: stat(judged.map((m) => m.criteriaPassRate!)),
    costUsd: stat(runs.map((m) => m.costUsd)),
    durationS: stat(runs.map((m) => m.durationS)),
    reworkCycles: stat(runs.map((m) => m.reworkCycles.qa + m.reworkCycles.sre + m.reworkCycles.pm)),
    firstTryPass: {
      pm: share(runs.map((m) => m.stages.pm.firstTryPass)),
      engineer: share(runs.map((m) => m.stages.engineer.firstTryPass)),
      qa: share(runs.map((m) => m.stages.qa.firstTryPass)),
      sre: share(runs.map((m) => m.stages.sre.firstTryPass)),
    },
    rubric: rub.length
      ? { spec: stat(rub.map((r) => r.spec)), tests: stat(rub.map((r) => r.tests)), code: stat(rub.map((r) => r.code)), security: stat(rub.map((r) => r.security)) }
      : null,
  };
}

export interface Regression {
  case: string;
  metric: string;
  baseline: number;
  current: number;
}

/**
 * Compares against an earlier eval result. A regression is a drop in release rate
 * or mean hidden-criteria pass rate larger than `tolerance` (absolute, 0-1), or a
 * mean cost increase larger than `costTolerance` (relative).
 */
export function compareToBaseline(current: CaseSummary[], baseline: CaseSummary[], tolerance = 0.1, costTolerance = 0.5): Regression[] {
  const out: Regression[] = [];
  for (const c of current) {
    const b = baseline.find((x) => x.case === c.case);
    if (!b) continue;
    if (b.releaseRate - c.releaseRate > tolerance) out.push({ case: c.case, metric: "releaseRate", baseline: b.releaseRate, current: c.releaseRate });
    if (b.criteriaPassRate.n && c.criteriaPassRate.n && b.criteriaPassRate.mean - c.criteriaPassRate.mean > tolerance) {
      out.push({ case: c.case, metric: "criteriaPassRate", baseline: b.criteriaPassRate.mean, current: c.criteriaPassRate.mean });
    }
    if (b.costUsd.mean > 0 && c.costUsd.mean > b.costUsd.mean * (1 + costTolerance)) out.push({ case: c.case, metric: "costUsd", baseline: b.costUsd.mean, current: c.costUsd.mean });
  }
  return out;
}
