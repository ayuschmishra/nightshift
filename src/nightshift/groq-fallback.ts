import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type { GroqModelUsage } from "./cycle-report.js";
import {
  BudgetExhaustedError,
  LongRateLimitError,
  RateLimiter,
  limitProvider,
  retryAfterHeaderMs,
  type RateLimits,
} from "./groq-limiter.js";
import { OUTPUT_RESERVE_TOKENS, requestBudget } from "./request-fit.js";

export type ModelStatus = {
  model: string;
  last24h: { requests: number; tokens: number };
  limits: RateLimits;
  availableNow: boolean;
  /** Epoch ms when it can take a full-size request again (now when it can already). */
  freeAt: number;
  reason: string;
};

/** Groq models Omega falls back through, in order, when one reaches its daily limit. */
export const GROQ_FALLBACK_MODELS = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"] as const;

/** The fallback order starting from `first` (a Groq model id, with or without "groq:"). */
export function fallbackOrder(first: string): string[] {
  const start = first.replace(/^groq:/, "");
  return [start, ...GROQ_FALLBACK_MODELS.filter((model) => model !== start)];
}

/** True for a Groq error that means a daily limit, which waiting a minute will not clear. */
export function isDailyLimitError(error: unknown): boolean {
  if (error instanceof BudgetExhaustedError || error instanceof LongRateLimitError) return true;
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    const text = current instanceof Error ? current.message : String(current);
    if (/\b(?:tokens|requests) per day\b|\b(?:TPD|RPD)\b/i.test(text)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** One usage file per model, so each keeps its own 24-hour budget across restarts. */
export function usageFile(dir: string, model: string): string {
  return join(dir, `groq-usage-${model.replace(/[^\w.-]+/g, "_")}.json`);
}

export type ModelPoolOptions = {
  models: string[];
  limits: RateLimits;
  makeProvider: (model: string) => ModelProvider;
  /** Folder for per-model usage files; none keeps usage in memory. */
  usageDir?: string;
  /** Usage file from before per-model budgets; adopted by the first model when it has none. */
  legacyUsageFile?: string;
  log?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Omega's Groq models, each with its own limiter and daily budget. One provider stands for the
 * pool: every call goes to the current model, and when that model's daily budget runs out (our
 * limiter refuses, or Groq answers with a per-day limit) the pool moves to the next model.
 */
export class ModelPool {
  readonly models: string[];
  readonly limiters: RateLimiter[];
  private readonly providers: ModelProvider[];
  /** Per model: the time before which it is not tried again, and why. */
  private readonly blocked: { until: number; reason: string }[];
  /** The model that answered the latest call. */
  lastModel?: string;

  constructor(private readonly options: ModelPoolOptions) {
    if (options.models.length === 0) throw new Error("ModelPool needs at least one model");
    this.models = options.models;
    this.limiters = options.models.map((model, index) => {
      const file = options.usageDir ? usageFile(options.usageDir, model) : undefined;
      if (index === 0 && file && options.legacyUsageFile && !existsSync(file) && existsSync(options.legacyUsageFile)) {
        copyFileSync(options.legacyUsageFile, file);
      }
      return new RateLimiter(options.limits, {
        file,
        log: options.log && ((message) => options.log?.(`[${model}] ${message}`)),
        now: options.now,
        sleep: options.sleep,
      });
    });
    this.providers = options.models.map((model, index) =>
      limitProvider(options.makeProvider(model), this.limiters[index]),
    );
    this.blocked = options.models.map(() => ({ until: 0, reason: "" }));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * How long a model stays out after `error`: a long 429 for the wait Groq asked; our own daily
   * budget until enough of the last 24 hours' calls age out; a per-day 429 from Groq for its
   * retry-after (an hour when it gives none). Other errors (a 413, say) do not block a model.
   */
  private blockUntil(index: number, error: unknown): number | undefined {
    const now = this.now();
    if (error instanceof LongRateLimitError) return now + error.waitMs;
    if (error instanceof BudgetExhaustedError) {
      return this.limiters[index].dailyFreeAt(requestBudget(this.options.limits) + OUTPUT_RESERVE_TOKENS);
    }
    if (isDailyLimitError(error)) return now + (retryAfterHeaderMs(error) ?? 60 * 60_000);
    return undefined;
  }

  /** Per model: last-24-hour use and when it can take a full-size request again. */
  status(): ModelStatus[] {
    const now = this.now();
    const full = requestBudget(this.options.limits) + OUTPUT_RESERVE_TOKENS;
    return this.models.map((model, index) => {
      const limiter = this.limiters[index];
      const blocked = this.blocked[index];
      const freeAt = Math.max(limiter.dailyFreeAt(full), blocked.until > now ? blocked.until : now);
      return {
        model,
        last24h: limiter.dailyUsage(),
        limits: limiter.limits,
        availableNow: freeAt <= now,
        freeAt,
        reason: blocked.until > now ? blocked.reason : freeAt > now ? "daily budget" : "",
      };
    });
  }

  /** The id agents select the pool by: the first model's provider id. */
  get id(): string {
    return this.providers[0].id;
  }

  /** The first model in preference order that is not blocked right now. */
  get currentModel(): string | undefined {
    const now = this.now();
    return this.models.find((_, index) => this.blocked[index].until <= now);
  }

  /**
   * A provider that runs each call on the first model not blocked, in preference order, and on a
   * daily or long rate limit blocks that model only until it frees up and tries the next.
   */
  provider(): ModelProvider {
    const generate = async (...args: Parameters<ModelProvider["generate"]>) => {
      let lastError: unknown;
      for (let index = 0; index < this.models.length; index++) {
        if (this.blocked[index].until > this.now()) continue;
        try {
          const response = await this.providers[index].generate(...args);
          this.lastModel = this.models[index];
          return response;
        } catch (error) {
          const until = this.blockUntil(index, error);
          if (until === undefined) throw error;
          lastError = error;
          const reason = error instanceof LongRateLimitError ? "rate limit" : "daily limit";
          this.blocked[index] = { until, reason };
          const next = this.models.slice(index + 1).find((_, i) => this.blocked[index + 1 + i].until <= this.now());
          this.options.log?.(
            `${this.models[index]} hit its ${reason}; unavailable until ${new Date(until).toLocaleString()}` +
              (next ? `; Omega switches to ${next}` : "; no Groq model has budget left"),
          );
        }
      }
      const freeAt = this.status().map((s) => `${s.model} at ${new Date(s.freeAt).toLocaleString()}`).join(", ");
      throw new BudgetExhaustedError(`every Groq model reached a limit; they free up: ${freeAt}`, { cause: lastError });
    };
    return new Proxy(this.providers[0], {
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

  usage(): GroqModelUsage[] {
    return this.models.map((model, index) => {
      const { requests, tokens, refused } = this.limiters[index].stats;
      return { model, requests, tokens, refused };
    });
  }
}
