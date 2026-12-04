import { z } from "zod";

// Every check an agent reports is labelled honestly (rule 5: no silent defaults).
export const CheckStatus = z.enum(["pass", "fail", "assumed", "simulated"]);

export const GateCheck = z.object({
  item: z.string().describe("The exit-gate checklist item being checked"),
  status: CheckStatus,
  note: z.string().describe("Evidence for the status, or why it is assumed/simulated"),
});

export const HandoffPacket = z.object({
  stageCompleted: z.string(),
  keyArtifactsDecisions: z.array(z.string()),
  assumptionsConstraints: z.array(z.string()),
  openRisksEdgeCases: z.array(z.string()),
  nextOwnerRequiredAction: z.string(),
});

const Base = {
  artifactMarkdown: z
    .string()
    .describe("The full stage artifact in Markdown. This is what the next stage reads."),
  gateChecklist: z.array(GateCheck).describe("The stage's exit-gate checklist, item by item"),
  gatePassed: z.boolean().describe("True only if every gate item is pass, assumed or simulated"),
  handoff: HandoffPacket,
};

export const PmOutput = z.object({
  ...Base,
  requirementCount: z.number().int(),
  acceptanceCriteriaCount: z.number().int(),
});

export const EngineerOutput = z.object({
  ...Base,
  acceptanceCriteriaCoverage: z.array(
    z.object({
      criterionId: z.string(),
      implementationPath: z.string().describe("Where/how this criterion is implemented"),
    }),
  ),
});

export const Severity = z.enum(["Blocker", "Major", "Minor"]);

export const QaOutput = z.object({
  ...Base,
  verdict: z.enum(["PASS", "REJECT"]),
  findings: z.array(
    z.object({
      severity: Severity,
      title: z.string(),
      reproductionSteps: z.string(),
      requiredFix: z.string(),
    }),
  ),
});

export const SreOutput = z.object({
  ...Base,
  releaseStatus: z.enum([
    "DEPLOYED_SIMULATED",
    "READY_FOR_DEPLOY",
    "BLOCKED_RETURN_TO_ENGINEER",
    "BLOCKED_RETURN_TO_PM",
  ]),
  findings: z.array(
    z.object({
      category: z.enum(["reliability", "security", "observability", "rollout", "scope_sla"]),
      title: z.string(),
      requiredFix: z.string(),
    }),
  ),
});

export type PmOutput = z.infer<typeof PmOutput>;
export type EngineerOutput = z.infer<typeof EngineerOutput>;
export type QaOutput = z.infer<typeof QaOutput>;
export type SreOutput = z.infer<typeof SreOutput>;
export type HandoffPacket = z.infer<typeof HandoffPacket>;
export type GateCheck = z.infer<typeof GateCheck>;

export const STAGE_SCHEMAS = {
  pm: PmOutput,
  engineer: EngineerOutput,
  qa: QaOutput,
  sre: SreOutput,
} as const;

export type StageId = keyof typeof STAGE_SCHEMAS;
export type StageOutputMap = {
  pm: PmOutput;
  engineer: EngineerOutput;
  qa: QaOutput;
  sre: SreOutput;
};
