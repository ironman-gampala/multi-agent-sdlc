import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { Auth } from "../src/auth.js";

import { inflateRawSync } from "node:zlib";
import { setup, waitDone } from "./helpers.js";

/** Reads a zip through its central directory and returns name -> text. */
function readZip(buf: Buffer): Map<string, string> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const body = buf.subarray(start, start + size);
    out.set(name, (method === 8 ? inflateRawSync(body) : body).toString("utf8"));
    p += 46 + nameLen;
  }
  return out;
}

async function serve() {
  const ctx = await setup();
  // setup() adds a user directly; start from an empty user table to test first-user sign-up.
  ctx.db.prepare("DELETE FROM users").run();
  const auth = new Auth(ctx.db, { allowSignup: false, secureCookies: false });
  const server = createApp(ctx.cfg, ctx.store, ctx.pipeline, auth).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { ...ctx, base, close: () => new Promise((r) => server.close(r)) };
}

/** A tiny cookie-keeping client. */
function client(base: string) {
  let cookie = "";
  return async (path: string, init: { method?: string; body?: unknown; json?: boolean } = {}) => {
    const res = await fetch(base + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: { ...(init.json === false ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}) },
      body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return res;
  };
}

test("first user can sign up, then sign-up closes; login and logout work", async () => {
  const s = await serve();
  try {
    const a = client(s.base);
    assert.equal((await (await a("/api/auth/me")).json()).signupOpen, true);
    assert.equal((await a("/api/auth/signup", { body: { email: "bad", password: "longenough1" } })).status, 400);
    assert.equal((await a("/api/auth/signup", { body: { email: "renu@example.com", password: "short" } })).status, 400);
    const res = await a("/api/auth/signup", { body: { email: "renu@example.com", password: "correct horse battery" } });
    assert.equal(res.status, 201);
    assert.match(res.headers.get("set-cookie") ?? "", /HttpOnly/i);
    assert.equal((await (await a("/api/auth/me")).json()).user.email, "renu@example.com");

    const b = client(s.base);
    assert.equal((await b("/api/auth/signup", { body: { email: "other@example.com", password: "correct horse battery" } })).status, 403);
    assert.equal((await b("/api/auth/login", { body: { email: "renu@example.com", password: "wrong password!" } })).status, 401);
    assert.equal((await b("/api/auth/login", { body: { email: "RENU@example.com", password: "correct horse battery" } })).status, 200);

    await a("/api/auth/logout", { body: {} });
    assert.equal((await a("/api/runs")).status, 401);
  } finally {
    await s.close();
  }
});

test("runs are private to their owner", async () => {
  const s = await serve();
  try {
    const auth = new Auth(s.db, { allowSignup: true, secureCookies: false });
    await auth.signup("one@example.com", "correct horse battery");
    await auth.signup("two@example.com", "correct horse battery");
    const one = client(s.base);
    const two = client(s.base);
    await one("/api/auth/login", { body: { email: "one@example.com", password: "correct horse battery" } });
    await two("/api/auth/login", { body: { email: "two@example.com", password: "correct horse battery" } });

    const { run } = await (await one("/api/runs", { body: { idea: "create an ecommerce site" } })).json();
    await waitDone(s.store, run.id);
    assert.equal((await one(`/api/runs/${run.id}`)).status, 200);
    assert.equal((await two(`/api/runs/${run.id}`)).status, 404);
    assert.equal((await two(`/api/runs/${run.id}/report.md`)).status, 404);
    assert.equal((await two(`/api/runs/${run.id}/files`)).status, 404);
    assert.equal((await (await two("/api/runs")).json()).runs.length, 0);

    const files = (await (await one(`/api/runs/${run.id}/files`)).json()).files.map((f: any) => f.path);
    assert.ok(files.includes("src/app.js") && files.includes("qa_tests/cart.test.js"));
    assert.match(await (await one(`/api/runs/${run.id}/file?path=server.js`)).text(), /createApp/);
    assert.equal((await one(`/api/runs/${run.id}/file?path=../../etc/passwd`)).status, 400);
    assert.match(await (await one(`/api/runs/${run.id}/report.md`)).text(), /## 4\. SRE/);

    // The generated project downloads as a zip, for the owner only.
    assert.equal((await two(`/api/runs/${run.id}/download.zip`)).status, 404);
    const dl = await one(`/api/runs/${run.id}/download.zip`);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("content-type"), "application/zip");
    assert.match(dl.headers.get("content-disposition") ?? "", /attachment; filename="create-an-ecommerce-site-[0-9a-f]{8}\.zip"/);
    const entries = readZip(Buffer.from(await dl.arrayBuffer()));
    const names = [...entries.keys()].map((n) => n.replace(/^[^/]+\//, ""));
    for (const f of [...files, "HOW_TO_RUN.md", "RUN_REPORT.md"]) assert.ok(names.includes(f), `zip has ${f}`);
    assert.ok(!names.includes("Dockerfile"));
    const server = [...entries].find(([n]) => n.endsWith("/server.js"))![1];
    assert.equal(server, await (await one(`/api/runs/${run.id}/file?path=server.js`)).text());
  } finally {
    await s.close();
  }
});

test("input validation, CSRF guard and decision API", async () => {
  const s = await serve();
  try {
    const a = client(s.base);
    await a("/api/auth/signup", { body: { email: "renu@example.com", password: "correct horse battery" } });
    assert.equal((await a("/api/runs", { body: { idea: "" } })).status, 400);
    assert.equal((await a("/api/runs", { body: { idea: "x".repeat(s.cfg.maxIdeaChars + 1) } })).status, 400);
    assert.equal((await a("/api/runs", { body: { idea: "ok idea", budgetUsd: 9999 } })).status, 400);
    // A cross-site form post (not JSON) is refused.
    assert.equal((await a("/api/runs", { body: "idea=hack", json: false })).status, 415);

    const { run } = await (await a("/api/runs", { body: { idea: "shop", approvalMode: "manual", budgetUsd: 2 } })).json();
    assert.equal(run.budgetUsd, 2);
    await waitDone(s.store, run.id);
    assert.equal(s.store.get(run.id)!.status, "awaiting_approval");
    assert.equal((await a(`/api/runs/${run.id}/decision`, { body: { action: "send_back", note: "" } })).status, 400);
    assert.equal((await a(`/api/runs/${run.id}/decision`, { body: { action: "approve" } })).status, 200);
    assert.equal((await a(`/api/runs/${run.id}/resume`, { body: {} })).status, 409);
  } finally {
    await s.close();
  }
});

test("SSE only streams the signed-in user's runs", async () => {
  const s = await serve();
  const ctrl = new AbortController();
  try {
    const auth = new Auth(s.db, { allowSignup: true, secureCookies: false });
    await auth.signup("one@example.com", "correct horse battery");
    const other = await auth.signup("two@example.com", "correct horse battery");
    const one = client(s.base);
    await one("/api/auth/login", { body: { email: "one@example.com", password: "correct horse battery" } });
    const res = await one("/api/events");
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    s.pipeline.createRun(other.id, "someone else's idea");
    await one("/api/runs", { body: { idea: "my idea" } });
    let text = "";
    while (!text.includes("event: run")) text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /"idea":"my idea"/);
    assert.doesNotMatch(text, /someone else/);
    assert.doesNotMatch(text, /artifactMarkdown/);
    reader.cancel();
  } finally {
    ctrl.abort();
    await s.close();
  }
});

test("health checks and the page are public, with a strict CSP", async () => {
  const s = await serve();
  try {
    assert.equal((await fetch(`${s.base}/healthz`)).status, 200);
    const page = await fetch(`${s.base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.equal((await fetch(`${s.base}/api/runs`)).status, 401);
  } finally {
    await s.close();
  }
});
