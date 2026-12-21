import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { makeFixtureRoot } from "../agent/fixtures.js";
import {
  AllModelsFailedError,
  GROQ_FALLBACK_MODELS,
  ModelPool,
  fallbackOrder,
  isDailyLimitError,
  isOutputParseError,
  rejectedOutputCode,
  withPlainAnswerNote,
  usageFile,
} from "./groq-fallback.js";
import { BudgetExhaustedError, type RateLimits } from "./groq-limiter.js";
import { defaultDeps } from "./pipeline.js";

const LIMITS: RateLimits = { rpm: 100, rpd: 2, tpm: 1_000_000, tpd: 1_000_000 };

/** Fake Groq models: each answers with its own name, or throws what `fail` says for it. */
function fakeModels(fail: Record<string, () => Error> = {}) {
  const calls: string[] = [];
  const makeProvider = (model: string) =>
    ({
      id: `groq:${model}`,
      supports: ["text"],
      async generate() {
        calls.push(model);
        const error = fail[model]?.();
        if (error) throw error;
        return { content: `answer from ${model}`, usage: { totalTokens: 100 } };
      },
    }) as unknown as ModelProvider;
  return { calls, makeProvider };
}

test("the fallback order starts from the configured model and covers the three Groq models", () => {
  assert.deepEqual(fallbackOrder("groq:openai/gpt-oss-120b"), [...GROQ_FALLBACK_MODELS]);
  assert.deepEqual(fallbackOrder("qwen/qwen3.8-27b"), ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
});

test("when a model's own daily budget runs out, the pool moves to the next model", async () => {
  const messages: string[] = [];
  const { calls, makeProvider } = fakeModels();
  const pool = new ModelPool({ models: [...GROQ_FALLBACK_MODELS], limits: LIMITS, makeProvider, log: (m) => messages.push(m) });
  const provider = pool.provider();

  const answers: string[] = [];
  for (let i = 0; i < 5; i++) {
    answers.push(String((await provider.generate({ messages: [] } as never)).content));
  }

  assert.deepEqual(calls, [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-120b",
    "qwen/qwen3.8-27b",
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-20b",
  ]);
  assert.equal(answers[2], "answer from qwen/qwen3.8-27b");
  assert.equal(pool.lastModel, "openai/gpt-oss-20b");
  assert.match(messages.join("\n"), /openai\/gpt-oss-120b hit its daily limit; unavailable until .+; Omega switches to qwen\/qwen3\.8-27b/);
  assert.deepEqual(
    pool.usage().map((u) => [u.model, u.requests, u.refused]),
    [
      ["openai/gpt-oss-120b", 2, 1],
      ["qwen/qwen3.8-27b", 2, 1],
      ["openai/gpt-oss-20b", 1, 0],
    ],
  );
});

test("a per-day 429 from Groq also switches models; other errors do not", async () => {
  const daily = () =>
    Object.assign(new Error("Rate limit reached for model `openai/gpt-oss-120b` on tokens per day (TPD): Limit 200000"), {
      status: 429,
      retryAfterMs: 1,
    });
  const { calls, makeProvider } = fakeModels({ "openai/gpt-oss-120b": daily });
  const pool = new ModelPool({ models: [...GROQ_FALLBACK_MODELS], limits: LIMITS, makeProvider, sleep: async () => {} });

  const response = await pool.provider().generate({ messages: [] } as never);

  assert.equal(response.content, "answer from qwen/qwen3.8-27b");
  assert.equal(calls.at(-1), "qwen/qwen3.8-27b");

  const broken = fakeModels({ "openai/gpt-oss-120b": () => new Error("401 invalid api key") });
  const strict = new ModelPool({ models: [...GROQ_FALLBACK_MODELS], limits: LIMITS, makeProvider: broken.makeProvider });
  await assert.rejects(strict.provider().generate({ messages: [] } as never), /401/);
  assert.deepEqual(broken.calls, ["openai/gpt-oss-120b"]);
});

test("a 429 asking for a wait over 60s switches models at once instead of sleeping", async () => {
  const sleeps: number[] = [];
  const long = () => Object.assign(new Error("Rate limit reached"), { status: 429, retryAfterMs: 869_000 });
  const { calls, makeProvider } = fakeModels({ "qwen/qwen3.8-27b": long });
  const pool = new ModelPool({
    models: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
    limits: LIMITS,
    makeProvider,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  const response = await pool.provider().generate({ messages: [] } as never);

  assert.equal(response.content, "answer from openai/gpt-oss-20b");
  assert.deepEqual(calls, ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"]);
  assert.deepEqual(sleeps, [], "no 14-minute sleep");
});

test("a usage file that cannot be saved does not fail the model call", async () => {
  const messages: string[] = [];
  const { makeProvider } = fakeModels();
  const pool = new ModelPool({
    models: ["model-a"],
    limits: LIMITS,
    makeProvider,
    usageDir: join(makeFixtureRoot({ "blocked": "a file, not a folder" }), "blocked"),
    log: (m) => messages.push(m),
  });
  const response = await pool.provider().generate({ messages: [] } as never);
  assert.equal(response.content, "answer from model-a");
  assert.match(messages.join("\n"), /could not save Groq usage/);
});

const parseFailed = () =>
  Object.assign(
    new Error(
      'Model provider groq:openai/gpt-oss-120b failed: 400 {"error":{"message":"Parsing failed.","type":"invalid_request_error","code":"output_parse_failed"}}',
    ),
    { status: 400 },
  );

test("output_parse_failed is retried once on the same model, and a retry that works is used", async () => {
  const messages: string[] = [];
  let first = true;
  const { calls, makeProvider } = fakeModels({
    "openai/gpt-oss-120b": () => {
      if (!first) return undefined as unknown as Error;
      first = false;
      return parseFailed();
    },
  });
  const pool = new ModelPool({ models: [...GROQ_FALLBACK_MODELS], limits: LIMITS, makeProvider, log: (m) => messages.push(m) });

  const response = await pool.provider().generate({ messages: [] } as never);

  assert.equal(response.content, "answer from openai/gpt-oss-120b");
  assert.deepEqual(calls, ["openai/gpt-oss-120b", "openai/gpt-oss-120b"]);
  assert.match(messages.join("\n"), /output_parse_failed on attempt 1 of 2; retrying the same model[\s\S]*retry 1 succeeded/);
  assert.equal(pool.lastModel, "openai/gpt-oss-120b");
});

test("output_parse_failed twice switches to the next model without blocking the first", async () => {
  const messages: string[] = [];
  const { calls, makeProvider } = fakeModels({ "openai/gpt-oss-120b": parseFailed });
  const pool = new ModelPool({ models: [...GROQ_FALLBACK_MODELS], limits: LIMITS, makeProvider, log: (m) => messages.push(m) });

  const response = await pool.provider().generate({ messages: [] } as never);

  assert.equal(response.content, "answer from qwen/qwen3.8-27b");
  assert.deepEqual(calls, ["openai/gpt-oss-120b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"]);
  assert.match(messages.join("\n"), /had its output rejected \(output_parse_failed\) 2 times; Omega switches to qwen\/qwen3\.8-27b/);
  assert.equal(pool.currentModel, "openai/gpt-oss-120b", "a parse failure is not a limit");
  assert.deepEqual(pool.limiters[0].dailyUsage(), { requests: 0, tokens: 0 }, "refused calls are not charged");
});

test("when every model gives unparseable output the call fails, so the diagnosis is skipped", async () => {
  const { calls, makeProvider } = fakeModels({
    "openai/gpt-oss-120b": parseFailed,
    "qwen/qwen3.8-27b": parseFailed,
    "openai/gpt-oss-20b": parseFailed,
  });
  const pool = new ModelPool({ models: [...GROQ_FALLBACK_MODELS], limits: LIMITS, makeProvider });

  await assert.rejects(
    pool.provider().generate({ messages: [] } as never),
    (error: Error) =>
      error instanceof AllModelsFailedError &&
      /openai\/gpt-oss-120b: output_parse_failed 2 times; qwen\/qwen3\.8-27b: output_parse_failed 2 times; openai\/gpt-oss-20b/.test(error.message),
  );
  assert.equal(calls.length, 6, "each model tried twice");
  const root = makeFixtureRoot({ "src/cart.ts": "export {};\n" });
  const deps = defaultDeps("groq:openai/gpt-oss-120b", root, { pool });
  await assert.rejects(deps.analyze!(root, { exitCode: 1, passed: false, files: [], output: "  ✖ x" }), AllModelsFailedError);
});

test("a tool call on a no-tools turn (tool_use_failed) is retried with a plain-answer note, then falls back", async () => {
  const toolUse = () =>
    Object.assign(
      new Error(
        'failed: 400 {"error":{"message":"tool call validation failed: attempted to call tool \'read_file\' but request.tool_choice is \'none\'","code":"tool_use_failed"}}',
      ),
      { status: 400 },
    );
  const seen: unknown[] = [];
  const calls: string[] = [];
  const pool = new ModelPool({
    models: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
    limits: LIMITS,
    makeProvider: (model) =>
      ({
        id: `groq:${model}`,
        supports: ["text"],
        async generate(request: { messages: { content: string }[] }) {
          calls.push(model);
          seen.push(request.messages.at(-1)?.content);
          if (model === "qwen/qwen3.8-27b") throw toolUse();
          return { content: "diagnosis", usage: { totalTokens: 10 } };
        },
      }) as unknown as ModelProvider,
  });
  const request = { toolChoice: "none", messages: [{ role: "user", content: "why?" }] };

  const response = await pool.provider().generate(request as never);

  assert.equal(response.content, "diagnosis");
  assert.deepEqual(calls, ["qwen/qwen3.8-27b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"]);
  assert.equal(seen[0], "why?");
  assert.match(String(seen[1]), /Answer now in plain text/, "the retry carries the note");
  assert.equal(request.messages.length, 1, "the caller's request is not changed");
  assert.equal(withPlainAnswerNote({ messages: [] }).messages.length, 0, "only no-tools turns get the note");
});

test("output_parse_failed is recognised in the error or its cause", () => {
  assert.equal(rejectedOutputCode(new Error('400 {"code":"tool_use_failed"}')), "tool_use_failed");
  assert.ok(isOutputParseError(parseFailed()));
  assert.ok(isOutputParseError(new Error("wrapped", { cause: parseFailed() })));
  assert.ok(!isOutputParseError(new Error("400 invalid model")));
});

test("when every model is out of budget the last refusal is thrown", async () => {
  const { makeProvider } = fakeModels();
  const pool = new ModelPool({ models: ["a", "b"], limits: { ...LIMITS, rpd: 1 }, makeProvider });
  const provider = pool.provider();
  await provider.generate({ messages: [] } as never);
  await provider.generate({ messages: [] } as never);
  await assert.rejects(provider.generate({ messages: [] } as never), BudgetExhaustedError);
});

test("each model keeps its own usage file, and the first adopts the old shared one", () => {
  const dir = makeFixtureRoot({});
  const legacy = join(dir, "groq-usage.json");
  writeFileSync(legacy, JSON.stringify({ calls: [{ at: Date.now(), tokens: 500 }] }));
  const { makeProvider } = fakeModels();
  const pool = new ModelPool({ models: [...GROQ_FALLBACK_MODELS], limits: LIMITS, makeProvider, usageDir: dir, legacyUsageFile: legacy });

  assert.deepEqual(pool.limiters[0].dailyUsage(), { requests: 1, tokens: 500 });
  assert.deepEqual(pool.limiters[1].dailyUsage(), { requests: 0, tokens: 0 });
  assert.ok(existsSync(usageFile(dir, "openai/gpt-oss-120b")));
  assert.match(usageFile(dir, "qwen/qwen3.8-27b"), /groq-usage-qwen_qwen3\.8-27b\.json$/);
});

test("daily-limit errors are told apart from other failures", () => {
  assert.ok(isDailyLimitError(new BudgetExhaustedError("budget")));
  assert.ok(isDailyLimitError(new Error("x", { cause: new Error("Limit 100, Used 100 on requests per day (RPD)") })));
  assert.ok(!isDailyLimitError(new Error("tokens per minute (TPM): try again in 2s")));
});

test("the diagnosis records which model wrote it", async () => {
  const root = makeFixtureRoot({ "src/cart.ts": "export {};\n" });
  const { makeProvider } = fakeModels();
  const pool = new ModelPool({ models: ["model-a", "model-b"], limits: { ...LIMITS, rpd: 1 }, makeProvider });
  pool.limiters[0].settle(await pool.limiters[0].acquire(10), 10); // model-a's budget is now used up
  const deps = defaultDeps("groq:model-a", root, { pool });
  const result = await deps.analyze?.(root, { exitCode: 1, passed: false, files: [], output: "  ✖ x" });
  assert.deepEqual(result, { analysis: "answer from model-b", model: "model-b" });
});
