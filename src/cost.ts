// USD per million tokens at paid-tier list prices. Cache writes bill at 1.25x
// input, cache reads at 0.1x input. Unknown models fall back to the most
// expensive model of the same provider, so the spend cap errs on the safe side.
// Gemini free-tier calls cost nothing; the board still shows the paid-tier value.
// Gemini prices: gemini-3.8-flash from Google's pricing page (rate through
// 2026-12-31; it doubles to $1.50 / $7.50 from 2027-01-01); Gemini 4 prices
// from third-party listings, December 2026.
const PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5 },
  "gemini-4-carbon": { input: 4, output: 20 },
  "gemini-4-argon": { input: 4, output: 20 },
};

export interface UsageLike {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function priceFor(model: string) {
  if (PRICES[model]) return PRICES[model];
  // Versioned ids such as "gemini-3.8-flash-001": use the longest matching prefix.
  const prefix = Object.keys(PRICES).filter((k) => model.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  if (prefix) return PRICES[prefix];
  return model.startsWith("gemini") ? PRICES["gemini-4-carbon"] : PRICES["claude-fable-5-1"];
}

export function costUsd(model: string, u: UsageLike): number {
  const p = priceFor(model);
  const usd =
    (u.inputTokens * p.input + u.cacheWriteTokens * p.input * 1.25 + u.cacheReadTokens * p.input * 0.1 + u.outputTokens * p.output) / 1_000_000;
  return Math.round(usd * 10000) / 10000;
}
