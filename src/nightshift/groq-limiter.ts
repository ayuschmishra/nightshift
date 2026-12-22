import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelProvider } from "@future-agi/omega-core";
import { OUTPUT_RESERVE_TOKENS, fitRequest, requestBudget } from "./request-fit.js";
import { writeJsonAtomic } from "./state.js";

export type RateLimits = {
  /** Requests per minute. */
  rpm: number;
  /** Requests per day (rolling 24 hours). */
  rpd: number;
  /** Tokens per minute. */
  tpm: number;
  /** Tokens per day (rolling 24 hours). */
  tpd: number;
};

/** Groq's free-plan limits for openai/gpt-oss-120b (https://console.groq.com/docs/rate-limits). */
export const GROQ_FREE_LIMITS: RateLimits = { rpm: 10, rpd: 100, tpm: 8000, tpd: 200_000 };
/** Share of each limit the limiter allows itself, leaving room for other use of the same key. */
export const HEADROOM = 0.8;

/** Daily budget per model: 90% of the free plan's 100 requests and 200K tokens per day. */
export const DEFAULT_DAILY_BUDGET = { rpd: 90, tpd: 180_000 } as const;

/**
 * The limits each model's limiter enforces: 80% of the per-minute limits and DEFAULT_DAILY_BUDGET
 * per day. GROQ_RPM, GROQ_RPD, GROQ_TPM, GROQ_TPD override them.
 */
export function groqLimits(env: NodeJS.ProcessEnv = process.env): RateLimits {
  const pick = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    rpm: pick("GROQ_RPM", Math.floor(GROQ_FREE_LIMITS.rpm * HEADROOM)),
    rpd: pick("GROQ_RPD", DEFAULT_DAILY_BUDGET.rpd),
    tpm: pick("GROQ_TPM", Math.floor(GROQ_FREE_LIMITS.tpm * HEADROOM)),
    tpd: pick("GROQ_TPD", DEFAULT_DAILY_BUDGET.tpd),
  };
}

/** Thrown instead of a request that would break a daily limit; waiting for it would take hours. */
export class BudgetExhaustedError extends Error {
  override name = "BudgetExhaustedError";
  freeAt?: number;
}

export type LimiterStats = {
  requests: number;
  tokens: number;
  /** Times a request waited for the per-minute window to free up. */
  throttledWaits: number;
  waitedMs: number;
  /** 429 responses from Groq that were retried or gave up. */
  rateLimitErrors: number;
  /** Requests refused because a daily limit was reached. */
  refused: number;
};

type Call = { at: number; tokens: number };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export type LimiterOptions = {
  /** Where calls are saved, so a restarted process still counts the last 24 hours. */
  file?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
};

/** Keeps model calls inside per-minute and per-day request and token limits. */
export class RateLimiter {
  readonly stats: LimiterStats = {
    requests: 0,
    tokens: 0,
    throttledWaits: 0,
    waitedMs: 0,
    rateLimitErrors: 0,
    refused: 0,
  };
  private calls: Call[] = [];

  constructor(
    readonly limits: RateLimits,
    private readonly options: LimiterOptions = {},
  ) {
    if (options.file && existsSync(options.file)) {
      try {
        const saved = JSON.parse(readFileSync(options.file, "utf8")) as { calls?: Call[] };
        this.calls = (saved.calls ?? []).sort((a, b) => a.at - b.at);
      } catch {
        this.calls = [];
      }
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  log(message: string): void {
    this.options.log?.(message);
  }

  async sleep(ms: number): Promise<void> {
    // A referenced timer: while a call waits for its slot nothing else may be pending, and an
    // unreferenced timer then lets Node exit mid-wait (exit 13, "unsettled top-level await").
    await (this.options.sleep ?? ((wait: number) => delay(wait)))(ms);
  }

  private window(ms: number) {
    const since = this.now() - ms;
    const calls = this.calls.filter((call) => call.at > since);
    return {
      count: calls.length,
      tokens: calls.reduce((sum, call) => sum + call.tokens, 0),
      oldest: calls[0]?.at,
    };
  }

  /** Saving usage must never fail a model call: a failed write is logged and retried next time. */
  private save(): void {
    if (!this.options.file) return;
    try {
      writeJsonAtomic(this.options.file, { calls: this.calls });
    } catch (error) {
      this.log(`could not save Groq usage to ${this.options.file}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Usage in the last 24 hours, for the report. */
  dailyUsage(): { requests: number; tokens: number } {
    const day = this.window(DAY);
    return { requests: day.count, tokens: day.tokens };
  }

  /**
   * Waits until a request of about `estimate` tokens fits the per-minute limits, then reserves it.
   * Throws BudgetExhaustedError when it would exceed a daily limit.
   */
  async acquire(estimate: number, limits = this.limits): Promise<Call> {
    for (;;) {
      this.calls = this.calls.filter((call) => call.at > this.now() - DAY);
      const day = this.window(DAY);
      if (day.count + 1 > limits.rpd || day.tokens + estimate > limits.tpd) {
        this.stats.refused++;
        const error = new BudgetExhaustedError(
          `Groq daily budget reached: ${day.count}/${limits.rpd} requests and ` +
            `${day.tokens}/${limits.tpd} tokens in the last 24 hours`,
        );
        error.freeAt = this.dailyFreeAt(estimate, limits);
        throw error;
      }
      const minute = this.window(MINUTE);
      const tokensFit = minute.tokens + estimate <= this.limits.tpm || minute.count === 0;
      if (minute.count + 1 <= this.limits.rpm && tokensFit) {
        const call = { at: this.now(), tokens: estimate };
        this.calls.push(call);
        this.stats.requests++;
        this.save();
        return call;
      }
      const waitMs = Math.max(250, (minute.oldest ?? this.now()) + MINUTE - this.now() + 250);
      this.stats.throttledWaits++;
      this.stats.waitedMs += waitMs;
      this.options.log?.(
        `Groq limiter: ${minute.count} requests / ${minute.tokens} tokens in the last minute; ` +
          `waiting ${(waitMs / 1000).toFixed(1)}s`,
      );
      await this.sleep(waitMs);
    }
  }

  /**
   * Drops a reservation for a call Groq refused (413, 429, a network error): a refused request
   * uses none of the daily budget, so it must not count against it.
   */
  release(call: Call): void {
    const index = this.calls.indexOf(call);
    if (index >= 0) this.calls.splice(index, 1);
    this.stats.requests = Math.max(0, this.stats.requests - 1);
    this.save();
  }

  /**
   * When a request of `estimate` tokens next fits the daily limits: now when it fits already,
   * else when enough of the last 24 hours' calls age out.
   */
  dailyFreeAt(estimate: number, limits = this.limits): number {
    const now = this.now();
    const calls = this.calls.filter((call) => call.at > now - DAY).sort((a, b) => a.at - b.at);
    let count = calls.length;
    let tokens = calls.reduce((sum, call) => sum + call.tokens, 0);
    if (count + 1 <= limits.rpd && tokens + estimate <= limits.tpd) return now;
    for (const call of calls) {
      count--;
      tokens -= call.tokens;
      if (count + 1 <= limits.rpd && tokens + estimate <= limits.tpd) return call.at + DAY;
    }
    return now + DAY;
  }

  /** Replaces a reservation's estimate with the tokens the provider reported. */
  settle(call: Call, actualTokens?: number): void {
    if (actualTokens !== undefined && actualTokens >= 0) call.tokens = actualTokens;
    this.stats.tokens += call.tokens;
    this.save();
  }
}

/** A rough upper estimate: about four characters per token for the request, plus room for the reply. */
export function estimateTokens(request: { messages?: unknown; tools?: unknown }): number {
  const chars = JSON.stringify(request.messages ?? []).length + JSON.stringify(request.tools ?? []).length;
  return Math.ceil(chars / 4) + 1024;
}

function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    if (current instanceof Error) parts.push(current.message);
    else parts.push(String(current));
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(" | ");
}

function errorStatus(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const status = (current as { status?: unknown; statusCode?: unknown }).status ??
      (current as { statusCode?: unknown }).statusCode;
    if (typeof status === "number") return status;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * The wait the vendor's `retry-after` header asked for, in ms: Omega's ModelProviderHttpError
 * carries it as `retryAfterMs`; an error holding raw `headers` is read directly.
 */
export function retryAfterHeaderMs(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const { retryAfterMs, headers } = current as { retryAfterMs?: unknown; headers?: unknown };
    if (typeof retryAfterMs === "number" && retryAfterMs >= 0) return retryAfterMs;
    const raw =
      headers && typeof (headers as { get?: unknown }).get === "function"
        ? (headers as Headers).get("retry-after")
        : headers && typeof headers === "object"
          ? (headers as Record<string, unknown>)["retry-after"]
          : undefined;
    if (raw !== undefined && raw !== null) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
      const date = Date.parse(String(raw));
      if (Number.isFinite(date)) return Math.max(0, date - Date.now());
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * How long to wait before retrying after a rate-limit error, or undefined when the error is not one.
 * Uses the retry-after header first, then Groq's "Please try again in 1m2.5s" or a retry-after value
 * in the message; otherwise backs off 10s, 20s, 40s.
 */
export function rateLimitWait(error: unknown, attempt: number): number | undefined {
  const text = errorText(error);
  const status = errorStatus(error);
  if (status !== 429 && !/\b429\b|rate.?limit/i.test(text)) return undefined;
  const header = retryAfterHeaderMs(error);
  if (header !== undefined) return Math.ceil(header) + 500;
  const again = /try again in (?:(\d+)m)?(\d+(?:\.\d+)?)s/i.exec(text);
  if (again) return Math.ceil((Number(again[1] ?? 0) * 60 + Number(again[2])) * 1000) + 500;
  const after = /retry[- _]?after\D{0,4}(\d+(?:\.\d+)?)/i.exec(text);
  if (after) return Math.ceil(Number(after[1]) * 1000) + 500;
  return Math.min(60_000, 10_000 * 2 ** attempt);
}

export const MAX_RATE_LIMIT_RETRIES = 3;
/** The longest retry-after the limiter sleeps through; a longer one is treated as a daily limit. */
export const MAX_RETRY_WAIT_MS = 60_000;

/** A 429 whose retry-after is longer than MAX_RETRY_WAIT_MS. */
export class LongRateLimitError extends Error {
  override name = "LongRateLimitError";
  /** How long Groq asked to wait. */
  readonly waitMs: number;
  constructor(message: string, options: ErrorOptions & { waitMs: number }) {
    super(message, options);
    this.waitMs = options.waitMs;
  }
}

type Request = Parameters<ModelProvider["generate"]>[0];
export function nightLimits(limits: RateLimits): RateLimits {
  return { ...limits, tpd: Math.floor(limits.tpd * 0.9), rpd: Math.floor(limits.rpd * 0.9) };
}

export type NightGuard = {
  prepare: (request: Request) => Request;
  reserve: (index: number, tokens: number) => (actual: number) => void;
  limits: RateLimits;
};

export type LimitProviderOptions = {
  /** Most input tokens per request; defaults to requestBudget(limiter.limits). */
  maxRequestTokens?: number;
  /** Optional job-scoped ledger; charge every physical attempt before dispatch. */
  reservation?: () => NightGuard | undefined;
  index?: number;
};

/**
 * Wraps a model provider so every call goes through the limiter and a 429 is retried after the
 * wait Groq asks for. Streaming is hidden so the runtime uses `generate`, which the limiter meters.
 */
export function limitProvider(
  provider: ModelProvider,
  limiter: RateLimiter,
  options: LimitProviderOptions = {},
): ModelProvider {
  const maxRequestTokens = options.maxRequestTokens ?? requestBudget(limiter.limits);
  const generate = async (...args: Parameters<ModelProvider["generate"]>) => {
    // Cap the whole request (system prompt, history, tool results, tool schemas), not just one part.
    const fit = fitRequest(args[0] as unknown as Parameters<typeof fitRequest>[0], maxRequestTokens);
    if (fit.tokens < fit.before) {
      limiter.log(
        `Request trimmed from ${fit.before} to ${fit.tokens} tokens (cap ${maxRequestTokens}): ` +
          `${fit.omitted} older tool result(s) omitted, ${fit.cut} cut`,
      );
    }
    const reserve = options.reservation?.();
    const fitted = fit.request as unknown as Parameters<ModelProvider["generate"]>[0];
    const cap = fitted.maxOutputTokens;
    const capped = reserve ? {
      ...fitted,
      maxOutputTokens: cap && cap > 0 ? Math.min(cap, OUTPUT_RESERVE_TOKENS) : OUTPUT_RESERVE_TOKENS,
    } : fitted;
    const rest = args.slice(1) as unknown[];
    // Night jobs count serialized UTF-8 bytes, not the normal four-character heuristic.
    for (let attempt = 0; ; attempt++) {
      const request = reserve ? reserve.prepare(capped) : capped;
      const estimate = (reserve ? Buffer.byteLength(JSON.stringify(request)) : fit.tokens) + OUTPUT_RESERVE_TOKENS;
      const call = await limiter.acquire(estimate, reserve?.limits);
      let settle;
      try {
        settle = reserve?.reserve(options.index ?? 0, estimate);
      } catch (error) {
        limiter.release(call);
        throw error;
      }
      try {
        const response = await (provider.generate as (...a: unknown[]) => ReturnType<ModelProvider["generate"]>)(
          request,
          ...rest,
        );
        const usage = response.usage;
        limiter.settle(call, usage?.totalTokens);
        settle?.(call.tokens);
        limiter.log(
          `Groq call ${limiter.stats.requests}: ${call.tokens} tokens` +
            (usage?.totalTokens === undefined
              ? " (estimated; provider reported no usage)"
              : ` (${usage.inputTokens ?? "?"} in, ${usage.outputTokens ?? "?"} out)`) +
            `; this run ${limiter.stats.tokens} tokens`,
        );
        return response;
      } catch (error) {
        const wait = rateLimitWait(error, attempt);
        if (!reserve) limiter.release(call);
        else if (wait !== undefined) {
          // A refused call consumed a dispatch, but no prompt or completion tokens.
          limiter.settle(call, 0);
          settle?.(0);
        } else limiter.settle(call);
        if (wait === undefined) throw error;
        limiter.stats.rateLimitErrors++;
        if (reserve && (attempt > 0 || /\b(?:TPD|RPD|per day)\b/i.test(errorText(error)))) {
          throw new LongRateLimitError("Groq throttled this model; try the next", {
            cause: error, waitMs: Math.max(wait, MINUTE),
          });
        }
        if (wait > MAX_RETRY_WAIT_MS) {
          // Groq only asks for waits this long when a long-window (daily) limit is hit: give up now
          // so the caller can switch models instead of sleeping for many minutes.
          limiter.log(
            `Groq rate limit (429) asks to wait ${(wait / 1000).toFixed(0)}s, over the ${MAX_RETRY_WAIT_MS / 1000}s cap; not waiting`,
          );
          throw new LongRateLimitError(`Groq asked to wait ${Math.round(wait / 1000)}s`, { cause: error, waitMs: wait });
        }
        if (attempt >= MAX_RATE_LIMIT_RETRIES) {
          limiter.log(`Groq rate limit (429): giving up after ${MAX_RATE_LIMIT_RETRIES} retries`);
          throw error;
        }
        limiter.log(
          `Groq rate limit (429): retry ${attempt + 1} of ${MAX_RATE_LIMIT_RETRIES} in ${(wait / 1000).toFixed(1)}s`,
        );
        limiter.stats.waitedMs += wait;
        await limiter.sleep(wait);
      }
    }
  };
  return new Proxy(provider, {
    get(target, prop) {
      if (prop === "generate") return generate;
      if (prop === "stream") return undefined;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, prop) {
      return prop === "stream" ? false : Reflect.has(target, prop);
    },
  });
}
