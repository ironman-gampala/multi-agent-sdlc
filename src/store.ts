import { EventEmitter } from "node:events";
import type { DB } from "./db.js";
import { log } from "./logger.js";
import type { Run } from "./types.js";

const ID_RE = /^[a-z0-9-]{8,64}$/;

/** Fills fields added after a run was stored, so older runs still open on the board. */
function upgrade(raw: string): Run {
  const r = JSON.parse(raw) as Run & { state?: unknown };
  r.models ??= { supervisor: r.model, pm: r.model, engineer: r.model, qa: r.model, sre: r.model };
  r.messages ??= [];
  r.decisions ??= [];
  r.supervisorCostUsd ??= 0;
  r.pendingApproval ??= null;
  r.blackboard ??= {
    notes: [],
    spec: null,
    engineerNotes: null,
    qaReport: null,
    srePlan: null,
    codeVersion: 0,
    qaTestsVersion: 0,
    gates: { pm: false, engineer: null, qa: null, sre: false },
    imageTag: null,
    feedback: {},
  };
  for (const t of r.tasks) {
    t.mode ??= "main";
    t.steps ??= [];
    t.model ??= r.model;
  }
  return r;
}

/**
 * SQLite-backed run store. Each run is one row (indexed columns + the full
 * run document as JSON). Emits "run" on every save so the SSE endpoint can
 * push it live to the run's owner.
 */
export class RunStore extends EventEmitter {
  constructor(private db: DB) {
    super();
    this.setMaxListeners(0);
  }

  /** Runs that were mid-flight when the process stopped cannot resume mid-call. */
  recoverInterrupted(): number {
    const rows = this.db.prepare("SELECT doc FROM runs WHERE status IN ('running','queued')").all() as { doc: string }[];
    for (const { doc } of rows) {
      const run = upgrade(doc);
      run.status = "interrupted";
      for (const t of run.tasks) if (t.status === "running") (t.status = "error"), (t.error = "Interrupted by a server restart");
      run.events.push({ at: new Date().toISOString(), kind: "error", message: "Server restarted while this run was in progress. Press Resume to continue from the stage that was running." });
      this.save(run);
    }
    if (rows.length) log.warn("store.recovered_interrupted", { runs: rows.length });
    return rows.length;
  }

  listForUser(userId: string, limit = 100): Run[] {
    return (this.db.prepare("SELECT doc FROM runs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?").all(userId, limit) as { doc: string }[]).map(
      (r) => upgrade(r.doc),
    );
  }

  get(id: string): Run | undefined {
    if (!ID_RE.test(id)) return undefined;
    const row = this.db.prepare("SELECT doc FROM runs WHERE id = ?").get(id) as { doc: string } | undefined;
    return row ? upgrade(row.doc) : undefined;
  }

  getForUser(id: string, userId: string): Run | undefined {
    const run = this.get(id);
    return run && run.userId === userId ? run : undefined;
  }

  save(run: Run): void {
    if (!ID_RE.test(run.id)) throw new Error("invalid run id");
    run.updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (id, user_id, status, created_at, updated_at, doc) VALUES (@id, @userId, @status, @createdAt, @updatedAt, @doc)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, doc = excluded.doc`,
      )
      .run({ id: run.id, userId: run.userId, status: run.status, createdAt: run.createdAt, updatedAt: run.updatedAt, doc: JSON.stringify(run) });
    this.emit("run", run);
  }
}
