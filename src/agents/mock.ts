import type { StageContext } from "./prompts.js";
import type { CallId, StageOutputMap, PmOutput, EngineerOutput, QaOutput, QaTriage, SreOutput } from "./schemas.js";

// Offline stand-ins for the four agents (used without an API key, and in tests).
// The Engineer writes a small but real shop app, and its first attempt has a real
// bug (it accepts a cart quantity of 0) that QA's real test catches, so the
// rework loop is driven by an actual failing test, not a scripted verdict.

const BANNER = "> **[Simulated]** Written by the offline mock agent, not by Claude. Set ANTHROPIC_API_KEY to run real agents.\n\n";

function short(idea: string): string {
  const one = idea.replace(/\s+/g, " ").trim();
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}

const handoff = (stageCompleted: string, next: string, extra: Partial<PmOutput["handoff"]> = {}) => ({
  stageCompleted,
  keyArtifactsDecisions: [],
  assumptionsConstraints: ["[Simulated] Produced by the offline mock agent"],
  openRisksEdgeCases: [],
  nextOwnerRequiredAction: next,
  ...extra,
});

function pm(ctx: StageContext): PmOutput {
  return {
    artifactMarkdown:
      BANNER +
      `# Spec: ${short(ctx.idea)}\n\n## Problem\nSmall shops need a simple online catalog with a cart.\n\n## Scope\n- In: product catalog (R1), cart (R2), input validation (R3)\n- Out: payments, accounts, shipping\n\n## Acceptance criteria\n- **AC1** (R1) Given the shop, When I GET /api/products, Then I get 200 and a list of products with id, name and price.\n- **AC2** (R2) Given a product, When I POST /api/cart with productId and quantity 1 to 99, Then I get 201 and the cart total.\n- **AC3** (R3) Given a quantity below 1 or an unknown product, When I POST /api/cart, Then I get 400 with an error.\n\n## Non-functional\n- p95 < 200 ms [Assumed]\n- No PII stored\n`,
    gateChecklist: [
      { item: "R1 maps to AC1", status: "pass", note: "AC1" },
      { item: "R2 maps to AC2", status: "pass", note: "AC2" },
      { item: "R3 maps to AC3", status: "pass", note: "AC3" },
    ],
    gatePassed: true,
    handoff: handoff("Stage 1: Product Manager (Grooming)", "Engineer: build R1-R3 against AC1-AC3", {
      keyArtifactsDecisions: ["Spec R1-R3, AC1-AC3", "Payments out of scope"],
    }),
    requirementCount: 3,
    acceptanceCriteriaCount: 3,
  };
}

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

function engineer(ctx: StageContext): EngineerOutput {
  // First write: the whole project (with the quantity bug). Rework: only the fixed file.
  const fixed = Boolean(ctx.feedback);
  const full = !ctx.files?.length;
  return {
    artifactMarkdown:
      BANNER +
      `# Implementation (attempt ${ctx.attempt})\n\nNode http server, in-memory catalog and cart.\n\n${fixed ? "## Rework\nFixed: quantity below 1 is now rejected with 400 (QA test AC3 failed before).\n\n" : ""}| AC | Implementation |\n|---|---|\n| AC1 | src/app.js GET /api/products |\n| AC2 | src/app.js POST /api/cart |\n| AC3 | src/app.js quantity and product validation |\n`,
    gateChecklist: [
      { item: "AC1-AC3 have implementation paths", status: "pass", note: "src/app.js" },
      { item: "Edge cases listed", status: "pass", note: "Invalid JSON, unknown product, quantity range" },
    ],
    gatePassed: true,
    handoff: handoff(`Stage 2: Engineer, attempt ${ctx.attempt}`, "QA: verify AC1-AC3 with real tests"),
    files: !full
      ? [{ path: "src/app.js", content: appJs(fixed) }]
      : [
          { path: "package.json", content: JSON.stringify({ name: "mini-shop", version: "1.0.0", private: true, scripts: { start: "node server.js", test: "node --test test/" } }, null, 2) },
          { path: "server.js", content: SERVER_JS },
          { path: "src/app.js", content: appJs(fixed) },
          { path: "test/app.test.js", content: ENGINEER_TEST },
        ],
    deletePaths: [],
    acceptanceCriteriaCoverage: [
      { criterionId: "AC1", implementationPath: "src/app.js GET /api/products" },
      { criterionId: "AC2", implementationPath: "src/app.js POST /api/cart" },
      { criterionId: "AC3", implementationPath: "src/app.js validation" },
    ],
  };
}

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

function qa(): QaOutput {
  return {
    artifactMarkdown: BANNER + `# QA plan\n\n| Test | AC | Type |\n|---|---|---|\n| Add to cart | AC2 | happy |\n| Quantity 0 | AC3 | boundary |\n| Unknown product | AC3 | invalid |\n\nResults come from the real test run.\n`,
    gateChecklist: [{ item: "Every AC has a test", status: "pass", note: "AC1 (engineer test), AC2, AC3 (QA tests)" }],
    gatePassed: true,
    handoff: handoff("Stage 3: QA (Validation)", "SRE: deploy if the tests pass"),
    testFiles: [{ path: "qa_tests/cart.test.js", content: QA_TEST }],
    verdict: "PASS",
    findings: [],
  };
}

function qaTriage(ctx: StageContext): QaTriage {
  const failed = /not ok/.test(ctx.testResults ?? "");
  return {
    summary: failed ? "AC3 boundary test failed: the app accepts quantity 0. This is a product defect." : "No failures.",
    productDefects: failed
      ? [{ severity: "Major", title: "Cart accepts quantity 0", reproductionSteps: 'POST /api/cart {"productId":"p1","quantity":0} returns 201 instead of 400.', requiredFix: "Reject quantities below 1 with 400." }]
      : [],
    fixedTestFiles: [],
  };
}

function sre(): SreOutput {
  return {
    artifactMarkdown: BANNER + `# Release plan\n\nBlue/green container swap on this host. Health check GET /healthz, then smoke checks; on failure the new container is removed and the previous one keeps serving.\n\n## Alerts\n- 5xx > 1% for 5 min\n- /healthz failing for 2 min\n`,
    gateChecklist: [
      { item: "Rollout defined", status: "pass", note: "Blue/green on local Docker" },
      { item: "Rollback defined", status: "pass", note: "Automatic on failed health or smoke check" },
    ],
    gatePassed: true,
    handoff: handoff("Stage 4: SRE (Deployment)", "Human: review the live app"),
    releaseStatus: "READY_TO_DEPLOY",
    smokeChecks: [
      { name: "Catalog loads", method: "GET", path: "/api/products", jsonBody: null, expectStatus: 200, expectBodyContains: "Mug" },
      { name: "Add to cart", method: "POST", path: "/api/cart", jsonBody: '{"productId":"p2","quantity":1}', expectStatus: 201, expectBodyContains: "total" },
    ],
    findings: [],
  };
}

export function mockOutput<C extends CallId>(call: C, ctx: StageContext): StageOutputMap[C] {
  const out =
    call === "pm" ? pm(ctx) : call === "engineer" ? engineer(ctx) : call === "qa" ? qa() : call === "qa_triage" ? qaTriage(ctx) : sre();
  return out as StageOutputMap[C];
}
