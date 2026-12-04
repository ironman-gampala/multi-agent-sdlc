import type { Run, StageId, Task } from "./types.js";
import type { HandoffPacket, QaOutput, SreOutput } from "./agents/schemas.js";

const HEADINGS: Record<StageId, string> = {
  pm: "## 1. Product Manager",
  engineer: "## 2. Engineer",
  qa: "## 3. QA",
  sre: "## 4. SRE",
};

function handoffMd(h: HandoffPacket): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `  - ${x}`).join("\n") : "  - None");
  return [
    "**Handoff Packet**",
    `- **Stage Completed:** ${h.stageCompleted}`,
    `- **Key Artifacts / Decisions:**\n${list(h.keyArtifactsDecisions)}`,
    `- **Assumptions & Constraints:**\n${list(h.assumptionsConstraints)}`,
    `- **Open Risks or Edge Cases:**\n${list(h.openRisksEdgeCases)}`,
    `- **Next Owner & Required Action:** ${h.nextOwnerRequiredAction}`,
  ].join("\n");
}

function taskMd(t: Task): string {
  const meta = [t.simulated ? "[Simulated]" : t.model, t.costUsd ? `$${t.costUsd.toFixed(3)}` : null, t.userNote].filter(Boolean).join(" · ");
  const head = `### Attempt ${t.attempt}: ${t.status.toUpperCase()}\n_${t.reason}${meta ? ` · ${meta}` : ""}_`;
  const exec = t.exec.length
    ? `**Real execution**\n${t.exec.map((e) => `- ${e.passed ? "✅" : "❌"} ${e.label} (${(e.durationMs / 1000).toFixed(1)} s)`).join("\n")}`
    : "";
  if (!t.output) return [head, `Error: ${t.error ?? "no output"}`, exec].filter(Boolean).join("\n\n");
  const o = t.output;
  const extra: string[] = [];
  if (t.stage === "qa") {
    const rejected = t.status === "rejected";
    extra.push(`**Gate Verdict:** ${rejected ? "REJECT (Return to Engineer)" : (o as QaOutput).verdict === "PASS" ? "PASS" : "REJECT (Return to Engineer)"}`);
  }
  if (t.stage === "sre") extra.push(`**Agent release status:** ${(o as SreOutput).releaseStatus}`);
  const gate = o.gateChecklist.map((c) => `- [${c.status}] ${c.item}: ${c.note}`).join("\n");
  return [head, o.artifactMarkdown, exec, `**Exit gate**\n${gate}`, ...extra, handoffMd(o.handoff)].filter(Boolean).join("\n\n");
}

/**
 * Renders a run in the pipeline's required output format: four stage headings
 * with rework loops shown inline in the order they happened, then a Final Summary.
 */
export function runToMarkdown(run: Run): string {
  const out: string[] = [
    `# Delivery run: ${run.idea.split("\n")[0].slice(0, 100)}`,
    `Run ${run.id} · agents: ${run.mode === "live" ? run.model : "simulated"} · execution: ${run.execution === "docker" ? "real (Docker)" : "off"} · cost $${run.costUsd.toFixed(2)} / $${run.budgetUsd.toFixed(2)}`,
  ];
  let last: StageId | null = null;
  for (const t of run.tasks) {
    if (t.stage !== last) {
      const loop = run.tasks.slice(0, run.tasks.indexOf(t)).some((x) => x.stage === t.stage);
      out.push(loop ? `${HEADINGS[t.stage]} (rework loop)` : HEADINGS[t.stage]);
      last = t.stage;
    }
    out.push(taskMd(t));
  }
  out.push("## Final Summary", run.finalSummary ?? "Run still in progress.");
  if (run.deployment) out.push(`Deployment: ${run.deployment.containerName} at ${run.deployment.url}${run.deployment.stoppedAt ? ` (stopped ${run.deployment.stoppedAt})` : ""}`);
  out.push("### Timeline", run.events.map((e) => `- ${e.at} [${e.kind}] ${e.message}`).join("\n"));
  return out.join("\n\n") + "\n";
}
