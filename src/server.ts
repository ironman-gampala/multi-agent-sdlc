import { existsSync } from "node:fs";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { log, setLogLevel } from "./logger.js";
import { Pipeline } from "./pipeline.js";
import { RunStore } from "./store.js";
import { createRunner } from "./agents/runner.js";

async function main() {
  // Load .env from the working directory if it exists. Real environment
  // variables win over the file (process.loadEnvFile does not overwrite them).
  if (existsSync(".env")) process.loadEnvFile(".env");
  const cfg = loadConfig();
  setLogLevel(cfg.logLevel);

  const store = new RunStore(cfg.dataDir);
  await store.init();
  const pipeline = new Pipeline(cfg, store, createRunner(cfg));
  const app = createApp(cfg, store, pipeline);

  const server = app.listen(cfg.port, () => {
    log.info("server.started", { port: cfg.port, mode: cfg.llmMode, model: cfg.llmMode === "live" ? cfg.model : "mock", auth: Boolean(cfg.appToken) });
  });

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("server.stopping", { signal });
    server.close();
    server.closeAllConnections();
    await pipeline.shutdown();
    await new Promise((r) => setTimeout(r, 500)); // let cancelled runs record their final state
    await store.flush();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

main().catch((err) => {
  log.error("server.fatal", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
