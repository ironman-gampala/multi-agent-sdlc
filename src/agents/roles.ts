import { z } from "zod";
import type { Config } from "../config.js";
import type { Sandbox } from "../sandbox.js";
import type { ExecResult, Finding, GateCheck, HandoffPacket, Role, Run, Task, TaskOutput } from "../types.js";
import { Workspace, WorkspaceError } from "../workspace.js";
import { Finished, ToolRefusal, tool, type AgentTool } from "./agent.js";

// ---------------- shared schemas ----------------

const Handoff = z.object({
  stageCompleted: z.string(),
  keyArtifactsDecisions: z.array(z.string()),
  assumptionsConstraints: z.array(z.string()),
  openRisksEdgeCases: z.array(z.string()),
  nextOwnerRequiredAction: z.string(),
}) satisfies z.ZodType<HandoffPacket>;

const Gate = z.array(
  z.object({ item: z.string(), status: z.enum(["pass", "fail", "assumed", "simulated"]), note: z.string() }),
) satisfies z.ZodType<GateCheck[]>;

const FindingSchema = z.object({
  severity: z.enum(["Blocker", "Major", "Minor"]),
  title: z.string(),
  reproductionSteps: z.string(),
  requiredFix: z.string(),
}) satisfies z.ZodType<Finding>;

/** What the orchestrator gives every role's tools. */
export interface RoleContext {
  cfg: Config;
  run: Run;
  task: Task;
  ws: Workspace;
  sandbox: Sandbox;
  executionOn: boolean;
  signal: AbortSignal;
  save(): void;
  exec(p: Promise<ExecResult>): Promise<ExecResult>;
  message(from: Role, to: Role | "all", text: string): void;
}

function tail(s: string, n: number) {
  return s.length > n ? `...${s.slice(-n)}` : s;
}

function failed(gate: GateCheck[]) {
  return gate.filter((g) => g.status === "fail").map((g) => g.item);
}

// ---------------- tools every agent has ----------------

function commonTools(c: RoleContext, role: Role): AgentTool[] {
  const bb = c.run.blackboard;
  return [
    tool({
      name: "read_blackboard",
      description: "Read the shared run memory: spec, notes, the Engineer's notes, QA report, gate status, open feedback.",
      schema: z.object({}),
      run: async () => ({
        idea: c.run.idea,
        spec: bb.spec,
        engineerNotes: bb.engineerNotes,
        qaReport: bb.qaReport,
        notes: bb.notes.slice(-30),
        gates: bb.gates,
        codeVersion: bb.codeVersion,
        openFeedbackForYou: bb.feedback[role] ?? null,
      }),
    }),
    tool({
      name: "post_note",
      description: "Add a short fact or decision to the shared blackboard for the whole team.",
      schema: z.object({ text: z.string().min(1).max(2000) }),
      run: async ({ text }) => {
        bb.notes.push({ at: new Date().toISOString(), from: role, text });
        c.save();
        return "Noted.";
      },
    }),
    tool({
      name: "send_message",
      description: "Send a direct message to a teammate (pm, engineer, qa, sre) or to all. They see it at the start of their next turn.",
      schema: z.object({ to: z.enum(["pm", "engineer", "qa", "sre", "all"]), text: z.string().min(1).max(4000) }),
      run: async ({ to, text }) => {
        if (to === role) throw new ToolRefusal("You cannot message yourself.");
        c.message(role, to, text);
        return `Message sent to ${to}.`;
      },
    }),
    tool({
      name: "list_files",
      description: "List the project's files.",
      schema: z.object({}),
      run: async () => c.ws.list(),
    }),
    tool({
      name: "read_file",
      description: "Read one project file.",
      schema: z.object({ path: z.string() }),
      run: async ({ path }) => {
        try {
          return await c.ws.read(path);
        } catch {
          throw new ToolRefusal(`No such file: ${path}`);
        }
      },
    }),
  ];
}

async function writeFiles(c: RoleContext, files: { path: string; content: string }[], deletes: string[], prefix?: string) {
  try {
    return await c.ws.apply(files, deletes, prefix ? { prefix } : {});
  } catch (err) {
    if (err instanceof WorkspaceError) throw new ToolRefusal(err.message);
    throw err;
  }
}

/** Builds the image for the current files and runs the given suites in a locked-down container. */
async function runSuites(c: RoleContext, suites: ("engineer" | "qa")[]) {
  if (!c.executionOn) return { simulated: true, note: "[Simulated] Docker is not available, nothing was executed." };
  await c.ws.prepareBuild();
  const tag = `wo-app-${c.run.id.slice(0, 8)}:v${c.run.blackboard.codeVersion}-q${c.run.blackboard.qaTestsVersion}-${Date.now().toString(36)}`;
  const build = await c.exec(c.sandbox.build(c.ws.dir, tag, c.signal));
  if (!build.passed) return { built: false, passed: false, tag, output: tail(build.output, 6000) };
  const results: ExecResult[] = [];
  if (suites.includes("engineer")) results.push(await c.exec(c.sandbox.test(tag, "Engineer tests (npm test)", "npm test 2>&1", c.signal)));
  if (suites.includes("qa")) results.push(await c.exec(c.sandbox.test(tag, "QA tests (node --test qa_tests/)", "node --test qa_tests/ 2>&1", c.signal)));
  return {
    built: true,
    tag,
    passed: results.every((r) => r.passed),
    suites: results.map((r) => ({ suite: r.label, passed: r.passed, exitCode: r.exitCode, output: tail(r.output, 5000) })),
  };
}

// ---------------- PM ----------------

export function pmTools(c: RoleContext): AgentTool[] {
  const bb = c.run.blackboard;
  let draft: string | null = bb.spec;
  return [
    ...commonTools(c, "pm"),
    tool({
      name: "write_spec",
      description: "Write (or replace) the full spec in Markdown. It goes on the blackboard for everyone.",
      schema: z.object({ markdown: z.string().min(50) }),
      run: async ({ markdown }) => {
        draft = markdown;
        bb.spec = markdown;
        c.save();
        return "Spec saved to the blackboard.";
      },
    }),
    tool({
      name: "finish",
      description: "Hand in the spec. Code checks the gate: a spec exists, requirements and acceptance criteria are counted, and no gate item failed.",
      schema: z.object({
        requirementCount: z.number().int(),
        acceptanceCriteriaCount: z.number().int(),
        gateChecklist: Gate,
        handoff: Handoff,
      }),
      run: async (a) => {
        if (!draft) throw new ToolRefusal("Write the spec with write_spec first.");
        const acIds = new Set(draft.match(/\bAC\d+\b/g) ?? []);
        const rIds = new Set(draft.match(/\bR\d+\b/g) ?? []);
        if (!rIds.size || !acIds.size) throw new ToolRefusal("The spec needs requirement ids (R1, ...) and acceptance criteria ids (AC1, ...).");
        if (failed(a.gateChecklist).length) throw new ToolRefusal(`Your own gate has failing items: ${failed(a.gateChecklist).join("; ")}. Fix the spec first.`);
        const out: TaskOutput = { artifactMarkdown: draft, gateChecklist: a.gateChecklist, handoff: a.handoff, extra: { requirements: rIds.size, acceptanceCriteria: acIds.size } };
        return new Finished(out);
      },
    }),
  ];
}

// ---------------- Engineer ----------------

export function engineerTools(c: RoleContext): AgentTool[] {
  const bb = c.run.blackboard;
  let lastGreenVersion: number | null = null;
  return [
    ...commonTools(c, "engineer"),
    tool({
      name: "write_file",
      description: "Create or overwrite one project file with its complete content.",
      schema: z.object({ path: z.string(), content: z.string() }),
      run: async ({ path, content }) => {
        if (path.replace(/^\.\//, "").startsWith("qa_tests/")) throw new ToolRefusal("qa_tests/ belongs to QA.");
        const [p] = await writeFiles(c, [{ path, content }], []);
        bb.codeVersion++;
        c.save();
        return `Wrote ${p} (${content.length} chars). Code version ${bb.codeVersion}.`;
      },
    }),
    tool({
      name: "delete_file",
      description: "Delete one project file.",
      schema: z.object({ path: z.string() }),
      run: async ({ path }) => {
        if (path.startsWith("qa_tests/")) throw new ToolRefusal("qa_tests/ belongs to QA.");
        await writeFiles(c, [], [path]);
        bb.codeVersion++;
        c.save();
        return `Deleted ${path}.`;
      },
    }),
    tool({
      name: "run_tests",
      description: "Build the Docker image from the current files and run your tests (npm test) with no network. Returns the real output.",
      schema: z.object({}),
      run: async () => {
        const problems = await c.ws.checkContract(c.cfg.allowedDeps);
        if (problems.length) return { passed: false, contractProblems: problems };
        const r = await runSuites(c, ["engineer"]);
        if ("simulated" in r || r.passed) lastGreenVersion = bb.codeVersion;
        return r;
      },
    }),
    tool({
      name: "finish",
      description: "Hand in the implementation. Code checks: the app contract holds, and your latest run_tests on the current code passed.",
      schema: z.object({
        notesMarkdown: z.string().min(20),
        acceptanceCriteriaCoverage: z.array(z.object({ criterionId: z.string(), implementationPath: z.string() })),
        gateChecklist: Gate,
        handoff: Handoff,
      }),
      run: async (a) => {
        const problems = await c.ws.checkContract(c.cfg.allowedDeps);
        if (problems.length) throw new ToolRefusal(`App contract not met: ${problems.join("; ")}`);
        if (lastGreenVersion !== bb.codeVersion) {
          throw new ToolRefusal(`Your tests have not passed on the current code (version ${bb.codeVersion}). Call run_tests and fix failures first.`);
        }
        if (failed(a.gateChecklist).length) throw new ToolRefusal(`Your own gate has failing items: ${failed(a.gateChecklist).join("; ")}.`);
        if (!a.acceptanceCriteriaCoverage.length) throw new ToolRefusal("Map every acceptance criterion to its implementation.");
        bb.engineerNotes = a.notesMarkdown;
        return new Finished<TaskOutput>({ artifactMarkdown: a.notesMarkdown, gateChecklist: a.gateChecklist, handoff: a.handoff, extra: { coverage: a.acceptanceCriteriaCoverage, codeVersion: bb.codeVersion } });
      },
    }),
  ];
}

// ---------------- QA ----------------

function qaWriteTool(c: RoleContext): AgentTool {
  const bb = c.run.blackboard;
  return tool({
    name: "write_test_file",
    description: "Create or overwrite one QA test file. The path must start with qa_tests/.",
    schema: z.object({ path: z.string(), content: z.string() }),
    run: async ({ path, content }) => {
      const [p] = await writeFiles(c, [{ path, content }], [], "qa_tests/");
      bb.qaTestsVersion++;
      c.save();
      return `Wrote ${p}.`;
    },
  });
}

export function qaPrepTools(c: RoleContext): AgentTool[] {
  return [
    ...commonTools(c, "qa"),
    qaWriteTool(c),
    tool({
      name: "finish_prep",
      description: "Hand in your test plan once your tests are written. They run later, when the Engineer is done.",
      schema: z.object({ testPlanMarkdown: z.string().min(20), handoff: Handoff }),
      run: async (a) => {
        const files = (await c.ws.list()).filter((f) => f.path.startsWith("qa_tests/"));
        if (!files.length) throw new ToolRefusal("Write at least one test file first.");
        return new Finished<TaskOutput>({ artifactMarkdown: a.testPlanMarkdown, gateChecklist: [{ item: "Test files written", status: "pass", note: `${files.length} file(s)` }], handoff: a.handoff });
      },
    }),
  ];
}

export function qaTools(c: RoleContext): AgentTool[] {
  const bb = c.run.blackboard;
  let lastRun: { code: number; tests: number; passed: boolean; output: string } | null = null;
  return [
    ...commonTools(c, "qa"),
    qaWriteTool(c),
    tool({
      name: "run_all_tests",
      description: "Build the current code and run the Engineer's tests and your qa_tests in Docker with no network. Returns the real output.",
      schema: z.object({}),
      run: async () => {
        const hasQa = (await c.ws.list()).some((f) => f.path.startsWith("qa_tests/"));
        if (!hasQa) throw new ToolRefusal("Write your qa_tests first.");
        const r = await runSuites(c, ["engineer", "qa"]);
        if ("simulated" in r) {
          lastRun = { code: bb.codeVersion, tests: bb.qaTestsVersion, passed: true, output: r.note ?? "" };
          return r;
        }
        lastRun = { code: bb.codeVersion, tests: bb.qaTestsVersion, passed: r.passed, output: JSON.stringify(r.suites ?? r.output ?? "").slice(-8000) };
        if (r.passed) bb.imageTag = r.tag;
        return r;
      },
    }),
    tool({
      name: "finish",
      description: "Hand in your verdict. PASS is accepted only if your latest run_all_tests on the current code and tests passed and no Blocker/Major finding is open. REJECT needs findings.",
      schema: z.object({
        verdict: z.enum(["PASS", "REJECT"]),
        findings: z.array(FindingSchema),
        reportMarkdown: z.string().min(20),
        gateChecklist: Gate,
        handoff: Handoff,
      }),
      run: async (a) => {
        const serious = a.findings.filter((f) => f.severity !== "Minor");
        if (a.verdict === "PASS") {
          if (!lastRun) throw new ToolRefusal("Run run_all_tests before passing.");
          if (lastRun.code !== bb.codeVersion || lastRun.tests !== bb.qaTestsVersion) throw new ToolRefusal("Code or tests changed since your last run. Run run_all_tests again.");
          if (!lastRun.passed) throw new ToolRefusal("Your latest test run failed. You cannot PASS: fix your test if it is wrong, or REJECT with findings.");
          if (serious.length) throw new ToolRefusal("You listed Blocker/Major findings: the verdict must be REJECT.");
        } else {
          if (!serious.length && !(lastRun && !lastRun.passed)) throw new ToolRefusal("A REJECT needs at least one Blocker/Major finding or a failing test run.");
        }
        bb.qaReport = a.reportMarkdown;
        return new Finished<TaskOutput>({
          artifactMarkdown: a.reportMarkdown,
          gateChecklist: a.gateChecklist,
          handoff: a.handoff,
          verdict: a.verdict,
          findings: a.findings,
          extra: { testedCodeVersion: lastRun?.code ?? null, lastOutput: lastRun && !lastRun.passed ? lastRun.output : undefined },
        });
      },
    }),
  ];
}

// ---------------- SRE ----------------

export function sreTools(c: RoleContext, onDeployed: (d: import("../types.js").Deployment) => Promise<void>): AgentTool[] {
  const bb = c.run.blackboard;
  let deployment: import("../types.js").Deployment | null = null;
  let smokePassedSinceDeploy = 0;
  let smokeFailedSinceDeploy = 0;
  return [
    ...commonTools(c, "sre"),
    tool({
      name: "deploy",
      description: "Start the QA-tested image as a new container on 127.0.0.1 next to the current one, wait for GET /healthz, and return its URL. The old version keeps running until you finish.",
      schema: z.object({}),
      run: async () => {
        if (!c.executionOn) {
          deployment = null;
          return { simulated: true, note: "[Simulated] Docker is not available: nothing was deployed." };
        }
        if (!bb.imageTag || bb.gates.qa !== bb.codeVersion) throw new ToolRefusal("There is no QA-passed image for the current code.");
        if (deployment) {
          await c.sandbox.stop(deployment.containerName);
          deployment = null;
        }
        const { result, deployment: d } = await c.sandbox.deploy(c.run.id, bb.imageTag, c.task.attempt);
        c.task.exec.push(result);
        c.save();
        smokePassedSinceDeploy = smokeFailedSinceDeploy = 0;
        if (!d) return { healthy: false, output: tail(result.output, 4000) };
        deployment = d;
        return { healthy: true, url: d.url, container: d.containerName };
      },
    }),
    tool({
      name: "smoke_check",
      description: "Send one real HTTP request to the new deployment and compare status and body. Redirects are not followed, so a redirect shows as its 3xx status with the Location header. asAdmin=true sends the deployment's admin token; leave it false to check that admin endpoints refuse anonymous requests.",
      schema: z.object({
        name: z.string(),
        method: z.enum(["GET", "POST", "PATCH", "DELETE"]),
        path: z.string().startsWith("/"),
        jsonBody: z.string().nullable().optional().describe("JSON request body, or null"),
        expectStatus: z.number().int(),
        expectBodyContains: z.string().nullable().optional(),
        asAdmin: z.boolean().optional().describe("Send the deployment's admin token (default false)"),
      }),
      run: async (check) => {
        if (!c.executionOn) return { simulated: true };
        if (!deployment) throw new ToolRefusal("Deploy first.");
        const [r] = await c.sandbox.smoke(deployment, [{ ...check, jsonBody: check.jsonBody ?? null, expectBodyContains: check.expectBodyContains ?? null, asAdmin: check.asAdmin ?? false }]);
        c.task.exec.push(r);
        c.save();
        if (r.passed) smokePassedSinceDeploy++;
        else smokeFailedSinceDeploy++;
        return { passed: r.passed, detail: r.output };
      },
    }),
    tool({
      name: "rollback",
      description: "Remove the new container. The previous version (if any) keeps serving.",
      schema: z.object({ reason: z.string() }),
      run: async ({ reason }) => {
        if (!deployment) return "Nothing new is deployed.";
        await c.sandbox.stop(deployment.containerName);
        c.task.exec.push({ label: "Rollback", command: `docker rm -f ${deployment.containerName}`, exitCode: 0, durationMs: 0, output: reason, passed: true });
        deployment = null;
        c.save();
        return "Rolled back. The previous version keeps serving.";
      },
    }),
    tool({
      name: "finish",
      description: "Hand in the release. READY_TO_DEPLOY is accepted only with a healthy deployment and at least one passing smoke check (and none failing) since the last deploy.",
      schema: z.object({
        releaseStatus: z.enum(["READY_TO_DEPLOY", "BLOCKED_RETURN_TO_ENGINEER", "BLOCKED_RETURN_TO_PM"]),
        releasePlanMarkdown: z.string().min(20),
        findings: z.array(z.object({ category: z.enum(["reliability", "security", "observability", "rollout", "scope_sla"]), title: z.string(), requiredFix: z.string() })),
        gateChecklist: Gate,
        handoff: Handoff,
      }),
      run: async (a) => {
        if (a.releaseStatus === "READY_TO_DEPLOY") {
          if (c.executionOn) {
            if (!deployment) throw new ToolRefusal("Nothing healthy is deployed. Deploy first.");
            if (smokePassedSinceDeploy < 1) throw new ToolRefusal("Run at least one passing smoke check against the deployment.");
            if (smokeFailedSinceDeploy > 0) throw new ToolRefusal("A smoke check failed on this deployment: roll back and block, or redeploy.");
            await onDeployed(deployment);
          }
        } else {
          if (!a.findings.length) throw new ToolRefusal("A blocked release needs findings.");
          if (deployment) {
            await c.sandbox.stop(deployment.containerName);
            deployment = null;
          }
        }
        bb.srePlan = a.releasePlanMarkdown;
        return new Finished<TaskOutput>({
          artifactMarkdown: a.releasePlanMarkdown,
          gateChecklist: a.gateChecklist,
          handoff: a.handoff,
          releaseStatus: a.releaseStatus,
          findings: a.findings.map((f) => ({ severity: "Major" as const, title: `[${f.category}] ${f.title}`, reproductionSteps: "", requiredFix: f.requiredFix })),
        });
      },
    }),
  ];
}
