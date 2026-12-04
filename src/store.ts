import { EventEmitter } from "node:events";
import type { DB } from "./db.js";
import { log } from "./logger.js";
import type { Run } from "./types.js";

const ID_RE = /^[a-z0-9-]{8,64}$/;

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
      const run = JSON.parse(doc) as Run;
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
      (r) => JSON.parse(r.doc) as Run,
    );
  }

  get(id: string): Run | undefined {
    if (!ID_RE.test(id)) return undefined;
    const row = this.db.prepare("SELECT doc FROM runs WHERE id = ?").get(id) as { doc: string } | undefined;
    return row ? (JSON.parse(row.doc) as Run) : undefined;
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
