// USD per million tokens (Claude API list prices). Cache writes bill at 1.25x
// input, cache reads at 0.1x input. Unknown models fall back to Opus pricing,
// and the cost is then an estimate.
const PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-fable-5-1": { input: 10, output: 50 },
};

export interface UsageLike {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function priceFor(model: string) {
  return PRICES[model] ?? PRICES["claude-opus-5-5"];
}

export function costUsd(model: string, u: UsageLike): number {
  const p = priceFor(model);
  const usd =
    (u.inputTokens * p.input + u.cacheWriteTokens * p.input * 1.25 + u.cacheReadTokens * p.input * 0.1 + u.outputTokens * p.output) / 1_000_000;
  return Math.round(usd * 10000) / 10000;
}
