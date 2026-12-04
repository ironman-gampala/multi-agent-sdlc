import type { StageContext } from "./prompts.js";
import type { StageId, StageOutputMap, PmOutput, EngineerOutput, QaOutput, SreOutput } from "./schemas.js";

// Offline stand-ins for the four agents, used when no API key is configured
// and in tests. They exercise the full pipeline, including one QA rework loop,
// and every artifact says plainly that it is simulated.

const BANNER = "> **[Simulated]** This artifact was produced by the offline mock agent, not by Claude. Set ANTHROPIC_API_KEY to run real agents.\n\n";

function short(idea: string): string {
  const one = idea.replace(/\s+/g, " ").trim();
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}

function pm(ctx: StageContext): PmOutput {
  const idea = short(ctx.idea);
  return {
    artifactMarkdown:
      BANNER +
      `# Spec: ${idea}\n\n## Problem\nUsers need: ${idea}.\n\n## Scope\n- In: core flow (R1), input validation (R2), audit of changes (R3)\n- Out: payments, multi-tenant admin, localisation\n\n## Requirements and acceptance criteria\n- **R1** core flow. **AC1** Given a valid request, When the user submits it, Then it is stored and a 201 is returned.\n- **R2** validation. **AC2** Given an invalid request, When submitted, Then a 400 with field errors is returned.\n- **R3** audit. **AC3** Given any change, When it is saved, Then an audit record with actor and timestamp exists.\n\n## Non-functional\n- p95 latency < 300 ms [Assumed]\n- 99.9% availability [Assumed]\n- No PII in logs\n`,
    gateChecklist: [
      { item: "R1 maps to AC1", status: "pass", note: "AC1 covers R1" },
      { item: "R2 maps to AC2", status: "pass", note: "AC2 covers R2" },
      { item: "R3 maps to AC3", status: "pass", note: "AC3 covers R3" },
    ],
    gatePassed: true,
    handoff: {
      stageCompleted: "Stage 1: Product Manager (Grooming)",
      keyArtifactsDecisions: ["Spec with R1-R3 and AC1-AC3", "Payments are out of scope for the MVP"],
      assumptionsConstraints: ["[Assumed] p95 < 300 ms and 99.9% availability"],
      openRisksEdgeCases: ["Concurrent edits to the same record"],
      nextOwnerRequiredAction: "Engineer: design and implement R1-R3 against AC1-AC3",
    },
    requirementCount: 3,
    acceptanceCriteriaCount: 3,
  };
}

function engineer(ctx: StageContext): EngineerOutput {
  const fixed = ctx.attempt > 1;
  return {
    artifactMarkdown:
      BANNER +
      `# Implementation (attempt ${ctx.attempt})\n\n## Design\nREST API + Postgres, one table plus an audit table.\n\n\`\`\`ts\napp.post("/items", validate(ItemSchema), async (req, res) => {\n  const item = await db.tx(async (t) => {\n    const row = await t.insert("items", req.body${fixed ? ", { idempotencyKey: req.header(\"Idempotency-Key\") }" : ""});\n    await t.insert("audit", { actor: req.user.id, action: "create", at: new Date() });\n    return row;\n  });\n  res.status(201).json(item);\n});\n\`\`\`\n\n${fixed ? "## Rework\nFixed QA finding: POST /items now honours Idempotency-Key, so a retried request does not create a duplicate.\n\n" : ""}## AC coverage\n| AC | Path |\n|---|---|\n| AC1 | POST /items handler |\n| AC2 | validate(ItemSchema) middleware |\n| AC3 | audit insert in the same transaction |\n`,
    gateChecklist: [
      { item: "AC1 has an implementation path", status: "pass", note: "POST /items" },
      { item: "AC2 has an implementation path", status: "pass", note: "validation middleware" },
      { item: "AC3 has an implementation path", status: "pass", note: "audit row in same transaction" },
      { item: "Edge cases listed", status: "pass", note: fixed ? "Retries handled by Idempotency-Key" : "Concurrent edits: last write wins (documented)" },
    ],
    gatePassed: true,
    handoff: {
      stageCompleted: `Stage 2: Engineer (Implementation), attempt ${ctx.attempt}`,
      keyArtifactsDecisions: ["REST API + Postgres", "Audit row written in the same transaction"],
      assumptionsConstraints: ["[Assumed] Postgres is available"],
      openRisksEdgeCases: fixed ? ["Concurrent edits: last write wins"] : ["Client retries", "Concurrent edits: last write wins"],
      nextOwnerRequiredAction: "QA: verify AC1-AC3 including failure and retry cases",
    },
    acceptanceCriteriaCoverage: [
      { criterionId: "AC1", implementationPath: "POST /items handler" },
      { criterionId: "AC2", implementationPath: "validate(ItemSchema)" },
      { criterionId: "AC3", implementationPath: "audit insert in transaction" },
    ],
  };
}

function qa(ctx: StageContext): QaOutput {
  // The first review finds a real gap (no idempotency on retries) to show the rework loop.
  const fixed = /Idempotency-Key/.test(ctx.engineerArtifact ?? "");
  const findings: QaOutput["findings"] = fixed
    ? [{ severity: "Minor", title: "Concurrent edits use last-write-wins", reproductionSteps: "Edit the same item from two sessions.", requiredFix: "Optional: add optimistic locking later." }]
    : [{ severity: "Major", title: "Retried POST creates duplicate items", reproductionSteps: "1. POST /items with a valid body. 2. Simulate a client timeout and resend the same request. 3. Two items exist.", requiredFix: "Accept an Idempotency-Key header and return the original item on a repeat." }];
  return {
    artifactMarkdown:
      BANNER +
      `# QA report\n\n## Test cases\n| Case | AC | Type | Result |\n|---|---|---|---|\n| Valid create returns 201 | AC1 | happy | [Simulated] pass |\n| Missing field returns 400 | AC2 | invalid | [Simulated] pass |\n| Audit row written | AC3 | happy | [Simulated] pass |\n| Retried create | AC1 | edge | [Simulated] ${fixed ? "pass" : "FAIL"} |\n\n## Findings\n${findings.map((f) => `- **${f.severity}**: ${f.title}`).join("\n")}\n\n## Verdict\n${fixed ? "PASS" : "REJECT (Return to Engineer)"}\n`,
    gateChecklist: [
      { item: "Zero unresolved Blocker or Major issues", status: fixed ? "pass" : "fail", note: fixed ? "Only one Minor remains" : "1 Major open" },
      { item: "Test results executed", status: "simulated", note: "Static review by the mock agent" },
    ],
    gatePassed: fixed,
    handoff: {
      stageCompleted: "Stage 3: QA (Validation)",
      keyArtifactsDecisions: [`Verdict: ${fixed ? "PASS" : "REJECT"}`],
      assumptionsConstraints: ["[Simulated] All results come from static review"],
      openRisksEdgeCases: findings.map((f) => `${f.severity}: ${f.title}`),
      nextOwnerRequiredAction: fixed ? "SRE: prepare rollout" : "Engineer: fix the Major finding",
    },
    verdict: fixed ? "PASS" : "REJECT",
    findings,
  };
}

function sre(): SreOutput {
  return {
    artifactMarkdown:
      BANNER +
      `# Release plan\n\n## Rollout\nFeature flag, canary 5% -> 25% -> 100% with 30 min soak per step.\n\n## Observability\n- SLI: p95 latency, 5xx rate, duplicate-create rate\n- Alert: 5xx > 1% for 5 min; p95 > 300 ms for 10 min\n- Logs: JSON with request_id, route, status, latency_ms (no PII)\n\n## Rollback\n1. Turn the flag off. 2. If a migration ran, apply the down migration. 3. Confirm 5xx back to baseline.\n\n## Status\nDEPLOYED (Simulated)\n`,
    gateChecklist: [
      { item: "Rollout defined", status: "pass", note: "Canary via flag" },
      { item: "Alerts defined", status: "pass", note: "5xx and latency" },
      { item: "Rollback verified against failure modes", status: "simulated", note: "Walked through, not executed" },
    ],
    gatePassed: true,
    handoff: {
      stageCompleted: "Stage 4: SRE (Deployment)",
      keyArtifactsDecisions: ["Canary rollout behind a flag", "DEPLOYED (Simulated)"],
      assumptionsConstraints: ["[Simulated] No real environment was touched"],
      openRisksEdgeCases: ["Optimistic locking deferred"],
      nextOwnerRequiredAction: "Human: approve a real deployment",
    },
    releaseStatus: "DEPLOYED_SIMULATED",
    findings: [],
  };
}

export function mockOutput<S extends StageId>(stage: S, ctx: StageContext): StageOutputMap[S] {
  const out = stage === "pm" ? pm(ctx) : stage === "engineer" ? engineer(ctx) : stage === "qa" ? qa(ctx) : sre();
  return out as StageOutputMap[S];
}
