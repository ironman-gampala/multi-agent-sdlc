import type { StageId, StageOutputMap } from "./agents/schemas.js";

export type { StageId };

export const STAGES: { id: StageId; title: string }[] = [
  { id: "pm", title: "Product Manager" },
  { id: "engineer", title: "Engineer" },
  { id: "qa", title: "QA" },
  { id: "sre", title: "SRE" },
];

// One card on the kanban board = one attempt of one stage in one run.
export type TaskStatus =
  | "queued"
  | "running"
  | "passed" // gate passed, handed off
  | "rejected" // QA REJECT / SRE BLOCKED / gate failed: sent back
  | "error"; // agent call failed

export interface Task {
  id: string;
  runId: string;
  stage: StageId;
  attempt: number; // 1 for the first try, 2+ for rework
  status: TaskStatus;
  reason: string; // why this attempt exists (initial / rework feedback summary)
  startedAt: string | null;
  finishedAt: string | null;
  output: StageOutputMap[StageId] | null;
  error: string | null;
  simulated: boolean;
  usage: { inputTokens: number; outputTokens: number } | null;
}

export type RunStatus =
  | "queued"
  | "running"
  | "deployed_simulated"
  | "ready_for_deploy"
  | "blocked"
  | "failed"
  | "interrupted";

export interface RunEvent {
  at: string;
  kind: "info" | "gate" | "rework" | "error";
  message: string;
}

export interface Run {
  id: string;
  idea: string;
  createdAt: string;
  updatedAt: string;
  status: RunStatus;
  currentStage: StageId | null;
  mode: "live" | "mock";
  model: string;
  tasks: Task[];
  events: RunEvent[];
  reworkCycles: { qa: number; sre: number; pm: number };
  finalSummary: string | null;
}
