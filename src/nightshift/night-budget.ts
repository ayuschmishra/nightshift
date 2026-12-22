import type { ModelPool } from "./groq-fallback.js";
import { BudgetExhaustedError, type RateLimits } from "./groq-limiter.js";

type Usage = { tokens: number; requests: number };
const PER_BUG = { tokens: 30_000, requests: 6 };

function capacity(limits: RateLimits): Usage {
  return { tokens: Math.floor(limits.tpd * 0.9), requests: Math.floor(limits.rpd * 0.9) };
}

export function preflight(pool: ModelPool, count: number): void {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid night bug count");
  let tokens = 0;
  let requests = 0;
  for (const status of pool.status()) {
    if (!status.availableNow) continue;
    const cap = capacity(status.limits);
    const remainingTokens = cap.tokens - status.last24h.tokens;
    const remainingRequests = cap.requests - status.last24h.requests;
    if (remainingTokens <= 0 || remainingRequests <= 0) continue;
    tokens += remainingTokens;
    requests += remainingRequests;
  }
  if (tokens < count * PER_BUG.tokens || requests < count * PER_BUG.requests) {
    throw new BudgetExhaustedError(
      `Omega night budget insufficient for ${count} bugs: ${tokens} tokens and ${requests} requests available after 10% reserve`,
    );
  }
}

/** Run the timeout race *inside* this scope. Late continuations inherit the closed ledger. */
export async function budgeted<T>(
  pool: ModelPool,
  usage: Record<string, Usage>,
  save: () => void,
  run: () => Promise<T>,
): Promise<T> {
  let closed = false;
  function reserve(index: number, tokens: number) {
    if (closed) throw new Error("Omega night budget closed");
    let totalTokens = tokens;
    let totalRequests = 1;
    for (const item of Object.values(usage)) {
      if (!Number.isSafeInteger(item.tokens) || item.tokens < 0 || !Number.isSafeInteger(item.requests) || item.requests < 0) {
        throw new Error("Invalid Omega night usage");
      }
      totalTokens += item.tokens;
      totalRequests += item.requests;
    }
    // Do not signal a model-specific daily limit: switching models cannot help here.
    if (totalTokens > PER_BUG.tokens || totalRequests > PER_BUG.requests) {
      throw new Error("Omega per-bug budget exhausted (30,000 tokens or 6 requests)");
    }
    const limiter = pool.limiters[index];
    const cap = capacity(limiter.limits);
    const day = limiter.dailyUsage(); // includes the limiter's tentative reservation
    if (day.tokens > cap.tokens || day.requests > cap.requests) {
      throw new BudgetExhaustedError("Omega night budget would consume the 10% daily reserve");
    }
    const model = pool.models[index];
    const previous = usage[model] ?? { tokens: 0, requests: 0 };
    usage[model] = { tokens: previous.tokens + tokens, requests: previous.requests + 1 };
    save();
    // Leave the upper bound charged across crashes, unknown usage and late completions.
    return (actual: number) => {
      if (!closed && Number.isSafeInteger(actual) && actual > 0) {
        usage[model].tokens += actual - tokens;
        save();
      }
    };
  }
  try {
    return await pool.reservations.run(reserve, run);
  } finally {
    closed = true;
  }
}
