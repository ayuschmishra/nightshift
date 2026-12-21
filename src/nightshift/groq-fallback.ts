import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type { GroqModelUsage } from "./cycle-report.js";
import {
  BudgetExhaustedError,
  LongRateLimitError,
  RateLimiter,
  limitProvider,
  type RateLimits,
} from "./groq-limiter.js";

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
  private current = 0;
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
  }

  /** The id agents select the pool by: the first model's provider id. */
  get id(): string {
    return this.providers[0].id;
  }

  get currentModel(): string {
    return this.models[Math.min(this.current, this.models.length - 1)];
  }

  /** A provider that runs each call on the current model and falls back on a daily limit. */
  provider(): ModelProvider {
    const generate = async (...args: Parameters<ModelProvider["generate"]>) => {
      let lastError: unknown;
      while (this.current < this.models.length) {
        const index = this.current;
        try {
          const response = await this.providers[index].generate(...args);
          this.lastModel = this.models[index];
          return response;
        } catch (error) {
          if (!isDailyLimitError(error)) throw error;
          lastError = error;
          this.current = index + 1;
          const next = this.models[this.current];
          this.options.log?.(
            `${this.models[index]} reached its daily limit` +
              (next ? `; Omega switches to ${next}` : "; no Groq model has budget left"),
          );
        }
      }
      throw lastError ?? new BudgetExhaustedError("every Groq model reached its daily limit");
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
