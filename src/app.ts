import express, { type NextFunction, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { log } from "./logger.js";
import type { Pipeline } from "./pipeline.js";
import { runToMarkdown } from "./report.js";
import type { RunStore } from "./store.js";
import type { Run } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, "..", "public");

/** Board-sized view of a run: card metadata without the (large) artifacts. */
export function liteRun(run: Run) {
  return {
    id: run.id,
    idea: run.idea,
    status: run.status,
    currentStage: run.currentStage,
    mode: run.mode,
    model: run.model,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    reworkCycles: run.reworkCycles,
    finalSummary: run.finalSummary,
    lastEvent: run.events[run.events.length - 1] ?? null,
    tasks: run.tasks.map((t) => ({
      id: t.id,
      stage: t.stage,
      attempt: t.attempt,
      status: t.status,
      reason: t.reason,
      simulated: t.simulated,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      error: t.error,
      verdict: t.output && "verdict" in t.output ? t.output.verdict : null,
      releaseStatus: t.output && "releaseStatus" in t.output ? t.output.releaseStatus : null,
      nextOwner: t.output?.handoff.nextOwnerRequiredAction ?? null,
    })),
  };
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createApp(cfg: Config, store: RunStore, pipeline: Pipeline) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:");
    const started = Date.now();
    res.on("finish", () => {
      if (req.path === "/healthz" || req.path === "/api/events") return;
      log.info("http", { method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started });
    });
    next();
  });

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.get("/readyz", (_req, res) => res.json({ ok: true, mode: cfg.llmMode, activeRuns: pipeline.activeCount }));

  // Optional bearer token for every /api route (set APP_TOKEN when hosting publicly).
  // EventSource cannot send headers, so /api/events also accepts ?token=.
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (!cfg.appToken) return next();
    const header = req.header("authorization") ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : typeof req.query.token === "string" ? req.query.token : "";
    if (given && safeEqual(given, cfg.appToken)) return next();
    res.status(401).json({ error: "unauthorized" });
  });

  app.use("/api", express.json({ limit: "64kb" }));

  app.get("/api/config", (_req, res) => {
    res.json({
      mode: cfg.llmMode,
      model: cfg.llmMode === "live" ? cfg.model : "mock",
      maxIdeaChars: cfg.maxIdeaChars,
      maxReworkCycles: cfg.maxReworkCycles,
      authRequired: Boolean(cfg.appToken),
    });
  });

  app.get("/api/runs", (_req, res) => {
    res.json({ runs: store.list().slice(0, 100).map(liteRun) });
  });

  // Simple per-client limit on starting runs: each run makes several model calls.
  const starts = new Map<string, number[]>();
  app.post("/api/runs", async (req, res) => {
    const idea = typeof req.body?.idea === "string" ? req.body.idea.trim() : "";
    if (idea.length < 3) return res.status(400).json({ error: "Describe the idea in at least 3 characters." });
    if (idea.length > cfg.maxIdeaChars) return res.status(400).json({ error: `The idea is longer than ${cfg.maxIdeaChars} characters.` });

    const key = req.ip ?? "unknown";
    const recent = (starts.get(key) ?? []).filter((t) => Date.now() - t < 60_000);
    if (recent.length >= 5) return res.status(429).json({ error: "Too many runs started in the last minute. Try again shortly." });
    starts.set(key, [...recent, Date.now()]);

    const run = await pipeline.createRun(idea);
    res.status(201).json({ run: liteRun(run) });
  });

  app.get("/api/runs/:id", (req, res) => {
    const run = store.get(req.params.id);
    if (!run) return res.status(404).json({ error: "not found" });
    res.json({ run });
  });

  app.get("/api/runs/:id/report.md", (req, res) => {
    const run = store.get(req.params.id);
    if (!run) return res.status(404).json({ error: "not found" });
    res.type("text/markdown").setHeader("Content-Disposition", `inline; filename="run-${run.id}.md"`);
    res.send(runToMarkdown(run));
  });

  app.post("/api/runs/:id/cancel", (req, res) => {
    const run = store.get(req.params.id);
    if (!run) return res.status(404).json({ error: "not found" });
    res.json({ cancelled: pipeline.cancel(run.id) });
  });

  // Server-Sent Events: the board subscribes once and gets every run change live.
  app.get("/api/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 3000\n\n`);
    const send = (run: Run) => res.write(`event: run\ndata: ${JSON.stringify(liteRun(run))}\n\n`);
    const ping = setInterval(() => res.write(`: ping\n\n`), 25_000);
    store.on("run", send);
    req.on("close", () => {
      clearInterval(ping);
      store.off("run", send);
    });
  });

  app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));
  app.use(express.static(PUBLIC_DIR, { index: "index.html", maxAge: "5m" }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = typeof err === "object" && err && "status" in err && typeof err.status === "number" ? err.status : 500;
    if (status >= 500) log.error("http.error", { err: String(err) });
    res.status(status).json({ error: status >= 500 ? "internal error" : "bad request" });
  });

  return app;
}
