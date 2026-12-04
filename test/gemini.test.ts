import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@google/genai";
import { z } from "zod";
import { costUsd } from "../src/cost.js";
import { GeminiProvider, geminiSchema } from "../src/llm/gemini.js";
import { toolDef, tool } from "../src/agents/agent.js";
import "./helpers.js";

function fake(replies: ((params: any) => any)[]) {
  const calls: any[] = [];
  const client = {
    models: {
      generateContent: async (params: any) => {
        calls.push(structuredClone({ ...params, config: { ...params.config, abortSignal: undefined } }));
        return replies.shift()!(params);
      },
    },
  } as any;
  return { calls, client };
}

const addTool = tool({ name: "add", description: "Add two numbers", schema: z.object({ a: z.number().int(), b: z.number().nullable() }), run: async ({ a, b }) => a + (b ?? 0) });

test("tool schemas are converted to the JSON Schema subset Gemini accepts", () => {
  const def = toolDef(addTool);
  const json = JSON.stringify(geminiSchema(def.parameters));
  assert.doesNotMatch(json, /"\$schema"|"minimum"|"maximum"/);
  assert.match(json, /"anyOf":\[\{"type":"number"\},\{"type":"null"\}\]/);
});

test("a Gemini conversation does function calling and keeps the model's parts (thought signatures) in history", async () => {
  const modelTurn = { role: "model", parts: [{ functionCall: { id: "c1", name: "add", args: { a: 2, b: 3 } }, thoughtSignature: "sig-abc" }] };
  const { client, calls } = fake([
    () => ({ candidates: [{ content: modelTurn, finishReason: "STOP" }], modelVersion: "gemini-4-hydrogen", usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 200, candidatesTokenCount: 50, thoughtsTokenCount: 50 } }),
    () => ({ candidates: [{ content: { role: "model", parts: [{ text: "The answer is 5." }] }, finishReason: "STOP" }], modelVersion: "gemini-4-hydrogen", usageMetadata: {} }),
  ]);
  const conv = new GeminiProvider("k", null, client).start({ role: "pm", model: "gemini-4-hydrogen", system: "You add.", tools: [toolDef(addTool)] });

  const t1 = await conv.next({ text: "Add 2 and 3" });
  assert.deepEqual(t1.toolCalls, [{ id: "c1", name: "add", args: { a: 2, b: 3 } }]);
  assert.equal(t1.stop, "tool_use");
  assert.deepEqual(t1.usage, { inputTokens: 800, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 });
  assert.equal(calls[0].config.systemInstruction, "You add.");
  assert.equal(calls[0].config.tools[0].functionDeclarations[0].name, "add");

  const t2 = await conv.next({ toolResults: [{ id: "c1", name: "add", result: 5 }] });
  assert.equal(t2.text, "The answer is 5.");
  assert.equal(t2.stop, "end");
  // History sent on turn 2: user text, the model's exact parts (with signature), then our function response.
  const hist = calls[1].contents;
  assert.equal(hist.length, 3);
  assert.equal(hist[1].parts[0].thoughtSignature, "sig-abc");
  assert.deepEqual(hist[2].parts[0].functionResponse, { id: "c1", name: "add", response: { output: 5 } });
  // 800 in x $1.50 + 200 cached x $0.15 + 100 out x $7.50, per 1M tokens
  assert.equal(costUsd("gemini-4-hydrogen", t1.usage!), 0.002);
});

test("Gemini failures become clear errors; a failed turn can be retried", async () => {
  const conv = (fn: () => any) => new GeminiProvider("k", null, fake([fn, () => ({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] })]).client).start({ role: "qa", model: "gemini-4-carbon", system: "", tools: [] });
  await assert.rejects(conv(() => { throw new ApiError({ message: "quota", status: 429 }); }).next({ text: "x" }), /quota or rate limit hit on gemini-4-carbon/);
  await assert.rejects(conv(() => { throw new ApiError({ message: "busy", status: 503 }); }).next({ text: "x" }), /overloaded \(503\)/);
  await assert.rejects(conv(() => { throw new ApiError({ message: "API key not valid", status: 400 }); }).next({ text: "x" }), /key was rejected/);
  await assert.rejects(conv(() => ({ promptFeedback: { blockReason: "SAFETY" } })).next({ text: "x" }), /blocked/);
  // After a failed turn the same input can be sent again (history was rolled back).
  const c = conv(() => { throw new ApiError({ message: "busy", status: 503 }); });
  await assert.rejects(c.next({ text: "x" }));
  assert.equal((await c.next({ text: "x" })).text, "ok");
});
