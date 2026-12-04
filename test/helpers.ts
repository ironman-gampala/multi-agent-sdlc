import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, type Config } from "../src/config.js";
import { Pipeline } from "../src/pipeline.js";
import { RunStore } from "../src/store.js";
import type { AgentRunner } from "../src/agents/runner.js";
import type { Run } from "../src/types.js";

export async function setup(runner: AgentRunner, over: Partial<Config> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "wo-"));
  const cfg = { ...loadConfig({ LLM_MODE: "mock", DATA_DIR: dir }), ...over };
  const store = new RunStore(dir);
  await store.init();
  return { cfg, store, dir, pipeline: new Pipeline(cfg, store, runner) };
}

export function waitDone(store: RunStore, id: string, ms = 5000): Promise<Run> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const r = store.get(id);
      if (r && !["queued", "running"].includes(r.status)) {
        store.off("run", check);
        clearTimeout(t);
        resolve(r);
      }
    };
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    store.on("run", check);
    check();
  });
}

