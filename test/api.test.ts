import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { MockRunner } from "../src/agents/runner.js";
import { setup, waitDone } from "./helpers.js";

async function serve(over = {}) {
  const ctx = await setup(new MockRunner(0), over);
  const server = createApp(ctx.cfg, ctx.store, ctx.pipeline).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { ...ctx, base, close: () => new Promise((r) => server.close(r)) };
}

test("POST /api/runs validates input and starts a run", async () => {
  const s = await serve();
  try {
    const post = (body: unknown) => fetch(`${s.base}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post({ idea: "" })).status, 400);
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ idea: "x".repeat(s.cfg.maxIdeaChars + 1) })).status, 400);
    const ok = await post({ idea: "create an ecommerce site" });
    assert.equal(ok.status, 201);
    const { run } = await ok.json();
    await waitDone(s.store, run.id);

    const full = await (await fetch(`${s.base}/api/runs/${run.id}`)).json();
    assert.equal(full.run.status, "deployed_simulated");
    const report = await fetch(`${s.base}/api/runs/${run.id}/report.md`);
    assert.match(report.headers.get("content-type") ?? "", /markdown/);
    assert.match(await report.text(), /## 4\. SRE/);
    assert.equal((await fetch(`${s.base}/api/runs/not-a-run`)).status, 404);
    assert.equal((await fetch(`${s.base}/api/runs/../../etc/passwd`)).status, 404);
  } finally {
    s.store.removeAllListeners();
    await s.close();
  }
});

test("rate limit: more than 5 runs a minute from one client gets 429", async () => {
  const s = await serve();
  try {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${s.base}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idea: `idea ${i}` }) });
      codes.push(r.status);
    }
    assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
  } finally {
    await s.close();
  }
});

test("APP_TOKEN protects /api but not health checks or static files", async () => {
  const s = await serve({ appToken: "secret-token" });
  try {
    assert.equal((await fetch(`${s.base}/api/runs`)).status, 401);
    assert.equal((await fetch(`${s.base}/api/runs`, { headers: { Authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(`${s.base}/api/runs`, { headers: { Authorization: "Bearer secret-token" } })).status, 200);
    assert.equal((await fetch(`${s.base}/healthz`)).status, 200);
    const page = await fetch(`${s.base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  } finally {
    await s.close();
  }
});

test("SSE stream pushes run updates", async () => {
  const s = await serve();
  const ctrl = new AbortController();
  try {
    const res = await fetch(`${s.base}/api/events`, { signal: ctrl.signal });
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    await fetch(`${s.base}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idea: "sse idea" }) });
    let text = "";
    while (!text.includes("event: run")) text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /"idea":"sse idea"/);
    assert.doesNotMatch(text, /artifactMarkdown/, "board events must not carry full artifacts");
  } finally {
    ctrl.abort();
    await s.close();
  }
});
