export type Role = "pm" | "engineer" | "qa" | "sre";
export type Actor = Role | "supervisor" | "user";
export type StageId = Role;

export const ROLES: Role[] = ["pm", "engineer", "qa", "sre"];
export const ROLE_TITLE: Record<Role, string> = { pm: "Product Manager", engineer: "Engineer", qa: "QA", sre: "SRE" };

/** Output of a real command run in the sandbox (build, tests, deploy, smoke check). */
export interface ExecResult {
  label: string;
  command: string;
  exitCode: number | null; // null = timed out or could not start
  durationMs: number;
  output: string;
  passed: boolean;
}

/** One thing an agent did: a tool call, a message, a note, a guardrail decision. */
export interface AgentStep {
  at: string;
  kind: "tool" | "message" | "note" | "text" | "guardrail";
  name: string;
  detail: string;
  ok: boolean;
}

export type TaskStatus =
  | "running"
  | "awaiting_approval" // gate passed, waiting for the user (manual approval mode)
  | "passed" // gate passed (code-verified) and handed off
  | "rejected" // QA REJECT, SRE BLOCKED, or the user sent it back
  | "error"; // model/tool failure, step limit, cancelled

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface HandoffPacket {
  stageCompleted: string;
  keyArtifactsDecisions: string[];
  assumptionsConstraints: string[];
  openRisksEdgeCases: string[];
  nextOwnerRequiredAction: string;
}

export interface GateCheck {
  item: string;
  status: "pass" | "fail" | "assumed" | "simulated";
  note: string;
}

export interface Finding {
  severity: "Blocker" | "Major" | "Minor";
  title: string;
  reproductionSteps: string;
  requiredFix: string;
}

/** What an agent handed in through its finish tool, after code verified it. */
export interface TaskOutput {
  artifactMarkdown: string;
  gateChecklist: GateCheck[];
  handoff: HandoffPacket;
  verdict?: "PASS" | "REJECT";
  releaseStatus?: "READY_TO_DEPLOY" | "BLOCKED_RETURN_TO_ENGINEER" | "BLOCKED_RETURN_TO_PM";
  findings?: Finding[];
  extra?: Record<string, unknown>;
}

export interface Task {
  id: string;
  runId: string;
  stage: Role;
  mode: "main" | "prep"; // "prep" = QA writing tests in parallel with the Engineer
  attempt: number;
  status: TaskStatus;
  reason: string; // the supervisor's instructions for this assignment
  model: string;
  startedAt: string | null;
  finishedAt: string | null;
  output: TaskOutput | null;
  error: string | null;
  simulated: boolean;
  usage: Usage | null;
  costUsd: number;
  exec: ExecResult[];
  steps: AgentStep[];
  userNote: string | null;
}

export interface AgentMessage {
  id: string;
  at: string;
  from: Actor;
  to: Role | "all";
  text: string;
  readBy: Role[];
}

export interface Decision {
  at: string;
  action: string;
  detail: string;
  allowed: boolean;
  reason: string | null; // why a guardrail refused it
}

/** Shared run memory every agent can read. Gate fields are written only by code. */
export interface Blackboard {
  notes: { at: string; from: Actor; text: string }[];
  spec: string | null;
  engineerNotes: string | null;
  qaReport: string | null;
  srePlan: string | null;
  codeVersion: number; // bumps on every Engineer file change
  qaTestsVersion: number; // bumps on every QA test change
  gates: {
    pm: boolean;
    engineer: number | null; // code version the Engineer's gate passed on
    qa: number | null; // code version QA passed (real tests green)
    sre: boolean;
  };
  imageTag: string | null; // image built from the QA-passed version
  feedback: Partial<Record<Role, string>>; // open rework instructions per role
}

export type RunStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "deployed"
  | "deployed_simulated"
  | "blocked"
  | "failed"
  | "interrupted";

export interface RunEvent {
  at: string;
  kind: "info" | "gate" | "rework" | "error" | "user" | "supervisor";
  message: string;
}

export interface Deployment {
  containerId: string;
  containerName: string;
  image: string;
  url: string;
  deployedAt: string;
  attempt: number;
  stoppedAt: string | null;
  adminToken?: string; // random per deployment; required by the app's admin endpoints
}

export interface Run {
  id: string;
  userId: string;
  idea: string;
  createdAt: string;
  updatedAt: string;
  status: RunStatus;
  currentStage: Role | null;
  mode: "live" | "mock";
  model: string; // supervisor model (kept for older clients)
  models: Record<Role | "supervisor", string>;
  execution: "docker" | "off";
  approvalMode: "auto" | "manual";
  budgetUsd: number;
  costUsd: number;
  supervisorCostUsd: number;
  tasks: Task[];
  events: RunEvent[];
  messages: AgentMessage[];
  decisions: Decision[];
  blackboard: Blackboard;
  reworkCycles: { qa: number; sre: number; pm: number };
  pendingApproval: { taskId: string; stage: Role } | null;
  deployment: Deployment | null;
  finalSummary: string | null;
}
