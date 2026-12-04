import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@google/genai";
import { loadConfig } from "../src/config.js";
import { costUsd } from "../src/cost.js";
import { GeminiRunner, geminiJsonSchema } from "../src/agents/gemini.js";
import { mockOutput } from "../src/agents/mock.js";
import { QaOutput, SreOutput } from "../src/agents/schemas.js";
import "./helpers.js";

const cfg = loadConfig({ GEMINI_API_KEY: "test-key" });

function fakeClient(reply: (params: any) => any) {
  const calls: any[] = [];
  return {
    calls,
    client: {
      models: {
        generateContent: async (params: any) => {
          calls.push(params);
          return reply(params);
        },
      },
    } as any,
  };
}

test("config picks Gemini when GEMINI_API_KEY is set, Claude stays available", () => {
  assert.equal(cfg.provider, "gemini");
  assert.equal(cfg.llmMode, "live");
  assert.equal(cfg.model, "gemini-4-hydrogen");
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" }).provider, "gemini");
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a", AGENT_PROVIDER: "claude" }).model, "claude-opus-5-5");
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", GEMINI_MODEL: "gemini-4-carbon" }).model, "gemini-4-carbon");
  assert.throws(() => loadConfig({ AGENT_PROVIDER: "gemini", LLM_MODE: "live" }), /GEMINI_API_KEY/);
  assert.throws(() => loadConfig({ GEMINI_THINKING_LEVEL: "huge" }), /GEMINI_THINKING_LEVEL/);
  assert.equal(loadConfig({}).llmMode, "mock");
});

test("schemas are converted to the JSON Schema subset Gemini accepts", () => {
  for (const schema of [QaOutput, SreOutput]) {
    const json = JSON.stringify(geminiJsonSchema(schema));
    assert.doesNotMatch(json, /"\$schema"|"minimum"|"maximum"/);
    assert.doesNotMatch(json, /"type":\[/, "nullable types become anyOf");
  }
  assert.match(JSON.stringify(geminiJsonSchema(SreOutput)), /"anyOf":\[\{"type":"string".*?\},\{"type":"null"\}\]/);
});

test("a Gemini call sends the schema and returns validated output, usage and model", async () => {
  const expected = mockOutput("pm", { idea: "shop", attempt: 1 });
  const { client, calls } = fakeClient(() => ({
    text: JSON.stringify(expected),
    modelVersion: "gemini-3.8-flash-001",
    candidates: [{ finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 10_000, cachedContentTokenCount: 2_000, candidatesTokenCount: 3_000, thoughtsTokenCount: 1_000 },
  }));
  const r = await new GeminiRunner(cfg, client).run("pm", { idea: "shop", attempt: 1 });
  assert.deepEqual(r.output, expected);
  assert.equal(r.simulated, false);
  assert.deepEqual(r.usage, { inputTokens: 8_000, outputTokens: 4_000, cacheReadTokens: 2_000, cacheWriteTokens: 0 });
  assert.equal(r.model, "gemini-3.8-flash-001");
  // 8k*0.75 + 2k*0.075 + 4k*3.75 per 1M = 0.006 + 0.00015 + 0.015
  assert.equal(costUsd(r.model!, r.usage!), 0.0212);
  const p = calls[0];
  assert.equal(p.model, "gemini-4-hydrogen");
  assert.equal(p.config.responseMimeType, "application/json");
  assert.ok(p.config.responseJsonSchema);
  assert.match(p.config.systemInstruction, /Product Manager agent/);
  assert.equal(p.config.thinkingConfig, undefined, "thinking level is only sent when configured");
});

test("Gemini failures become clear, honest errors", async () => {
  const run = (reply: () => any) => new GeminiRunner(cfg, fakeClient(reply).client).run("qa", { idea: "x", attempt: 1 });
  await assert.rejects(run(() => ({ text: '{"partial":', candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: {} })), /ran out of output tokens/);
  await assert.rejects(run(() => ({ text: "not json", candidates: [{ finishReason: "STOP" }], usageMetadata: {} })), /not valid JSON/);
  await assert.rejects(run(() => ({ text: '{"verdict":"PASS"}', candidates: [{ finishReason: "STOP" }], usageMetadata: {} })), /did not match its schema/);
  await assert.rejects(run(() => ({ text: "", promptFeedback: { blockReason: "SAFETY" }, usageMetadata: {} })), /blocked/);
  await assert.rejects(
    run(() => {
      throw new ApiError({ message: "quota", status: 429 });
    }),
    /quota/,
  );
  await assert.rejects(
    run(() => {
      throw new ApiError({ message: "API key not valid", status: 400 });
    }),
    /key was rejected/,
  );
});
