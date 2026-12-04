import { providerOf, type Config } from "../config.js";
import type { LlmProvider } from "./types.js";
import { MockProvider } from "./mock.js";

/** Returns a function that maps a model id to its provider (cached per provider). */
export async function createProviders(cfg: Config): Promise<(model: string) => LlmProvider> {
  if (cfg.llmMode === "mock") {
    const mock = new MockProvider(150);
    return () => mock;
  }
  if (cfg.modelSdk === "langchain") {
    const { LangChainProvider } = await import("./langchain.js");
    const lc = new LangChainProvider();
    return () => lc;
  }
  const cache = new Map<string, LlmProvider>();
  const needed = new Set(Object.values(cfg.models).map(providerOf));
  if (needed.has("gemini")) {
    const { GeminiProvider } = await import("./gemini.js");
    cache.set("gemini", new GeminiProvider(process.env.GEMINI_API_KEY, cfg.geminiThinkingLevel));
  }
  if (needed.has("claude")) {
    const { ClaudeProvider } = await import("./claude.js");
    cache.set("claude", new ClaudeProvider(cfg.effort));
  }
  return (model: string) => {
    const p = cache.get(providerOf(model));
    if (!p) throw new Error(`No provider configured for model ${model}`);
    return p;
  };
}
