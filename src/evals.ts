import type { Run } from "./types.js";

// Scoring for eval runs. Every number comes from what actually happened in the
// run (gates, real test and deploy results, cost), never from a model's opinion.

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
  idea: string;
  budgetUsd?: number;
  probes: Probe[];
}

export interface ProbeResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface EvalMetrics {
  status: Run["status"];
  released: boolean;
  reallyDeployed: boolean;
  probesPassed: number;
  probesTotal: number;
  finalTestsGreen: boolean;
  qaTestFiles: number;
  reworkCycles: number;
  agentAttempts: number;
  agentErrors: number;
  toolCalls: number;
  toolRefusals: number;
  supervisorRefusals: number;
  messages: number;
  handoffsComplete: boolean;
  costUsd: number;
  budgetUsd: number;
  durationS: number;
}

export interface EvalScore {
  total: number; // 0-100
  parts: Record<string, number>;
}

export function metricsFor(run: Run, probes: ProbeResult[], qaTestFiles: number): EvalMetrics {
  const main = run.tasks.filter((t) => t.mode === "main");
  const lastQa = [...main].reverse().find((t) => t.stage === "qa");
  const lastQaRun = lastQa ? [...lastQa.exec].reverse().find((e) => e.label.startsWith("QA tests")) : undefined;
  const steps = run.tasks.flatMap((t) => t.steps);
  const finished = main.filter((t) => t.output);
  const started = Date.parse(run.createdAt);
  const ended = Math.max(...run.tasks.map((t) => Date.parse(t.finishedAt ?? t.startedAt ?? run.updatedAt)), Date.parse(run.updatedAt));
  return {
    status: run.status,
    released: run.status === "deployed" || run.status === "deployed_simulated",
    reallyDeployed: run.status === "deployed",
    probesPassed: probes.filter((p) => p.passed).length,
    probesTotal: probes.length,
    finalTestsGreen: lastQa?.output?.verdict === "PASS" && (run.execution === "off" || Boolean(lastQaRun?.passed)),
    qaTestFiles,
    reworkCycles: run.reworkCycles.qa + run.reworkCycles.sre + run.reworkCycles.pm,
    agentAttempts: main.length,
    agentErrors: run.tasks.filter((t) => t.status === "error").length,
    toolCalls: steps.filter((s) => s.kind === "tool").length,
    toolRefusals: steps.filter((s) => s.kind === "tool" && !s.ok).length,
    supervisorRefusals: run.decisions.filter((d) => !d.allowed).length,
    messages: run.messages.length,
    handoffsComplete:
      finished.length > 0 &&
      finished.every((t) => {
        const h = t.output!.handoff;
        return Boolean(h.stageCompleted.trim() && h.nextOwnerRequiredAction.trim() && Array.isArray(h.keyArtifactsDecisions));
      }),
    costUsd: run.costUsd,
    budgetUsd: run.budgetUsd,
    durationS: Math.round((ended - started) / 1000),
  };
}

/**
 * Weighted score out of 100:
 * release 35 (20 if only simulated), probes 20, final QA tests green 15,
 * rework efficiency 10, agent reliability 10, handoffs 5, cost 5.
 */
export function score(m: EvalMetrics, maxRework = 2): EvalScore {
  const parts: Record<string, number> = {
    release: m.reallyDeployed ? 35 : m.released ? 20 : 0,
    probes: m.probesTotal ? Math.round((20 * m.probesPassed) / m.probesTotal) : 0,
    tests: m.finalTestsGreen && m.qaTestFiles > 0 ? 15 : 0,
    rework: Math.max(0, Math.round(10 * (1 - m.reworkCycles / (3 * maxRework)))),
    reliability: Math.max(0, 10 - 3 * m.agentErrors - Math.min(4, m.toolRefusals)),
    handoffs: m.handoffsComplete ? 5 : 0,
    cost: m.budgetUsd > 0 ? Math.max(0, Math.round(5 * (1 - m.costUsd / m.budgetUsd))) : 0,
  };
  return { total: Object.values(parts).reduce((a, b) => a + b, 0), parts };
}
