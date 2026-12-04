import type { HandoffPacket, Role, Run, Task } from "./types.js";

const HEADINGS: Record<Role, string> = {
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
  const meta = [t.simulated ? "[Simulated]" : t.model, t.costUsd ? `$${t.costUsd.toFixed(3)}` : null, `${t.steps.filter((s) => s.kind === "tool").length} tool calls`, t.userNote].filter(Boolean).join(" · ");
  const head = `### ${t.mode === "prep" ? "Prep (in parallel with the Engineer)" : `Attempt ${t.attempt}`}: ${t.status.toUpperCase()}\n_Supervisor: ${t.reason}_\n_${meta}_`;
  const steps = t.steps.length
    ? `<details><summary>Agent steps (${t.steps.length})</summary>\n\n${t.steps.map((s) => `- ${s.ok ? "" : "⛔ "}[${s.kind}] ${s.detail.replace(/\n/g, " ")}`).join("\n")}\n\n</details>`
    : "";
  const exec = t.exec.length ? `**Real execution**\n${t.exec.map((e) => `- ${e.passed ? "✅" : "❌"} ${e.label} (${(e.durationMs / 1000).toFixed(1)} s)`).join("\n")}` : "";
  if (!t.output) return [head, `Error: ${t.error ?? "no output"}`, exec, steps].filter(Boolean).join("\n\n");
  const o = t.output;
  const extra: string[] = [];
  if (o.verdict) extra.push(`**Gate Verdict:** ${o.verdict === "PASS" ? "PASS" : "REJECT (Return to Engineer)"}`);
  if (o.releaseStatus) extra.push(`**Final Release Status:** ${o.releaseStatus === "READY_TO_DEPLOY" ? "DEPLOYED / READY FOR DEPLOY" : `BLOCKED (${o.releaseStatus.replace("BLOCKED_", "").replace(/_/g, " ")})`}`);
  if (o.findings?.length) extra.push(`**Findings**\n${o.findings.map((f) => `- **${f.severity}**: ${f.title}`).join("\n")}`);
  const gate = o.gateChecklist.map((c) => `- [${c.status}] ${c.item}: ${c.note}`).join("\n");
  return [head, o.artifactMarkdown, exec, `**Exit gate**\n${gate}`, ...extra, handoffMd(o.handoff), steps].filter(Boolean).join("\n\n");
}

/**
 * Renders a run in the required output format: four stage headings with rework
 * loops inline in the order they happened, then a Final Summary. Supervisor
 * decisions and agent messages follow.
 */
export function runToMarkdown(run: Run): string {
  const m = run.models;
  const out: string[] = [
    `# Delivery run: ${run.idea.split("\n")[0].slice(0, 100)}`,
    `Run ${run.id} · models: supervisor ${m.supervisor}, PM ${m.pm}, Engineer ${m.engineer}, QA ${m.qa}, SRE ${m.sre} · execution: ${run.execution === "docker" ? "real (Docker)" : "off"} · cost $${run.costUsd.toFixed(2)} / $${run.budgetUsd.toFixed(2)}`,
  ];
  let last: Role | null = null;
  for (const t of run.tasks) {
    if (t.stage !== last) {
      const loop = run.tasks.slice(0, run.tasks.indexOf(t)).some((x) => x.stage === t.stage && x.mode === "main" && t.mode === "main");
      out.push(loop ? `${HEADINGS[t.stage]} (rework loop)` : HEADINGS[t.stage]);
      last = t.stage;
    }
    out.push(taskMd(t));
  }
  out.push("## Final Summary", run.finalSummary ?? "Run still in progress.");
  if (run.deployment) out.push(`Deployment: ${run.deployment.containerName} at ${run.deployment.url}${run.deployment.stoppedAt ? ` (stopped ${run.deployment.stoppedAt})` : ""}`);
  if (run.decisions.length) out.push("### Supervisor decisions", run.decisions.map((d) => `- ${d.at.slice(11, 19)} ${d.allowed ? "✅" : "⛔ refused"} ${d.action}: ${d.detail.replace(/\n/g, " ")}${d.reason ? ` (${d.reason})` : ""}`).join("\n"));
  if (run.messages.length) out.push("### Agent messages", run.messages.map((x) => `- ${x.at.slice(11, 19)} **${x.from} → ${x.to}:** ${x.text.replace(/\n/g, " ")}`).join("\n"));
  if (run.blackboard.notes.length) out.push("### Blackboard notes", run.blackboard.notes.map((n) => `- **${n.from}:** ${n.text}`).join("\n"));
  out.push("### Timeline", run.events.map((e) => `- ${e.at} [${e.kind}] ${e.message}`).join("\n"));
  return out.join("\n\n") + "\n";
}
