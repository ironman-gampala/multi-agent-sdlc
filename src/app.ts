import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Auth, AuthError, requireUser } from "./auth.js";
import type { Config } from "./config.js";
import { log } from "./logger.js";
import { UserError, type Decision, type Orchestrator } from "./orchestrator.js";
import { runToMarkdown } from "./report.js";
import type { RunStore } from "./store.js";
import type { Run } from "./types.js";
import { DOCKERFILE, DOCKERIGNORE, WorkspaceError } from "./workspace.js";
import { zip } from "./zip.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, "..", "public");

/** Board-sized view of a run: card metadata without the large artifacts. */
export function liteRun(run: Run) {
  return {
    id: run.id,
    idea: run.idea,
    status: run.status,
    currentStage: run.currentStage,
    mode: run.mode,
    model: run.model,
    models: run.models,
    execution: run.execution,
    approvalMode: run.approvalMode,
    budgetUsd: run.budgetUsd,
    costUsd: run.costUsd,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    reworkCycles: run.reworkCycles,
    finalSummary: run.finalSummary,
    deployment: run.deployment,
    canResume: ["interrupted", "failed", "blocked"].includes(run.status),
    hasCode: (run.blackboard?.codeVersion ?? 0) > 0,
    pendingApproval: run.pendingApproval,
    supervisorCostUsd: run.supervisorCostUsd,
    messageCount: run.messages.length,
    lastDecision: run.decisions[run.decisions.length - 1] ?? null,
    lastEvent: run.events[run.events.length - 1] ?? null,
    tasks: run.tasks.map((t) => ({
      id: t.id,
      stage: t.stage,
      mode: t.mode,
      model: t.model,
      attempt: t.attempt,
      status: t.status,
      reason: t.reason,
      simulated: t.simulated,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      error: t.error,
      costUsd: t.costUsd,
      execPassed: t.exec.filter((e) => e.passed).length,
      execFailed: t.exec.filter((e) => !e.passed).length,
      toolCalls: t.steps.filter((s) => s.kind === "tool").length,
      messages: t.steps.filter((s) => s.kind === "message" && s.name !== "inbox").length,
      lastStep: t.steps[t.steps.length - 1] ?? null,
      verdict: t.output?.verdict ?? t.output?.releaseStatus ?? null,
      nextOwner: t.output?.handoff.nextOwnerRequiredAction ?? null,
    })),
  };
}

type Handler = (req: Request, res: Response) => unknown;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);

export function createApp(cfg: Config, store: RunStore, pipeline: Orchestrator, auth: Auth) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
    const started = Date.now();
    res.on("finish", () => {
      if (req.path === "/healthz" || req.path === "/api/events") return;
      log.info("http", { method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started, user: req.user?.id });
    });
    next();
  });

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.get("/readyz", (_req, res) => res.json({ ok: true, mode: cfg.llmMode, activeRuns: pipeline.activeCount }));

  // CSRF defence: every state-changing API call must be JSON (a cross-site form
  // cannot send that without a CORS preflight), on top of SameSite=Lax cookies.
  app.use("/api", (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD" && !req.is("application/json")) {
      return res.status(415).json({ error: "Send JSON (Content-Type: application/json)." });
    }
    next();
  });
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  if (cfg.secureCookies) {
    app.use((_req, res, next) => {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
      next();
    });
  }
  app.use("/api", express.json({ limit: "256kb" }));
  app.use("/api", auth.middleware);

  // ---- auth ----
  const attempts = new Map<string, number[]>();
  const limitAuth = (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const recent = (attempts.get(key) ?? []).filter((t) => Date.now() - t < 5 * 60_000);
    if (recent.length >= 10) return res.status(429).json({ error: "Too many attempts. Wait a few minutes." });
    attempts.set(key, [...recent, Date.now()]);
    next();
  };
  const str = (v: unknown) => (typeof v === "string" ? v : "");

  app.get("/api/auth/me", (req, res) => res.json({ user: req.user ?? null, signupOpen: auth.signupOpen() }));
  app.post("/api/auth/signup", limitAuth, wrap(async (req, res) => {
    const user = await auth.signup(str(req.body?.email), str(req.body?.password));
    auth.createSession(res, user);
    res.status(201).json({ user });
  }));
  app.post("/api/auth/login", limitAuth, wrap(async (req, res) => {
    const user = await auth.login(str(req.body?.email), str(req.body?.password));
    auth.createSession(res, user);
    res.json({ user });
  }));
  app.post("/api/auth/logout", (req, res) => {
    auth.destroySession(req, res);
    res.json({ ok: true });
  });

  app.get("/api/config", (_req, res) => {
    res.json({
      mode: cfg.llmMode,
      provider: cfg.provider,
      model: cfg.llmMode === "live" ? cfg.model : "mock",
      models: cfg.llmMode === "live" ? cfg.models : null,
      execution: cfg.execution,
      maxIdeaChars: cfg.maxIdeaChars,
      maxReworkCycles: cfg.maxReworkCycles,
      defaultBudgetUsd: cfg.defaultBudgetUsd,
      maxBudgetUsd: cfg.maxBudgetUsd,
      allowedDeps: cfg.allowedDeps,
    });
  });

  // ---- runs (all scoped to the signed-in user) ----
  app.use("/api/runs", requireUser);
  app.use("/api/events", requireUser);

  const own = (req: Request, res: Response): Run | undefined => {
    const run = store.getForUser(String(req.params.id), req.user!.id);
    if (!run) res.status(404).json({ error: "not found" });
    return run;
  };

  app.get("/api/runs", (req, res) => {
    res.json({ runs: store.listForUser(req.user!.id).map(liteRun) });
  });

  const starts = new Map<string, number[]>();
  app.post("/api/runs", (req, res) => {
    const idea = str(req.body?.idea).trim();
    if (idea.length < 3) return res.status(400).json({ error: "Describe the idea in at least 3 characters." });
    if (idea.length > cfg.maxIdeaChars) return res.status(400).json({ error: `The idea is longer than ${cfg.maxIdeaChars} characters.` });
    const approvalMode = req.body?.approvalMode === "manual" ? "manual" : "auto";
    const budgetRaw = req.body?.budgetUsd;
    const budgetUsd = budgetRaw === undefined || budgetRaw === null || budgetRaw === "" ? cfg.defaultBudgetUsd : Number(budgetRaw);
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > cfg.maxBudgetUsd) {
      return res.status(400).json({ error: `Budget must be between $0.01 and $${cfg.maxBudgetUsd}.` });
    }
    const key = req.user!.id;
    const recent = (starts.get(key) ?? []).filter((t) => Date.now() - t < 60_000);
    if (recent.length >= 5) return res.status(429).json({ error: "Too many runs started in the last minute. Try again shortly." });
    starts.set(key, [...recent, Date.now()]);
    const run = pipeline.createRun(req.user!.id, idea, { approvalMode, budgetUsd });
    res.status(201).json({ run: liteRun(run) });
  });

  app.get("/api/runs/:id", (req, res) => {
    const run = own(req, res);
    if (run) res.json({ run });
  });

  app.get("/api/runs/:id/report.md", (req, res) => {
    const run = own(req, res);
    if (!run) return;
    res.type("text/markdown").setHeader("Content-Disposition", `inline; filename="run-${run.id}.md"`);
    res.send(runToMarkdown(run));
  });

  app.get("/api/runs/:id/trace", (req, res) => {
    const run = own(req, res);
    if (run) res.json({ spans: pipeline.tracer.list(run.id), exporting: pipeline.tracer.exporting });
  });

  // The run's generated project as a .zip: every file the agents wrote, plus the
  // Dockerfile the orchestrator builds it with, the run report, and how to run it.
  app.get("/api/runs/:id/download.zip", wrap(async (req, res) => {
    const run = own(req, res);
    if (!run) return;
    const ws = pipeline.workspace(run.id);
    const files = await ws.list();
    if (!files.length) return res.status(404).json({ error: "This run has no code yet. The Engineer writes it." });
    const slug = run.idea.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
    const folder = `${slug}-${run.id.slice(0, 8)}`;
    const status = { deployed: "released and running", deployed_simulated: "released (simulated)", blocked: "blocked", failed: "failed", interrupted: "interrupted", awaiting_approval: "waiting for approval", running: "still running", queued: "queued" }[run.status] ?? run.status;
    const howTo = [
      `# ${run.idea.split("\n")[0].slice(0, 100)}`,
      "",
      `Generated by Multi-Agent SDLC, run ${run.id}. Status when downloaded: ${status}.`,
      run.blackboard.gates.qa === run.blackboard.codeVersion && run.blackboard.gates.qa !== null ? "QA passed this exact code version with real tests." : "QA has not passed this exact code version, so treat it as work in progress.",
      "",
      "## Run it",
      "",
      "```bash",
      "npm install",
      "npm test                 # the Engineer's tests",
      "node --test qa_tests/    # QA's tests (if present)",
      "PORT=3000 ADMIN_TOKEN=change-me npm start",
      "```",
      "",
      "Or with Docker:",
      "",
      "```bash",
      `docker build -t ${slug || "app"} .`,
      `docker run -p 3000:3000 -e ADMIN_TOKEN=change-me ${slug || "app"}`,
      "```",
      "",
      "`RUN_REPORT.md` has the spec, each agent's work, test results and handoff packets.",
      "",
    ].join("\n");
    const entries = [
      ...(await Promise.all(files.map(async (f) => ({ path: `${folder}/${f.path}`, data: Buffer.from(await ws.read(f.path)) })))),
      { path: `${folder}/Dockerfile`, data: Buffer.from(DOCKERFILE) },
      { path: `${folder}/.dockerignore`, data: Buffer.from(DOCKERIGNORE) },
      { path: `${folder}/HOW_TO_RUN.md`, data: Buffer.from(howTo) },
      { path: `${folder}/RUN_REPORT.md`, data: Buffer.from(runToMarkdown(run)) },
    ];
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${folder}.zip"`);
    res.send(zip(entries));
  }));

  app.get("/api/runs/:id/files", wrap(async (req, res) => {
    const run = own(req, res);
    if (run) res.json({ files: await pipeline.workspace(run.id).list() });
  }));

  app.get("/api/runs/:id/file", wrap(async (req, res) => {
    const run = own(req, res);
    if (!run) return;
    try {
      res.type("text/plain").send(await pipeline.workspace(run.id).read(str(req.query.path)));
    } catch (err) {
      res.status(err instanceof WorkspaceError ? 400 : 404).json({ error: "file not found" });
    }
  }));

  app.post("/api/runs/:id/cancel", (req, res) => {
    const run = own(req, res);
    if (run) res.json({ cancelled: pipeline.cancel(run.id) });
  });

  app.post("/api/runs/:id/resume", (req, res) => {
    const run = own(req, res);
    if (!run) return;
    const extra = Number(req.body?.extraBudgetUsd ?? 0);
    if (!Number.isFinite(extra) || extra < 0 || extra > cfg.maxBudgetUsd) return res.status(400).json({ error: "Invalid extra budget." });
    res.json({ run: liteRun(pipeline.resume(run.id, extra)) });
  });

  app.post("/api/runs/:id/decision", (req, res) => {
    const run = own(req, res);
    if (!run) return;
    const action = req.body?.action;
    let d: Decision;
    if (action === "approve") d = { action, note: str(req.body?.note).slice(0, 2000) || undefined };
    else if (action === "send_back") {
      const note = str(req.body?.note).trim();
      if (!note) return res.status(400).json({ error: "Say what should change." });
      d = { action, note: note.slice(0, 4000) };
    } else if (action === "edit") {
      const md = str(req.body?.artifactMarkdown);
      if (!md.trim() || md.length > 100_000) return res.status(400).json({ error: "The edited artifact is empty or too long." });
      d = { action, artifactMarkdown: md, note: str(req.body?.note).slice(0, 2000) || undefined };
    } else return res.status(400).json({ error: "action must be approve, send_back or edit" });
    res.json({ run: liteRun(pipeline.decide(run.id, d)) });
  });

  app.post("/api/runs/:id/deployment/stop", wrap(async (req, res) => {
    const run = own(req, res);
    if (run) res.json({ run: liteRun(await pipeline.stopDeployment(run.id)) });
  }));

  // Server-Sent Events: each user only receives their own runs.
  app.get("/api/events", (req, res) => {
    const userId = req.user!.id;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 3000\n\n`);
    const send = (run: Run) => {
      if (run.userId === userId) res.write(`event: run\ndata: ${JSON.stringify(liteRun(run))}\n\n`);
    };
    const ping = setInterval(() => res.write(`: ping\n\n`), 25_000);
    store.on("run", send);
    req.on("close", () => {
      clearInterval(ping);
      store.off("run", send);
    });
  });

  app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));
  app.use(express.static(PUBLIC_DIR, { index: "index.html", maxAge: "1m" }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AuthError) return res.status(err.status).json({ error: err.message });
    if (err instanceof UserError) return res.status(409).json({ error: err.message });
    const status = typeof err === "object" && err && "status" in err && typeof err.status === "number" ? err.status : 500;
    if (status >= 500) log.error("http.error", { err: String(err) });
    res.status(status).json({ error: status >= 500 ? "internal error" : "bad request" });
  });

  return app;
}
