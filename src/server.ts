import { existsSync } from "node:fs";
import path from "node:path";
import { createApp } from "./app.js";
import { Auth } from "./auth.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { log, setLogLevel } from "./logger.js";
import { Orchestrator } from "./orchestrator.js";
import { Tracer, exportConfigFromEnv, type SpanSink } from "./tracing.js";
import { LangSmithExporter, langSmithConfigFromEnv } from "./langsmith.js";
import { loadSecrets } from "./redact.js";
import { RunStore } from "./store.js";
import { createProviders } from "./llm/index.js";
import { DockerSandbox, NoSandbox, type Sandbox } from "./sandbox.js";

async function main() {
  // Load .env from the working directory if it exists. Real environment
  // variables win over the file (process.loadEnvFile does not overwrite them).
  if (existsSync(".env")) process.loadEnvFile(".env");
  loadSecrets(); // so values from .env are redacted too
  const cfg = loadConfig();
  setLogLevel(cfg.logLevel);

  const db = openDb(path.join(cfg.dataDir, "app.db"));
  const store = new RunStore(db);
  store.recoverInterrupted();
  const auth = new Auth(db, { allowSignup: cfg.allowSignup, secureCookies: cfg.secureCookies });
  auth.pruneExpired();

  let sandbox: Sandbox = new NoSandbox();
  if (cfg.execution === "docker") {
    const docker = new DockerSandbox();
    if (await docker.available()) sandbox = docker;
    else log.warn("sandbox.unavailable", { msg: "Docker is not reachable: code execution is off and results will be [Simulated]" });
  }
  const executionOn = !(sandbox instanceof NoSandbox);

  const traceExport = exportConfigFromEnv(process.env);
  const ls = langSmithConfigFromEnv(process.env);
  const sinks: SpanSink[] = ls ? [new LangSmithExporter(ls)] : [];
  const tracer = new Tracer(db, traceExport, "multi-agent-sdlc", sinks);
  const pipeline = new Orchestrator(cfg, store, await createProviders(cfg), sandbox, executionOn, tracer);
  const app = createApp(cfg, store, pipeline, auth);

  const server = app.listen(cfg.port, () => {
    log.info("server.started", {
      port: cfg.port,
      mode: cfg.llmMode,
      models: cfg.llmMode === "live" ? cfg.models : "mock",
      execution: executionOn ? "docker" : "off",
      traceExport: traceExport ? new URL(traceExport.endpoint).host : "off",
      langsmith: ls ? ls.project : "off",
      users: auth.userCount(),
      signupOpen: auth.signupOpen(),
    });
  });

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("server.stopping", { signal });
    server.close();
    server.closeAllConnections();
    await pipeline.shutdown();
    await tracer.shutdown();
    await new Promise((r) => setTimeout(r, 500)); // let cancelled runs record their state
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

main().catch((err) => {
  log.error("server.fatal", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
