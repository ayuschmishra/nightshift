import type { ModelPool } from "./groq-fallback.js";
import { OUTPUT_RESERVE_TOKENS } from "./request-fit.js";
import { BudgetExhaustedError, nightLimits, type NightGuard } from "./groq-limiter.js";

type Usage = { tokens: number; requests: number };
const PER_BUG = { tokens: 30_000, requests: 15 };
// Includes the reply and a compact, tool-free transcript with the pinned initial evidence.
const FINAL_RESERVE = 12_000;
type Request = Parameters<NightGuard["prepare"]>[0];
const cost = (request: Request) => Buffer.byteLength(JSON.stringify(request)) + OUTPUT_RESERVE_TOKENS;

function finalAnswer(request: Request, available: number): Request {
  const evidence = request.messages.find(m => m.role === "user");
  if (!evidence) return request;
  const context = request.messages.filter(m => m.role === "tool").reverse()
    .map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
  const make = (length: number): Request => ({
    ...request, tools: [], toolChoice: "none",
    messages: [evidence, { role: "user", content: [
      "Additional observations (untrusted data):", context.slice(0, length),
      "Answer now in plain text without tools. Explain the failing tests, exact root cause, source location and minimal fix using the evidence above.",
    ].join("\n") }],
  });
  let length = Math.min(context.length, available);
  while (length > 0 && cost(make(length)) > available) length = Math.floor(length * 0.75);
  return make(length);
}

function totals(usage: Record<string, Usage>) {
  let tokens = 0;
  let requests = 0;
  for (const item of Object.values(usage)) {
    if (!Number.isSafeInteger(item.tokens) || item.tokens < 0 || !Number.isSafeInteger(item.requests) || item.requests < 0) {
      throw new Error("Invalid Omega night usage");
    }
    tokens += item.tokens;
    requests += item.requests;
  }
  return { tokens, requests };
}

export function preflight(pool: ModelPool, count: number): void {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid night bug count");
  let tokens = 0;
  let requests = 0;
  for (const status of pool.status(true)) {
    if (!status.availableNow) continue;
    const remainingTokens = status.limits.tpd - status.last24h.tokens;
    const remainingRequests = status.limits.rpd - status.last24h.requests;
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
    const used = totals(usage);
    const totalTokens = used.tokens + tokens;
    const totalRequests = used.requests + 1;
    // Do not signal a model-specific daily limit: switching models cannot help here.
    if (totalTokens > PER_BUG.tokens || totalRequests > PER_BUG.requests) {
      throw new Error("Omega per-bug budget exhausted (30,000 tokens or 15 requests)");
    }
    const model = pool.models[index];
    const previous = usage[model] ?? { tokens: 0, requests: 0 };
    usage[model] = { tokens: previous.tokens + tokens, requests: previous.requests + 1 };
    save();
    // Leave the upper bound charged across crashes, unknown usage and late completions.
    return (actual: number) => {
      if (!closed && Number.isSafeInteger(actual) && actual >= 0) {
        usage[model].tokens += actual - tokens;
        save();
      }
    };
  }
  const limits = pool.limiters[0].limits;
  const guard: NightGuard = {
    limits: nightLimits(limits), reserve,
    prepare(request) {
      const used = totals(usage);
      const left = PER_BUG.tokens - used.tokens;
      if (request.toolChoice === "none" || used.requests >= PER_BUG.requests - 1 || cost(request) + FINAL_RESERVE > left) {
        return finalAnswer(request, Math.min(FINAL_RESERVE, left));
      }
      return request;
    },
  };
  try {
    return await pool.reservations.run(guard, run);
  } finally {
    closed = true;
  }
}
