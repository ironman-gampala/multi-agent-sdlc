import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { addSecret, redact } from "./redact.js";
import { log } from "./logger.js";
import type { Deployment, ExecResult } from "./types.js";

const MAX_OUTPUT = 12_000;

export interface SmokeCheck {
  name: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  jsonBody: string | null;
  expectStatus: number;
  expectBodyContains: string | null;
  asAdmin?: boolean; // send the deployment's admin token
}

/** Runs a command with a timeout and keeps the tail of its combined output. */
export function exec(cmd: string, args: string[], opts: { timeoutMs: number; label: string; signal?: AbortSignal }): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const keep = (b: Buffer) => {
      out += b.toString();
      if (out.length > MAX_OUTPUT * 2) out = out.slice(-MAX_OUTPUT);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const finish = (exitCode: number | null, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = (out + extra).slice(-MAX_OUTPUT);
      resolve({ label: opts.label, command: redact([cmd, ...args].join(" ")), exitCode, durationMs: Date.now() - started, output: redact(text), passed: exitCode === 0 });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null, `\n[orchestrator] Timed out after ${Math.round(opts.timeoutMs / 1000)} s`);
    }, opts.timeoutMs);
    opts.signal?.addEventListener("abort", () => {
      child.kill("SIGKILL");
      finish(null, "\n[orchestrator] Cancelled");
    });
    child.on("error", (err) => finish(null, `\n[orchestrator] Could not start ${cmd}: ${err.message}`));
    child.on("close", (code) => finish(code));
  });
}

// Hardening for every container that runs generated code: no Linux capabilities,
// no privilege escalation, a read-only root filesystem (only /tmp, the home dir and
// the app's data dir are writable), and CPU, memory, process and file limits.
const HARDEN = [
  "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges",
  "--read-only",
  "--tmpfs", "/tmp:rw,size=64m,mode=1777",
  "--tmpfs", "/home/node:rw,size=64m,mode=1777",
  "--pids-limit", "256",
  "--memory", "512m",
  "--cpus", "1",
  "--ulimit", "nofile=1024:1024",
];

/** Fixed admin token for test containers; QA and Engineer tests can rely on it. */
export const TEST_ADMIN_TOKEN = "test-admin-token";

export interface Sandbox {
  available(): Promise<boolean>;
  build(dir: string, tag: string, signal?: AbortSignal): Promise<ExecResult>;
  test(tag: string, label: string, shellCommand: string, signal?: AbortSignal): Promise<ExecResult>;
  deploy(runId: string, tag: string, attempt: number): Promise<{ result: ExecResult; deployment: Deployment | null }>;
  smoke(deployment: Deployment, checks: SmokeCheck[]): Promise<ExecResult[]>;
  stop(containerName: string): Promise<void>;
  isRunning(containerName: string): Promise<boolean>;
  removeImage(tag: string): Promise<void>;
}

export class DockerSandbox implements Sandbox {
  async available(): Promise<boolean> {
    const r = await exec("docker", ["version", "--format", "{{.Server.Version}}"], { timeoutMs: 10_000, label: "docker version" });
    return r.passed;
  }

  build(dir: string, tag: string, signal?: AbortSignal) {
    return exec("docker", ["build", "--pull=false", "-t", tag, "--label", "wo.managed=1", dir], { timeoutMs: 6 * 60_000, label: "Build image", signal });
  }

  /** Tests run with no network, as a non-root user, with CPU, memory and process limits. */
  test(tag: string, label: string, shellCommand: string, signal?: AbortSignal) {
    return exec(
      "docker",
      ["run", "--rm", "--network", "none", ...HARDEN, "--tmpfs", "/app/data:rw,size=64m,mode=1777", "--label", "wo.managed=1", "-e", "NODE_ENV=test", "-e", `ADMIN_TOKEN=${TEST_ADMIN_TOKEN}`, tag, "sh", "-c", shellCommand],
      { timeoutMs: 4 * 60_000, label, signal },
    );
  }

  async deploy(runId: string, tag: string, attempt: number) {
    const name = `wo-${runId.slice(0, 8)}-${attempt}-${Date.now().toString(36)}`;
    // Each deployment gets its own admin token. The app's data lives in a named volume per run, so it survives container swaps.
    const adminToken = randomBytes(24).toString("base64url");
    addSecret(adminToken);
    const run = await exec(
      "docker",
      ["run", "-d", "--name", name, "--restart", "unless-stopped", ...HARDEN, "-v", `wo-data-${runId.slice(0, 8)}:/app/data`, "-e", `ADMIN_TOKEN=${adminToken}`, "--label", "wo.managed=1", "--label", `wo.run=${runId}`, "-p", "127.0.0.1::3000", tag],
      { timeoutMs: 60_000, label: "Start container" },
    );
    if (!run.passed) return { result: run, deployment: null };
    const containerId = run.output.trim().split("\n").pop()!.trim();
    const port = await exec("docker", ["port", name, "3000/tcp"], { timeoutMs: 15_000, label: "docker port" });
    const m = port.output.match(/127\.0\.0\.1:(\d+)/);
    if (!m) {
      await this.stop(name);
      return { result: { ...port, passed: false, output: `Could not read the published port.\n${port.output}` }, deployment: null };
    }
    const url = `http://127.0.0.1:${m[1]}`;
    // Health check: up to 30 s for GET /healthz to return 200.
    const started = Date.now();
    let lastErr = "";
    while (Date.now() - started < 30_000) {
      try {
        const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(3000) });
        if (res.status === 200) {
          return {
            result: { label: "Deploy + health check", command: `docker run ${tag} -> GET ${url}/healthz`, exitCode: 0, durationMs: Date.now() - started, output: `Container ${name} healthy at ${url}`, passed: true },
            deployment: { containerId, containerName: name, image: tag, url, deployedAt: new Date().toISOString(), attempt, stoppedAt: null, adminToken },
          };
        }
        lastErr = `GET /healthz returned ${res.status}`;
      } catch (err) {
        lastErr = String(err);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    const logs = await exec("docker", ["logs", "--tail", "80", name], { timeoutMs: 10_000, label: "logs" });
    await this.stop(name);
    return {
      result: { label: "Deploy + health check", command: `docker run ${tag} -> GET ${url}/healthz`, exitCode: 1, durationMs: Date.now() - started, output: `Health check failed after 30 s (${lastErr}). Container removed.\n--- container logs ---\n${logs.output}`, passed: false },
      deployment: null,
    };
  }

  async smoke(d: Deployment, checks: SmokeCheck[]): Promise<ExecResult[]> {
    const results: ExecResult[] = [];
    for (const c of checks) {
      const started = Date.now();
      let passed = false;
      let detail = "";
      try {
        if (!c.path.startsWith("/")) throw new Error("path must start with /");
        const res = await fetch(`${d.url}${c.path}`, {
          method: c.method,
          headers: {
            ...(c.jsonBody ? { "Content-Type": "application/json" } : {}),
            ...(c.asAdmin && d.adminToken ? { Authorization: `Bearer ${d.adminToken}` } : {}),
          },
          body: c.method !== "GET" && c.jsonBody ? c.jsonBody : undefined,
          // Never follow redirects: a 302 must be checked as a 302, not as the page it points to.
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        const location = res.headers.get("location");
        const body = (await res.text()).slice(0, 2000);
        passed = res.status === c.expectStatus && (!c.expectBodyContains || body.includes(c.expectBodyContains));
        detail = `status ${res.status} (expected ${c.expectStatus})${location ? `, Location: ${location}` : ""}${c.expectBodyContains ? `, body ${body.includes(c.expectBodyContains) ? "contains" : "does NOT contain"} "${c.expectBodyContains}"` : ""}\n${body.slice(0, 500)}`;
      } catch (err) {
        detail = `Request failed: ${String(err)}`;
      }
      results.push({ label: `Smoke: ${c.name}`, command: `${c.method} ${c.path}`, exitCode: passed ? 0 : 1, durationMs: Date.now() - started, output: detail, passed });
    }
    return results;
  }

  async stop(containerName: string) {
    const r = await exec("docker", ["rm", "-f", containerName], { timeoutMs: 30_000, label: "remove container" });
    if (!r.passed) log.warn("sandbox.stop_failed", { containerName, out: r.output.slice(-300) });
  }

  async isRunning(containerName: string) {
    const r = await exec("docker", ["inspect", "-f", "{{.State.Running}}", containerName], { timeoutMs: 10_000, label: "inspect" });
    return r.passed && r.output.trim() === "true";
  }

  async removeImage(tag: string) {
    await exec("docker", ["rmi", "-f", tag], { timeoutMs: 60_000, label: "rmi" });
  }
}

/** Used when Docker is not available: nothing is executed, and the pipeline labels results [Simulated]. */
export class NoSandbox implements Sandbox {
  async available() {
    return false;
  }
  private none(label: string): ExecResult {
    return { label, command: "-", exitCode: null, durationMs: 0, output: "Execution is off (Docker not available).", passed: false };
  }
  async build() {
    return this.none("Build image");
  }
  async test(_t: string, label: string) {
    return this.none(label);
  }
  async deploy() {
    return { result: this.none("Deploy"), deployment: null };
  }
  async smoke() {
    return [];
  }
  async stop() {}
  async isRunning() {
    return false;
  }
  async removeImage() {}
}
