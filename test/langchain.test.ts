import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { Client } from "langsmith";
import { LangChainProvider } from "../src/llm/langchain.js";
import { LangSmithExporter, langSmithConfigFromEnv } from "../src/langsmith.js";
import { Tracer } from "../src/tracing.js";
import { loadConfig } from "../src/config.js";
import { setup, waitDone } from "./helpers.js";

/** A scripted LangChain chat model: records what it was sent and replies from a list. */
class ScriptedChatModel extends BaseChatModel {
  seen: BaseMessage[][] = [];
  boundTools: unknown[] = [];
  constructor(private replies: AIMessage[]) {
    super({});
  }
  _llmType() {
    return "scripted";
  }
  bindTools(tools: unknown[]) {
    this.boundTools = tools;
    return this as never;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push([...messages]);
    const message = this.replies.shift()!;
    return { generations: [{ message, text: typeof message.content === "string" ? message.content : "" }] };
  }
}

test("LangChain models plug into the same agent interface: tools, tool results, usage", async () => {
  const model = new ScriptedChatModel([
    new AIMessage({
      content: "",
      tool_calls: [{ id: "t1", name: "add", args: { a: 2, b: 3 } }],
      usage_metadata: { input_tokens: 1200, output_tokens: 80, total_tokens: 1280, input_token_details: { cache_read: 200 } },
      response_metadata: { model_name: "gemini-4-hydrogen", finish_reason: "STOP" },
    }),
    new AIMessage({ content: "The answer is 5.", response_metadata: { model_name: "gemini-4-hydrogen", finish_reason: "STOP" } }),
  ]);
  const conv = new LangChainProvider(() => model).start({
    role: "pm",
    model: "gemini-4-hydrogen",
    system: "You add.",
    tools: [{ name: "add", description: "Add", parameters: { type: "object", properties: { a: { type: "integer", minimum: 0 }, b: { type: ["number", "null"] } }, required: ["a", "b"] } }],
  });
  const t1 = await conv.next({ text: "Add 2 and 3" });
  assert.deepEqual(t1.toolCalls, [{ id: "t1", name: "add", args: { a: 2, b: 3 } }]);
  assert.deepEqual(t1.usage, { inputTokens: 1000, outputTokens: 80, cacheReadTokens: 200, cacheWriteTokens: 0 });
  assert.equal(t1.model, "gemini-4-hydrogen");
  // Gemini tool schemas get the same clean-up as the native provider.
  assert.doesNotMatch(JSON.stringify(model.boundTools), /"minimum"/);
  const t2 = await conv.next({ toolResults: [{ id: "t1", name: "add", result: 5 }] });
  assert.equal(t2.text, "The answer is 5.");
  assert.equal(t2.stop, "end");
  const second = model.seen[1];
  assert.equal(second.length, 4, "system, user, the model's own tool call, our tool result");
  assert.ok(second[3] instanceof ToolMessage && second[3].tool_call_id === "t1");
  assert.equal(loadConfig({ MODEL_SDK: "langchain" }).modelSdk, "langchain");
  assert.throws(() => loadConfig({ MODEL_SDK: "other" }), /MODEL_SDK/);
});

test("the orchestration runs as a LangGraph graph: parallel nodes, guardrails, approval pauses", async () => {
  const { store, pipeline, userId } = await setup();
  const done = await waitDone(store, pipeline.createRun(userId, "create an ecommerce site").id);
  assert.equal(done.status, "deployed");
  const eng = done.tasks.find((t) => t.stage === "engineer")!;
  const prep = done.tasks.find((t) => t.mode === "prep")!;
  assert.ok(prep.startedAt! < eng.finishedAt! && eng.startedAt! < prep.finishedAt!, "engineer and QA prep nodes ran in the same superstep");
  assert.equal(done.decisions[0].allowed, false, "an illegal first move is refused before the graph routes anywhere");
});

test("traces go to LangSmith as a run tree: chain, llm and tool runs with parents", async () => {
  const posted: any[] = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.startsWith("/runs")) posted.push(JSON.parse(raw));
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
    });
  }).listen(0);
  try {
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const cfg = langSmithConfigFromEnv({ LANGSMITH_API_KEY: "lsv2-test", LANGSMITH_ENDPOINT: url, LANGSMITH_PROJECT: "demo" })!;
    assert.equal(cfg.project, "demo");
    assert.equal(langSmithConfigFromEnv({}), null);
    const exporter = new LangSmithExporter(cfg, new Client({ apiKey: "lsv2-test", apiUrl: url, autoBatchTracing: false }));
    const t = new Tracer(null, null, "test", [exporter]);
    const root = t.start("run-1", "run", "run: shop", null, { "run.idea": "shop" });
    const agent = t.start("run-1", "agent", "engineer", root, { "agent.role": "engineer" });
    t.span("run-1", "llm", "llm gemini-4-hydrogen", agent, Date.now() - 20, Date.now(), "ok", { "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 20, "input.value": "hi", "output.value": "write_file(...)" });
    t.span("run-1", "tool", "write_file", agent, Date.now() - 5, Date.now(), "ok", { "tool.args": "{}", "tool.result": "ok" });
    agent.end();
    root.end();
    await t.shutdown();
    const byName = new Map(posted.map((p) => [p.name, p]));
    assert.deepEqual([...byName.keys()].sort(), ["engineer", "llm gemini-4-hydrogen", "run: shop", "write_file"]);
    assert.equal(byName.get("run: shop").run_type, "chain");
    assert.equal(byName.get("llm gemini-4-hydrogen").run_type, "llm");
    assert.equal(byName.get("write_file").run_type, "tool");
    assert.equal(byName.get("engineer").parent_run_id, byName.get("run: shop").id);
    assert.equal(byName.get("write_file").parent_run_id, byName.get("engineer").id);
    assert.equal(byName.get("llm gemini-4-hydrogen").outputs.usage_metadata.total_tokens, 120);
    assert.equal(byName.get("run: shop").session_name, "demo");
  } finally {
    srv.close();
  }
});
