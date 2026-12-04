import type { Conversation, ConversationOptions, LlmProvider, ToolResult, Turn, TurnInput } from "./types.js";

// Offline stand-ins for every agent, used without an API key and in tests.
// They behave like real tool-using agents: they call the same tools, read the
// real results, and decide from them. The Engineer's first build has a real bug
// (it accepts a cart quantity of 0) that QA's real test catches, so the rework
// loop is driven by an actual failing test. The supervisor first tries an
// illegal move, so the guardrails are visible on every simulated run.

export type Call = { name: string; args: Record<string, unknown> };
export type Step = { text?: string; calls: Call[] };
export type Script = (kickoff: string) => Generator<Step, void, ToolResult[]>;

export const call = (name: string, args: Record<string, unknown> = {}): Step => ({ calls: [{ name, args }] });
export const handoff = (stage: string, next: string) => ({
  stageCompleted: stage,
  keyArtifactsDecisions: [],
  assumptionsConstraints: ["[Simulated] Produced by the offline mock agent"],
  openRisksEdgeCases: [],
  nextOwnerRequiredAction: next,
});
const res = (r: ToolResult[]) => r[0]?.result as any;

const SPEC = `> **[Simulated]** Written by the offline mock agent.

# Spec: mini shop

## Scope
- In: catalog (R1), cart (R2), validation (R3). Out: payments, accounts.

## Acceptance criteria
- **AC1** (R1) Given the shop, When I GET /api/products, Then 200 with products (id, name, price).
- **AC2** (R2) Given a product, When I POST /api/cart {productId, quantity 1-99}, Then 201 with the cart total.
- **AC3** (R3) Given quantity < 1 or an unknown product, When I POST /api/cart, Then 400.
`;

function appJs(fixed: boolean) {
  return `const http = require("node:http");

const products = [
  { id: "p1", name: "Ceramic Mug", price: 12.5 },
  { id: "p2", name: "Tote Bag", price: 18 },
  { id: "p3", name: "Notebook", price: 6.25 },
];

function createApp() {
  const cart = new Map();
  return http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/healthz") return send(200, { ok: true });
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<!doctype html><title>Mini shop</title><h1>Mini shop</h1>");
    }
    if (req.method === "GET" && req.url === "/api/products") return send(200, { products });
    if (req.method === "POST" && req.url === "/api/cart") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        let body;
        try { body = JSON.parse(raw || "{}"); } catch { return send(400, { error: "invalid JSON" }); }
        const product = products.find((p) => p.id === body.productId);
        if (!product) return send(400, { error: "unknown product" });
        const q = Number(body.quantity);
        if (${fixed ? "!Number.isInteger(q) || q < 1 || q > 99" : "!Number.isInteger(q) || q > 99"}) return send(400, { error: "quantity must be 1 to 99" });
        cart.set(product.id, (cart.get(product.id) || 0) + q);
        const total = [...cart].reduce((s, [id, n]) => s + products.find((p) => p.id === id).price * n, 0);
        send(201, { items: Object.fromEntries(cart), total });
      });
      return;
    }
    send(404, { error: "not found" });
  });
}

module.exports = { createApp, products };
`;
}

const SERVER_JS = `const { createApp } = require("./src/app");
const port = Number(process.env.PORT || 3000);
createApp().listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "listening", port })));
`;

const ENGINEER_TEST = `const test = require("node:test");
const assert = require("node:assert");
const { createApp } = require("../src/app");

test("AC1 lists products", async () => {
  const server = createApp().listen(0);
  const { port } = server.address();
  const res = await fetch(\`http://127.0.0.1:\${port}/api/products\`);
  assert.equal(res.status, 200);
  assert.ok((await res.json()).products.length >= 1);
  server.close();
});
`;

const QA_TEST = `const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { spawn } = require("node:child_process");

const PORT = 3100 + Math.floor(Math.random() * 500);
const base = \`http://127.0.0.1:\${PORT}\`;
let child;

test.before(async () => {
  child = spawn(process.execPath, ["server.js"], { cwd: path.resolve(__dirname, ".."), env: { ...process.env, PORT: String(PORT) }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + "/healthz")).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
test.after(() => child.kill());

const post = (body) => fetch(base + "/api/cart", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("AC2 adds a product to the cart", async () => {
  const res = await post({ productId: "p1", quantity: 2 });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).total, 25);
});
test("AC3 rejects quantity 0", async () => {
  assert.equal((await post({ productId: "p1", quantity: 0 })).status, 400);
});
test("AC3 rejects an unknown product", async () => {
  assert.equal((await post({ productId: "nope", quantity: 1 })).status, 400);
});
`;

export const gate = (item: string, status = "pass") => [{ item, status, note: "[Simulated] mock agent" }];

export const SCRIPTS: Record<string, Script> = {
  *supervisor(kickoff) {
    let state = kickoff;
    let triedIllegal = false;
    let didParallel = false;
    for (let i = 0; i < 25; i++) {
      const allowed = (state.match(/Allowed now: (.*)\./)?.[1] ?? "").split(", ");
      let step: Step;
      if (!triedIllegal) {
        triedIllegal = true;
        step = { text: "Plan: groom first, then build and prep tests in parallel, validate, deploy.", calls: [{ name: "assign", args: { agent: "sre", instructions: "Deploy now." } }] };
      } else if (allowed.includes("complete_run")) step = call("complete_run", { summary: "Released after real tests and a healthy deployment." });
      else if (allowed.includes("assign_parallel [engineer + qa prep]") && !didParallel) {
        didParallel = true;
        step = call("assign_parallel", {
          assignments: [
            { agent: "engineer", mode: "main", instructions: "Build the spec. Run your tests until green." },
            { agent: "qa", mode: "prep", instructions: "Write black-box tests from the spec while the Engineer builds." },
          ],
        });
      } else if (allowed.includes("assign pm")) step = call("assign", { agent: "pm", instructions: "Groom the idea into a spec with acceptance criteria." });
      else if (allowed.includes("assign engineer")) step = call("assign", { agent: "engineer", instructions: "Fix the open QA/SRE findings, then re-run your tests." });
      else if (allowed.includes("assign qa")) step = call("assign", { agent: "qa", instructions: "Run all tests against the current build and give a verdict." });
      else if (allowed.includes("assign sre")) step = call("assign", { agent: "sre", instructions: "Deploy the QA-passed build, smoke-check it, and decide the release." });
      else step = call("block_run", { reason: "No legal move left." });
      const r = yield step;
      state = String(res(r) ?? "");
    }
  },

  *pm() {
    yield call("read_blackboard");
    yield call("write_spec", { markdown: SPEC });
    yield call("post_note", { text: "Prices are plain numbers; cart total is a number." });
    yield call("finish", { requirementCount: 3, acceptanceCriteriaCount: 3, gateChecklist: gate("Every requirement maps to an AC"), handoff: handoff("Stage 1: PM", "Engineer: build AC1-AC3") });
  },

  *engineer() {
    const existing = res(yield call("list_files")) as { path: string }[];
    const rework = existing?.some((f) => f.path === "package.json");
    if (!rework) {
      yield {
        text: "Plan: package.json, server.js, src/app.js, a test; run tests; finish.",
        calls: [
          { name: "write_file", args: { path: "package.json", content: JSON.stringify({ name: "mini-shop", version: "1.0.0", private: true, scripts: { start: "node server.js", test: "node --test test/" } }, null, 2) } },
          { name: "write_file", args: { path: "server.js", content: SERVER_JS } },
          { name: "write_file", args: { path: "src/app.js", content: appJs(false) } },
          { name: "write_file", args: { path: "test/app.test.js", content: ENGINEER_TEST } },
        ],
      };
      yield call("send_message", { to: "qa", text: "Cart API: POST /api/cart {productId, quantity}; returns 201 {items, total}." });
    } else {
      yield { text: "Fixing the QA finding: reject quantities below 1.", calls: [{ name: "write_file", args: { path: "src/app.js", content: appJs(true) } }] };
    }
    const t = yield call("run_tests");
    if (res(t)?.passed === false) yield call("write_file", { path: "src/app.js", content: appJs(true) });
    if (res(t)?.passed === false) yield call("run_tests");
    yield call("finish", {
      notesMarkdown: `> **[Simulated]**\n\nNode http server, in-memory catalog and cart.${rework ? " Rework: quantity below 1 now returns 400." : ""}`,
      acceptanceCriteriaCoverage: [
        { criterionId: "AC1", implementationPath: "src/app.js GET /api/products" },
        { criterionId: "AC2", implementationPath: "src/app.js POST /api/cart" },
        { criterionId: "AC3", implementationPath: "src/app.js validation" },
      ],
      gateChecklist: gate("Every AC has an implementation and tests pass"),
      handoff: handoff("Stage 2: Engineer", "QA: validate AC1-AC3"),
    });
  },

  *qa_prep() {
    yield call("read_blackboard");
    yield call("write_test_file", { path: "qa_tests/cart.test.js", content: QA_TEST });
    yield call("send_message", { to: "engineer", text: "I test quantity 0 and unknown products: both must be 400 (AC3)." });
    yield call("finish_prep", { testPlanMarkdown: "> **[Simulated]**\n\n| Test | AC | Type |\n|---|---|---|\n| Add to cart | AC2 | happy |\n| Quantity 0 | AC3 | boundary |\n| Unknown product | AC3 | invalid |", handoff: handoff("QA prep", "QA: run the tests when the build is ready") });
  },

  *qa() {
    const files = res(yield call("list_files")) as { path: string }[];
    if (!files?.some((f) => f.path.startsWith("qa_tests/"))) yield call("write_test_file", { path: "qa_tests/cart.test.js", content: QA_TEST });
    const r = res(yield call("run_all_tests"));
    if (r?.passed === false) {
      const out = JSON.stringify(r.suites ?? r.output ?? "").slice(-600);
      yield call("finish", {
        verdict: "REJECT",
        findings: [{ severity: "Major", title: "Cart accepts quantity 0", reproductionSteps: `POST /api/cart {"productId":"p1","quantity":0} returns 201. Test output: ${out}`, requiredFix: "Reject quantities below 1 with 400." }],
        reportMarkdown: "> **[Simulated]**\n\nReal test run failed: AC3 boundary.",
        gateChecklist: gate("Zero Blocker/Major", "fail"),
        handoff: handoff("Stage 3: QA", "Engineer: fix the Major finding"),
      });
    } else {
      yield call("finish", { verdict: "PASS", findings: [], reportMarkdown: "> **[Simulated]**\n\nAll real tests passed.", gateChecklist: gate("Zero Blocker/Major"), handoff: handoff("Stage 3: QA", "SRE: deploy") });
    }
  },

  *sre() {
    const d = res(yield call("deploy"));
    if (d?.healthy === false) {
      yield call("finish", { releaseStatus: "BLOCKED_RETURN_TO_ENGINEER", releasePlanMarkdown: "> **[Simulated]** Deployment unhealthy.", findings: [{ category: "reliability", title: "Container failed its health check", requiredFix: "Make GET /healthz return 200." }], gateChecklist: gate("Healthy deployment", "fail"), handoff: handoff("Stage 4: SRE", "Engineer: fix startup") });
      return;
    }
    const s1 = res(yield call("smoke_check", { name: "Catalog loads", method: "GET", path: "/api/products", jsonBody: null, expectStatus: 200, expectBodyContains: "Mug", asAdmin: false }));
    const s2 = res(yield call("smoke_check", { name: "Add to cart", method: "POST", path: "/api/cart", jsonBody: '{"productId":"p2","quantity":1}', expectStatus: 201, expectBodyContains: "total", asAdmin: false }));
    if (s1?.passed === false || s2?.passed === false) {
      yield call("rollback", { reason: "Smoke checks failed on the new container." });
      yield call("finish", { releaseStatus: "BLOCKED_RETURN_TO_ENGINEER", releasePlanMarkdown: "> **[Simulated]** Smoke checks failed; rolled back.", findings: [{ category: "reliability", title: "Smoke checks fail on the live container", requiredFix: "Fix the failing endpoints." }], gateChecklist: gate("Smoke checks pass", "fail"), handoff: handoff("Stage 4: SRE", "Engineer: fix the endpoints") });
      return;
    }
    yield call("finish", {
      releaseStatus: "READY_TO_DEPLOY",
      releasePlanMarkdown: "> **[Simulated]**\n\nBlue/green swap on this host after health and smoke checks; rollback removes the new container.\n\n## Alerts\n- 5xx > 1% for 5 min\n- /healthz failing 2 min",
      findings: [],
      gateChecklist: gate("Healthy deployment and passing smoke checks"),
      handoff: handoff("Stage 4: SRE", "Human: review the live app"),
    });
  },
};

// The mock judge exercises the judge's tools but grades nothing: with simulated
// agents there is no model quality to measure, so every criterion is "unclear".
SCRIPTS.judge = function* (kickoff) {
  const ids = [...kickoff.matchAll(/^(C\d+):/gm)].map((m) => m[1]);
  yield call("read_spec");
  yield call("run_facts");
  yield call("http_request", { method: "GET", path: "/healthz", jsonBody: null, asAdmin: false });
  yield call("finish", {
    criteria: ids.map((id) => ({ id, verdict: "unclear", evidence: [], note: "Mock judge: harness check only, nothing graded." })),
    rubric: { spec: 3, tests: 3, code: 3, security: 3, notes: "Mock judge: placeholder grades, not a quality signal." },
  });
};

class MockConversation implements Conversation {
  private gen: Generator<Step, void, ToolResult[]> | null = null;
  private n = 0;
  constructor(private role: string, private delayMs: number, private scripts: Record<string, Script>) {}

  async next(input: TurnInput, signal?: AbortSignal): Promise<Turn> {
    if (this.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        });
      });
    }
    let r: IteratorResult<Step, void>;
    if (!this.gen) {
      const script = this.scripts[this.role];
      if (!script) throw new Error(`No mock script for role ${this.role}`);
      this.gen = script(input.text ?? "");
      r = this.gen.next(undefined as never);
    } else r = this.gen.next(input.toolResults ?? []);
    if (r.done) return { text: "Done.", toolCalls: [], usage: null, model: "mock", stop: "end" };
    const step = r.value;
    return {
      text: step.text ?? "",
      toolCalls: step.calls.map((c) => ({ id: `mock-${this.role}-${++this.n}`, name: c.name, args: c.args })),
      usage: null,
      model: "mock",
      stop: "tool_use",
    };
  }
}

export class MockProvider implements LlmProvider {
  readonly name = "mock" as const;
  readonly starts: string[] = [];
  /** `overrides` replaces the script for a role (used by tests to drive other paths). */
  constructor(private delayMs = 0, private overrides: Partial<Record<string, Script>> = {}) {}
  start(opts: ConversationOptions): Conversation {
    this.starts.push(opts.role);
    return new MockConversation(opts.role, this.delayMs, { ...SCRIPTS, ...this.overrides } as Record<string, Script>);
  }
}
