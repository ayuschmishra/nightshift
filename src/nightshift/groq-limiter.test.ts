import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { makeFixtureRoot } from "../agent/fixtures.js";
import {
  BudgetExhaustedError,
  GROQ_FREE_LIMITS,
  RateLimiter,
  groqLimits,
  limitProvider,
  rateLimitWait,
  type RateLimits,
} from "./groq-limiter.js";

function clock(start = 1_000_000) {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
    sleeps,
  };
}

const LIMITS: RateLimits = { rpm: 2, rpd: 5, tpm: 10_000, tpd: 100_000 };

test("default limits are 80% of Groq's free plan and env vars override them", () => {
  assert.deepEqual(groqLimits({}), { rpm: 8, rpd: 80, tpm: 6400, tpd: 160_000 });
  assert.equal(groqLimits({ GROQ_RPM: "25" }).rpm, 25);
  assert.equal(groqLimits({ GROQ_RPM: "nope" }).rpm, Math.floor(GROQ_FREE_LIMITS.rpm * 0.8));
});

test("requests over the per-minute limit wait for the window to free up", async () => {
  const c = clock();
  const limiter = new RateLimiter(LIMITS, { now: c.now, sleep: c.sleep });

  await limiter.acquire(100);
  await limiter.acquire(100);
  await limiter.acquire(100);

  assert.equal(c.sleeps.length, 1);
  assert.ok(c.sleeps[0] >= 60_000 && c.sleeps[0] <= 61_000);
  assert.equal(limiter.stats.throttledWaits, 1);
  assert.equal(limiter.stats.requests, 3);
});

test("the token-per-minute limit also throttles", async () => {
  const c = clock();
  const limiter = new RateLimiter({ ...LIMITS, rpm: 100, tpm: 1000 }, { now: c.now, sleep: c.sleep });
  await limiter.acquire(800);
  await limiter.acquire(800);
  assert.equal(limiter.stats.throttledWaits, 1);
});

test("the daily budget refuses requests instead of waiting, and survives a restart", async () => {
  const c = clock();
  const file = join(makeFixtureRoot({}), "usage.json");
  const first = new RateLimiter({ ...LIMITS, rpm: 100 }, { file, now: c.now, sleep: c.sleep });
  for (let i = 0; i < 5; i++) first.settle(await first.acquire(10), 50);

  const restarted = new RateLimiter({ ...LIMITS, rpm: 100 }, { file, now: c.now, sleep: c.sleep });
  assert.deepEqual(restarted.dailyUsage(), { requests: 5, tokens: 250 });
  await assert.rejects(restarted.acquire(10), BudgetExhaustedError);
  assert.equal(restarted.stats.refused, 1);

  c.advance(24 * 60 * 60_000);
  await restarted.acquire(10);
});

function fakeProvider(replies: (Error | { content: string; usage?: { totalTokens: number } })[]) {
  const calls: unknown[] = [];
  const provider = {
    id: "groq:test",
    supports: ["text"],
    async generate(request: unknown) {
      calls.push(request);
      const reply = replies.shift();
      if (!reply) throw new Error("no more replies");
      if (reply instanceof Error) throw reply;
      return reply;
    },
    async *stream() {
      yield { type: "completed" };
    },
  } as unknown as ModelProvider;
  return { provider, calls };
}

test("the wrapped provider meters calls, records real usage and hides streaming", async () => {
  const c = clock();
  const limiter = new RateLimiter(LIMITS, { now: c.now, sleep: c.sleep });
  const { provider } = fakeProvider([{ content: "ok", usage: { totalTokens: 321 } }]);
  const limited = limitProvider(provider, limiter);

  assert.equal(limited.id, "groq:test");
  assert.equal("stream" in limited, false);
  assert.equal(limited.stream, undefined);
  const response = await limited.generate({ messages: [{ role: "user", content: "hi" }] } as never);

  assert.equal(response.content, "ok");
  assert.equal(limiter.stats.tokens, 321);
});

test("a 429 is retried after the wait Groq asks for", async () => {
  const c = clock();
  const limiter = new RateLimiter({ ...LIMITS, rpm: 100 }, { now: c.now, sleep: c.sleep });
  const rateLimited = Object.assign(
    new Error("Rate limit reached for model openai/gpt-oss-120b. Please try again in 2.5s."),
    { status: 429 },
  );
  const { provider, calls } = fakeProvider([rateLimited, { content: "ok" }]);

  const response = await limitProvider(provider, limiter).generate({ messages: [] } as never);

  assert.equal(response.content, "ok");
  assert.equal(calls.length, 2);
  assert.deepEqual(c.sleeps, [3000]);
  assert.equal(limiter.stats.rateLimitErrors, 1);
});

test("other provider errors are not retried", async () => {
  const limiter = new RateLimiter(LIMITS, clock());
  const { provider, calls } = fakeProvider([new Error("401 invalid api key")]);
  await assert.rejects(limitProvider(provider, limiter).generate({ messages: [] } as never), /401/);
  assert.equal(calls.length, 1);
});

test("rate-limit waits are read from the error, with a backoff otherwise", () => {
  assert.equal(rateLimitWait(new Error("boom"), 0), undefined);
  assert.equal(rateLimitWait(new Error("429: try again in 1m2s"), 0), 62_500);
  assert.equal(rateLimitWait(new Error("x", { cause: new Error("retry-after: 4") }), 0), undefined);
  assert.equal(rateLimitWait(new Error("429", { cause: new Error("retry-after: 4") }), 0), 4500);
  assert.equal(rateLimitWait(Object.assign(new Error("slow down"), { status: 429 }), 2), 40_000);
  assert.equal(rateLimitWait(Object.assign(new Error("slow down"), { status: 429 }), 9), 60_000);
});
