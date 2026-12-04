import type { StageId, StageOutputMap } from "./agents/schemas.js";

export type { StageId };

export const STAGES: { id: StageId; title: string }[] = [
  { id: "pm", title: "Product Manager" },
  { id: "engineer", title: "Engineer" },
  { id: "qa", title: "QA" },
  { id: "sre", title: "SRE" },
];

export const NEXT_STAGE: Record<StageId, StageId | null> = { pm: "engineer", engineer: "qa", qa: "sre", sre: null };

// One card on the kanban board = one attempt of one stage in one run.
export type TaskStatus =
  | "running"
  | "awaiting_approval" // gate passed, waiting for the user (manual approval mode)
  | "passed" // gate passed and handed off
  | "rejected" // sent back (QA REJECT, SRE BLOCKED, failed gate, or the user sent it back)
  | "error"; // agent call or execution failed

/** Output of a real command run in the sandbox (tests, build, deploy checks). */
export interface ExecResult {
  label: string;
  command: string;
  exitCode: number | null; // null = timed out or could not start
  durationMs: number;
  output: string; // stdout+stderr, tail-truncated
  passed: boolean;
}

export interface Task {
  id: string;
  runId: string;
  stage: StageId;
  attempt: number;
  status: TaskStatus;
  reason: string;
  startedAt: string | null;
  finishedAt: string | null;
  output: StageOutputMap[StageId] | null;
  error: string | null;
  simulated: boolean;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | null;
  model: string | null;
  costUsd: number;
  exec: ExecResult[]; // real execution evidence for this attempt
  userNote: string | null; // approval / send-back / edit note from the user
}

export type RunStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "deployed" // really running in local Docker
  | "deployed_simulated" // no Docker available: plan only
  | "blocked"
  | "failed"
  | "interrupted";

export interface RunEvent {
  at: string;
  kind: "info" | "gate" | "rework" | "error" | "user";
  message: string;
}

/** Everything needed to continue a run after a pause, an approval or a restart. */
export interface RunState {
  next: StageId | null;
  pmSpec?: string;
  engineerArtifact?: string;
  qaReport?: string;
  pmFeedback?: string;
  engFeedback?: string;
  sameStageFeedback?: string; // user sent the stage back to itself
  imageTag?: string; // Docker image QA built and tested; SRE deploys exactly this image
  pendingApproval?: { stage: StageId; taskId: string; next: StageId | null };
}

export interface Deployment {
  containerId: string;
  containerName: string;
  image: string;
  url: string;
  deployedAt: string;
  attempt: number;
  stoppedAt: string | null;
}

export interface Run {
  id: string;
  userId: string;
  idea: string;
  createdAt: string;
  updatedAt: string;
  status: RunStatus;
  currentStage: StageId | null;
  mode: "live" | "mock";
  model: string;
  execution: "docker" | "off";
  approvalMode: "auto" | "manual";
  budgetUsd: number;
  costUsd: number;
  tasks: Task[];
  events: RunEvent[];
  reworkCycles: { qa: number; sre: number; pm: number };
  state: RunState;
  deployment: Deployment | null;
  finalSummary: string | null;
}
