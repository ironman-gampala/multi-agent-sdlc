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

export const SourceFile = z.object({
  path: z.string().describe("Relative path inside the project, for example src/server.js"),
  content: z.string().describe("The complete file content"),
});

const Base = {
  artifactMarkdown: z.string().describe("The stage artifact in Markdown. This is what the next stage reads."),
  gateChecklist: z.array(GateCheck).describe("The stage's exit-gate checklist, item by item"),
  gatePassed: z.boolean().describe("True only if no gate item is fail"),
  handoff: HandoffPacket,
};

export const PmOutput = z.object({
  ...Base,
  requirementCount: z.number().int(),
  acceptanceCriteriaCount: z.number().int(),
});

export const EngineerOutput = z.object({
  ...Base,
  files: z.array(SourceFile).describe("Files to create or overwrite. On rework, only the files you change."),
  deletePaths: z.array(z.string()).describe("Files to delete on rework. Empty on the first attempt."),
  acceptanceCriteriaCoverage: z.array(
    z.object({
      criterionId: z.string(),
      implementationPath: z.string().describe("File and function that implement this criterion"),
    }),
  ),
});

export const Severity = z.enum(["Blocker", "Major", "Minor"]);
export const Finding = z.object({
  severity: Severity,
  title: z.string(),
  reproductionSteps: z.string(),
  requiredFix: z.string(),
});

export const QaOutput = z.object({
  ...Base,
  testFiles: z.array(SourceFile).describe("Your own black-box tests. Every path must start with qa_tests/"),
  verdict: z.enum(["PASS", "REJECT"]).describe("Your verdict from code review alone; the orchestrator also runs the tests"),
  findings: z.array(Finding).describe("Defects found by code review"),
});

/** Second QA call, only when a test run failed: separate product defects from test mistakes. */
export const QaTriage = z.object({
  summary: z.string(),
  productDefects: z.array(Finding).describe("Failures caused by the implementation"),
  fixedTestFiles: z.array(SourceFile).describe("Corrected QA test files, for failures caused by a mistake in your own tests"),
});

export const SmokeCheck = z.object({
  name: z.string(),
  method: z.enum(["GET", "POST"]),
  path: z.string().describe("Starts with /"),
  jsonBody: z.string().nullable().describe("JSON request body for POST, or null"),
  expectStatus: z.number().int(),
  expectBodyContains: z.string().nullable(),
});

export const SreOutput = z.object({
  ...Base,
  releaseStatus: z.enum(["READY_TO_DEPLOY", "BLOCKED_RETURN_TO_ENGINEER", "BLOCKED_RETURN_TO_PM"]),
  smokeChecks: z.array(SmokeCheck).describe("Checks the orchestrator runs against the live deployment"),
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
export type QaTriage = z.infer<typeof QaTriage>;
export type SreOutput = z.infer<typeof SreOutput>;
export type HandoffPacket = z.infer<typeof HandoffPacket>;
export type GateCheck = z.infer<typeof GateCheck>;
export type SourceFile = z.infer<typeof SourceFile>;
export type Finding = z.infer<typeof Finding>;
export type SmokeCheck = z.infer<typeof SmokeCheck>;

export const STAGE_SCHEMAS = {
  pm: PmOutput,
  engineer: EngineerOutput,
  qa: QaOutput,
  sre: SreOutput,
  qa_triage: QaTriage,
} as const;

export type StageId = "pm" | "engineer" | "qa" | "sre";
export type CallId = keyof typeof STAGE_SCHEMAS;
export type StageOutputMap = {
  pm: PmOutput;
  engineer: EngineerOutput;
  qa: QaOutput;
  sre: SreOutput;
  qa_triage: QaTriage;
};
