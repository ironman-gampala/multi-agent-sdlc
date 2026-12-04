import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type Config } from "../src/config.js";
import { openDb, type DB } from "../src/db.js";
import { Orchestrator } from "../src/orchestrator.js";
import { Tracer } from "../src/tracing.js";
import type { LlmProvider } from "../src/llm/types.js";
import { MockProvider } from "../src/llm/mock.js";
import { RunStore } from "../src/store.js";
import type { Sandbox, SmokeCheck } from "../src/sandbox.js";
import type { Deployment, ExecResult, Run } from "../src/types.js";
import { setLogLevel } from "../src/logger.js";

setLogLevel("error");

const ok = (label: string, output = "ok"): ExecResult => ({ label, command: label, exitCode: 0, durationMs: 1, output, passed: true });
const bad = (label: string, output: string): ExecResult => ({ label, command: label, exitCode: 1, durationMs: 1, output, passed: false });

/**
 * Stands in for Docker. It reads the real workspace files, so a test result
 * depends on the code the agents actually wrote: QA's tests "fail" when
 * src/app.js still accepts a quantity of 0 (the mock Engineer's first-attempt bug).
 */
export class FakeSandbox implements Sandbox {
  dirs = new Map<string, string>();
  stopped: string[] = [];
  deployed: Deployment[] = [];
  qaAlwaysFails = false;
  healthFails = false;
  smokeFailsOnce = false;
  async available() {
    return true;
  }
  async build(dir: string, tag: string) {
    this.dirs.set(tag, dir);
    return ok("Build image");
  }
  async test(tag: string, label: string) {
    if (!label.startsWith("QA")) return ok(label, "# pass 1");
    const app = await readFile(path.join(this.dirs.get(tag)!, "src/app.js"), "utf8").catch(() => "");
    if (this.qaAlwaysFails || !app.includes("q < 1")) return bad(label, "not ok 2 - AC3 rejects quantity 0\n  expected 400, got 201");
    return ok(label, "# pass 3");
  }
  async deploy(runId: string, tag: string, attempt: number) {
    if (this.healthFails) return { result: bad("Deploy + health check", "Health check failed"), deployment: null };
    const d: Deployment = { containerId: `c${attempt}`, containerName: `wo-${runId.slice(0, 8)}-${attempt}`, image: tag, url: `http://127.0.0.1:${40000 + attempt}`, deployedAt: new Date().toISOString(), attempt, stoppedAt: null };
    this.deployed.push(d);
    return { result: ok("Deploy + health check"), deployment: d };
  }
  async smoke(_d: Deployment, checks: SmokeCheck[]) {
    if (this.smokeFailsOnce) {
      this.smokeFailsOnce = false;
      return checks.map((c) => bad(`Smoke: ${c.name}`, "status 500"));
    }
    return checks.map((c) => ok(`Smoke: ${c.name}`));
  }
  async stop(name: string) {
    this.stopped.push(name);
  }
  async isRunning() {
    return true;
  }
  async removeImage() {}
}

export async function setup(provider: LlmProvider = new MockProvider(0), over: Partial<Config> = {}, opts: { sandbox?: Sandbox; executionOn?: boolean; db?: DB; dir?: string } = {}) {
  const dir = opts.dir ?? (await mkdtemp(path.join(tmpdir(), "wo-")));
  const cfg = { ...loadConfig({ LLM_MODE: "mock", DATA_DIR: dir }), ...over };
  const db = opts.db ?? openDb(":memory:");
  const store = new RunStore(db);
  const sandbox = opts.sandbox ?? new FakeSandbox();
  const pipeline = new Orchestrator(cfg, store, () => provider, sandbox, opts.executionOn ?? true, new Tracer(db));
  const userId = addUser(db, `u${Math.random().toString(36).slice(2, 8)}@example.com`);
  return { cfg, store, dir, db, sandbox: sandbox as FakeSandbox, pipeline, userId };
}

export function addUser(db: DB, email: string): string {
  const id = `user-${Math.random().toString(36).slice(2, 12)}`;
  db.prepare("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', ?)").run(id, email, new Date().toISOString());
  return id;
}

const SETTLED = ["deployed", "deployed_simulated", "blocked", "failed", "interrupted", "awaiting_approval"];

export function waitFor(store: RunStore, id: string, statuses = SETTLED, ms = 8000): Promise<Run> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const r = store.get(id);
      if (r && statuses.includes(r.status)) {
        store.off("run", check);
        clearTimeout(t);
        resolve(r);
      }
    };
    const t = setTimeout(() => {
      store.off("run", check);
      reject(new Error(`timeout; status=${store.get(id)?.status}`));
    }, ms);
    store.on("run", check);
    check();
  });
}

export const waitDone = (store: RunStore, id: string, ms?: number) => waitFor(store, id, SETTLED, ms);
