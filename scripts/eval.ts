// Runs the eval suite: each case goes through the full multi-agent pipeline,
// the deployed app is probed over HTTP, and every run is scored from what
// actually happened. Results are written to evals/results/.
//
//   npm run eval                      offline mock agents (free), real Docker if available
//   npm run eval -- --live            the models configured in .env (costs money)
//   npm run eval -- --case ecommerce  one case
//   npm run eval -- --min 70          exit 1 if the average score is below 70
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { metricsFor, score, type EvalCase, type ProbeResult } from "../src/evals.js";
import { createProviders } from "../src/llm/index.js";
import { setLogLevel } from "../src/logger.js";
import { Orchestrator } from "../src/orchestrator.js";
import { loadSecrets } from "../src/redact.js";
import { DockerSandbox, NoSandbox, type Sandbox } from "../src/sandbox.js";
import { RunStore } from "../src/store.js";
import { Tracer, exportConfigFromEnv } from "../src/tracing.js";
import type { Deployment, Run } from "../src/types.js";
import { Workspace } from "../src/workspace.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function probe(d: Deployment, p: EvalCase["probes"][number]): Promise<ProbeResult> {
  try {
    const res = await fetch(`${d.url}${p.path}`, {
      method: p.method,
      redirect: "manual",
      headers: { ...(p.jsonBody ? { "Content-Type": "application/json" } : {}), ...(p.asAdmin && d.adminToken ? { Authorization: `Bearer ${d.adminToken}` } : {}) },
      body: p.method !== "GET" && p.jsonBody ? p.jsonBody : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    const passed = res.status === p.expectStatus && (!p.expectBodyContains || body.includes(p.expectBodyContains));
    return { name: p.name, passed, detail: `${res.status}${p.expectBodyContains ? `, body ${body.includes(p.expectBodyContains) ? "contains" : "lacks"} "${p.expectBodyContains}"` : ""}` };
  } catch (err) {
    return { name: p.name, passed: false, detail: String(err) };
  }
}

function waitDone(store: RunStore, id: string): Promise<Run> {
  return new Promise((resolve) => {
    const check = (r: Run) => {
      if (r.id === id && !["queued", "running"].includes(r.status)) {
        store.off("run", check);
        resolve(r);
      }
    };
    store.on("run", check);
  });
}

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  loadSecrets();
  setLogLevel("warn");
  const cases: EvalCase[] = JSON.parse(readFileSync(opt("cases") ?? "evals/cases.json", "utf8"));
  const selected = opt("case") ? cases.filter((c) => c.id === opt("case")) : cases;
  if (!selected.length) throw new Error(`No eval case named ${opt("case")}`);

  const dataDir = await mkdtemp(path.join(tmpdir(), "mas-eval-"));
  const cfg = loadConfig({ ...process.env, LLM_MODE: flag("live") ? "live" : "mock", DATA_DIR: dataDir, LOG_LEVEL: "warn", MAX_RUN_BUDGET_USD: "100" });
  const db = openDb(path.join(dataDir, "app.db"));
  db.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES ('eval-user', 'eval@local', 'x', ?)").run(new Date().toISOString());
  const store = new RunStore(db);
  const docker = new DockerSandbox();
  const executionOn = cfg.execution === "docker" && (await docker.available());
  const sandbox: Sandbox = executionOn ? docker : new NoSandbox();
  const tracer = new Tracer(db, exportConfigFromEnv(process.env), "multi-agent-sdlc-eval");
  const orch = new Orchestrator(cfg, store, await createProviders(cfg), sandbox, executionOn, tracer);

  console.log(`Eval: ${selected.length} case(s), agents ${cfg.llmMode === "live" ? JSON.stringify(cfg.models) : "mock"}, execution ${executionOn ? "docker" : "off"}`);
  const rows = [];
  for (const c of selected) {
    process.stdout.write(`- ${c.id}: running... `);
    const started = orch.createRun("eval-user", c.idea, { budgetUsd: c.budgetUsd ?? cfg.defaultBudgetUsd });
    const run = await waitDone(store, started.id);
    const probes = run.deployment && !run.deployment.stoppedAt ? await Promise.all(c.probes.map((p) => probe(run.deployment!, p))) : c.probes.map((p) => ({ name: p.name, passed: false, detail: "not deployed" }));
    const qaFiles = (await Workspace.forRun(dataDir, run.id).list()).filter((f) => f.path.startsWith("qa_tests/")).length;
    const m = metricsFor(run, probes, qaFiles);
    const s = score(m, cfg.maxReworkCycles);
    if (run.deployment && !run.deployment.stoppedAt) await sandbox.stop(run.deployment.containerName);
    console.log(`${run.status}, score ${s.total}/100, $${m.costUsd.toFixed(2)}, ${m.durationS}s`);
    rows.push({ case: c.id, runId: run.id, score: s, metrics: m, probes, events: run.events.map((e) => e.message) });
  }
  await tracer.shutdown();

  const avg = Math.round(rows.reduce((a, r) => a + r.score.total, 0) / rows.length);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync("evals/results", { recursive: true });
  const meta = { at: new Date().toISOString(), mode: cfg.llmMode, models: cfg.llmMode === "live" ? cfg.models : "mock", execution: executionOn ? "docker" : "off", average: avg };
  writeFileSync(`evals/results/${stamp}.json`, JSON.stringify({ ...meta, rows }, null, 2));
  const md = [
    `# Eval ${meta.at}`,
    `Mode: ${meta.mode} · models: ${JSON.stringify(meta.models)} · execution: ${meta.execution} · **average ${avg}/100**`,
    "",
    "| Case | Status | Score | Probes | Tests green | Rework | Agent errors | Tool refusals | Supervisor refusals | Messages | Cost | Time |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => {
      const m = r.metrics;
      return `| ${r.case} | ${m.status} | ${r.score.total} | ${m.probesPassed}/${m.probesTotal} | ${m.finalTestsGreen ? "yes" : "no"} | ${m.reworkCycles} | ${m.agentErrors} | ${m.toolRefusals} | ${m.supervisorRefusals} | ${m.messages} | $${m.costUsd.toFixed(2)} | ${m.durationS}s |`;
    }),
    "",
    "Score parts per case: " + rows.map((r) => `${r.case} ${JSON.stringify(r.score.parts)}`).join("; "),
  ].join("\n");
  writeFileSync(`evals/results/${stamp}.md`, md + "\n");
  console.log(`\nAverage ${avg}/100. Results: evals/results/${stamp}.md`);
  db.close();
  const min = opt("min");
  if (min && avg < Number(min)) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
