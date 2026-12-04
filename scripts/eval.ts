// Eval runner. Each case goes through the full multi-agent pipeline, an
// independent judge agent tests the deployed app against hidden acceptance
// criteria, and per-run and per-case metrics are written to evals/results/.
//
//   npm run eval                              offline mock agents: checks the harness, not model quality
//   npm run eval -- --live                    the models configured in .env (costs money)
//   npm run eval -- --live --repeat 3         3 runs per case: mean, spread, success rate
//   npm run eval -- --split heldout           only one split (dev | heldout | adversarial)
//   npm run eval -- --case ecommerce
//   npm run eval -- --baseline evals/results/<file>.json   exit 1 on regression
//   npm run eval -- --no-judge                skip the judge (operational metrics only)
//
// JUDGE_MODEL picks the judge's model (default: the supervisor's model). Use a
// different model from the team's where you can, so it is not grading its own work.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { compareToBaseline, metricsFor, summarizeCase, type CaseSummary, type EvalCase, type ProbeResult, type RunMetrics } from "../src/evals.js";
import { judgeRun, type JudgeResult } from "../src/judge.js";
import { createProviders } from "../src/llm/index.js";
import { setLogLevel } from "../src/logger.js";
import { Orchestrator } from "../src/orchestrator.js";
import { loadSecrets } from "../src/redact.js";
import { DockerSandbox, NoSandbox, type Sandbox } from "../src/sandbox.js";
import { RunStore } from "../src/store.js";
import { Tracer, exportConfigFromEnv } from "../src/tracing.js";
import { LangSmithExporter, langSmithConfigFromEnv } from "../src/langsmith.js";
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
    return { name: p.name, passed, detail: String(res.status) };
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

const pct = (x: number | null | undefined) => (x === null || x === undefined || Number.isNaN(x) ? "–" : `${Math.round(x * 100)}%`);
const num = (x: number) => (Number.isNaN(x) ? "–" : String(x));

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  loadSecrets();
  setLogLevel("warn");
  const live = flag("live");
  const repeats = Math.max(1, Number(opt("repeat") ?? 1));
  const all: EvalCase[] = JSON.parse(readFileSync(opt("cases") ?? "evals/cases.json", "utf8"));
  const cases = all.filter((c) => (!opt("case") || c.id === opt("case")) && (!opt("split") || c.split === opt("split")));
  if (!cases.length) throw new Error("No eval cases match the filters.");

  const dataDir = await mkdtemp(path.join(tmpdir(), "mas-eval-"));
  const cfg = loadConfig({ ...process.env, LLM_MODE: live ? "live" : "mock", DATA_DIR: dataDir, LOG_LEVEL: "warn", MAX_RUN_BUDGET_USD: "100" });
  const db = openDb(path.join(dataDir, "app.db"));
  db.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES ('eval-user', 'eval@local', 'x', ?)").run(new Date().toISOString());
  const store = new RunStore(db);
  const docker = new DockerSandbox();
  const executionOn = cfg.execution === "docker" && (await docker.available());
  const sandbox: Sandbox = executionOn ? docker : new NoSandbox();
  const ls = langSmithConfigFromEnv(process.env);
  const tracer = new Tracer(db, exportConfigFromEnv(process.env), "multi-agent-sdlc-eval", ls ? [new LangSmithExporter({ ...ls, project: `${ls.project}-evals` })] : []);
  const providerFor = await createProviders(cfg);
  const orch = new Orchestrator(cfg, store, providerFor, sandbox, executionOn, tracer);
  const judgeModel = live ? process.env.JUDGE_MODEL || cfg.models.supervisor : "mock";
  const useJudge = !flag("no-judge");

  const mode = live ? "live" : "harness (mock agents: measures the pipeline, not model quality)";
  console.log(`Eval: ${cases.length} case(s) × ${repeats}, ${mode}, execution ${executionOn ? "docker" : "off"}, judge ${useJudge ? judgeModel : "off"}`);
  if (live && useJudge && Object.values(cfg.models).includes(judgeModel)) console.log(`Note: the judge (${judgeModel}) is also one of the team's models. Set JUDGE_MODEL to a different model to avoid self-grading.`);

  const perRun: { case: string; repeat: number; runId: string; metrics: RunMetrics; probes: ProbeResult[]; judge: JudgeResult | null }[] = [];
  const summaries: CaseSummary[] = [];
  for (const c of cases) {
    const runs: RunMetrics[] = [];
    for (let r = 1; r <= repeats; r++) {
      process.stdout.write(`- ${c.id} [${c.split}] #${r}: `);
      const started = orch.createRun("eval-user", c.idea, { budgetUsd: c.budgetUsd ?? cfg.defaultBudgetUsd });
      const run = await waitDone(store, started.id);
      const d = run.deployment && !run.deployment.stoppedAt ? run.deployment : null;
      const probes = d ? await Promise.all(c.probes.map((p) => probe(d, p))) : c.probes.map((p) => ({ name: p.name, passed: false, detail: "not deployed" }));
      const judge = useJudge ? await judgeRun({ run, criteria: c.criteria, dataDir, provider: providerFor(judgeModel), model: judgeModel }) : null;
      if (judge && !live) judge.rubric = null; // the mock judge's grades are placeholders; don't report them
      if (d) await sandbox.stop(d.containerName);
      const qaFiles = (await Workspace.forRun(dataDir, run.id).list()).filter((f) => f.path.startsWith("qa_tests/")).length;
      const m = metricsFor(run, probes, qaFiles, judge);
      runs.push(m);
      perRun.push({ case: c.id, repeat: r, runId: run.id, metrics: m, probes, judge });
      console.log(`${run.status}, criteria ${m.criteriaPassed}/${m.criteriaTotal} pass (${m.criteriaUnclear} unclear), team $${m.costUsd.toFixed(2)}, judge $${m.judgeCostUsd.toFixed(2)}, ${m.durationS}s${judge?.error ? `, judge error: ${judge.error}` : ""}`);
    }
    summaries.push(summarizeCase(c, runs));
  }
  await tracer.shutdown();

  const regressions = opt("baseline") ? compareToBaseline(summaries, JSON.parse(readFileSync(opt("baseline")!, "utf8")).summaries, Number(opt("tolerance") ?? 0.1)) : [];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync("evals/results", { recursive: true });
  const meta = { at: new Date().toISOString(), mode: live ? "live" : "harness", models: live ? cfg.models : "mock", judge: useJudge ? judgeModel : null, execution: executionOn ? "docker" : "off", repeats };
  writeFileSync(`evals/results/${stamp}.json`, JSON.stringify({ ...meta, summaries, regressions, runs: perRun }, null, 2));

  const bySplit = (split: string) => summaries.filter((s) => s.split === split);
  const splitLine = (split: string) => {
    const ss = bySplit(split);
    if (!ss.length) return null;
    const judged = ss.filter((s) => s.criteriaPassRate.n);
    const mean = judged.length ? judged.reduce((a, s) => a + s.criteriaPassRate.mean, 0) / judged.length : NaN;
    return `| ${split} | ${ss.length} | ${pct(ss.reduce((a, s) => a + s.releaseRate, 0) / ss.length)} | ${pct(mean)} | $${(ss.reduce((a, s) => a + s.costUsd.mean, 0) / ss.length).toFixed(2)} |`;
  };
  const md = [
    `# Eval ${meta.at}`,
    "",
    live ? `Live run. Team models: ${JSON.stringify(cfg.models)}. Judge: ${meta.judge ?? "off"}.` : "**Harness check with mock agents.** These numbers show the pipeline, guardrails, sandbox and judge plumbing work. They say nothing about model quality, and hidden criteria are not graded (the mock judge marks them unclear).",
    `Execution: ${meta.execution}. Repeats per case: ${repeats}.`,
    "",
    "## By split",
    "| Split | Cases | Release rate | Hidden criteria passed (mean) | Team cost (mean) |",
    "|---|---|---|---|---|",
    ...["dev", "heldout", "adversarial"].map(splitLine).filter(Boolean),
    "",
    "## By case",
    "| Case | Split | Release rate | Criteria passed (mean ± sd) | Rubric spec/tests/code/security | First-try gate pass PM/Eng/QA/SRE | Rework (mean) | Cost (mean) | Time (mean) |",
    "|---|---|---|---|---|---|---|---|---|",
    ...summaries.map((s) => {
      const r = s.rubric;
      const f = s.firstTryPass;
      return `| ${s.case} | ${s.split} | ${pct(s.releaseRate)} | ${s.criteriaPassRate.n ? `${pct(s.criteriaPassRate.mean)} ± ${pct(s.criteriaPassRate.sd)}` : "–"} | ${r ? `${num(r.spec.mean)}/${num(r.tests.mean)}/${num(r.code.mean)}/${num(r.security.mean)}` : "–"} | ${pct(f.pm)}/${pct(f.engineer)}/${pct(f.qa)}/${pct(f.sre)} | ${num(s.reworkCycles.mean)} | $${s.costUsd.mean.toFixed(2)} | ${Math.round(s.durationS.mean)}s |`;
    }),
    "",
    "## Hidden criteria, per run",
    ...perRun.map((p) => `- **${p.case} #${p.repeat}** (${p.metrics.status}): ${p.judge ? p.judge.criteria.map((c) => `${c.id} ${c.verdict}`).join(", ") : "not judged"}${p.judge?.error ? ` · judge error: ${p.judge.error}` : ""}`),
    "",
    regressions.length ? `## Regressions vs baseline\n${regressions.map((r) => `- ${r.case}: ${r.metric} ${r.baseline} → ${r.current}`).join("\n")}` : opt("baseline") ? "## Regressions vs baseline\nNone." : "",
  ].join("\n");
  writeFileSync(`evals/results/${stamp}.md`, md + "\n");
  console.log(`\nResults: evals/results/${stamp}.md`);
  db.close();

  if (regressions.length) {
    console.log(`${regressions.length} regression(s) vs baseline.`);
    process.exit(1);
  }
  const minRelease = opt("min-release");
  if (minRelease) {
    const rate = summaries.reduce((a, s) => a + s.releaseRate, 0) / summaries.length;
    if (rate < Number(minRelease)) {
      console.log(`Release rate ${pct(rate)} is below ${pct(Number(minRelease))}.`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
