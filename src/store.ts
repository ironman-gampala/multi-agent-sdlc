import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Run } from "./types.js";
import { log } from "./logger.js";

const ID_RE = /^[a-z0-9-]{8,64}$/;

/**
 * File-backed run store. Each run is one JSON file, written atomically
 * (write temp file, then rename) so a crash never leaves a half-written run.
 * Emits "run" whenever a run changes so the SSE endpoint can push it live.
 */
export class RunStore extends EventEmitter {
  private runs = new Map<string, Run>();
  private writes = new Map<string, Promise<void>>();

  constructor(private dir: string) {
    super();
    this.setMaxListeners(0);
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const file of await readdir(this.dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const run = JSON.parse(await readFile(path.join(this.dir, file), "utf8")) as Run;
        // A run still in flight when the process stopped cannot resume mid-call.
        if (run.status === "running" || run.status === "queued") {
          run.status = "interrupted";
          for (const t of run.tasks) if (t.status === "running" || t.status === "queued") t.status = "error";
          run.events.push({ at: new Date().toISOString(), kind: "error", message: "Server restarted while this run was in progress. Start it again." });
          await this.save(run);
        }
        this.runs.set(run.id, run);
      } catch (err) {
        log.warn("store.load_failed", { file, err: String(err) });
      }
    }
    log.info("store.loaded", { runs: this.runs.size, dir: this.dir });
  }

  list(): Run[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Run | undefined {
    return ID_RE.test(id) ? this.runs.get(id) : undefined;
  }

  async save(run: Run): Promise<void> {
    if (!ID_RE.test(run.id)) throw new Error("invalid run id");
    run.updatedAt = new Date().toISOString();
    this.runs.set(run.id, run);
    this.emit("run", run);
    // Serialise writes per run so an older snapshot can never overwrite a newer one.
    const prev = this.writes.get(run.id) ?? Promise.resolve();
    const snapshot = JSON.stringify(run, null, 2);
    const next = prev.then(async () => {
      const file = path.join(this.dir, `${run.id}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot);
      await rename(tmp, file);
    });
    this.writes.set(run.id, next.catch((err) => log.error("store.write_failed", { runId: run.id, err: String(err) })));
    await next;
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.writes.values()]);
  }
}
