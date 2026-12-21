import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { MAX_SNIPPET_LINES, readSourceSnippet } from "../agent/failure-analyst.js";
import { makeFixtureRoot } from "../agent/fixtures.js";
import { ModelPool } from "./groq-fallback.js";
import { RateLimiter, limitProvider, type RateLimits } from "./groq-limiter.js";
import {
  OMITTED_TOOL_RESULT,
  RequestTooLargeError,
  fitRequest,
  requestBudget,
  requestTokens,
} from "./request-fit.js";
import { scannerArgs, targetSonarConfig } from "./sonar.js";

const big = (n: number, ch = "x") => ch.repeat(n);

/** system, user, then three tool turns each returning a large file. */
function conversation(resultChars = 8000) {
  const messages: { role: string; content: string; toolCalls?: unknown[] }[] = [
    { role: "system", content: "You are a test-failure analyst." },
    { role: "user", content: "Run the tests." },
  ];
  for (let turn = 0; turn < 3; turn++) {
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${turn}`, name: "read_file", arguments: {} }] });
    messages.push({ role: "tool", content: `turn ${turn}: ${big(resultChars)}` });
  }
  return { messages, tools: [{ name: "read_file", description: "Read part of a file." }] };
}

test("the request budget follows each model's per-minute token limit", () => {
  assert.equal(requestBudget({ tpm: 6400 }), 4736);
  assert.equal(requestBudget({ tpm: 8000 }), 6176);
});

test("a whole request is capped: older tool results go first, then the newest is cut", () => {
  const request = conversation();
  const { request: fitted, tokens, before, omitted } = fitRequest(request, 2000);

  assert.ok(before > 6000);
  assert.ok(tokens <= 2000, `${tokens} tokens`);
  assert.equal(omitted, 2);
  const tool = fitted.messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.deepEqual(tool.slice(0, 2), [OMITTED_TOOL_RESULT, OMITTED_TOOL_RESULT]);
  assert.match(tool[2], /^turn 2: x+\n\.\.\.\[cut to fit the token cap\]$/);
  assert.equal(fitted.messages[0].content, "You are a test-failure analyst.", "the system prompt is kept");
  assert.equal(fitted.messages.filter((m) => m.toolCalls).length, 3, "every tool call is kept");
  assert.match(request.messages[3].content, /^turn 0: x{8000}$/, "the caller's request is not changed");
});

test("a request that fits is passed through as is, and tool schemas count", () => {
  const small = conversation(100);
  assert.equal(fitRequest(small, 10_000).request, small);
  const withTools = { messages: [], tools: [{ schema: big(4000) }] };
  assert.ok(requestTokens(withTools) >= 1000);
});

test("a request that cannot be cut enough is refused before it is sent", () => {
  const request = { messages: [{ role: "user", content: big(40_000) }] };
  assert.throws(() => fitRequest(request, 1000), RequestTooLargeError);
});

test("the wrapped provider sends the trimmed request and logs the trim", async () => {
  const sent: string[] = [];
  const messages: string[] = [];
  const provider = {
    id: "groq:m",
    supports: ["text"],
    async generate(request: { messages: unknown[] }) {
      sent.push(JSON.stringify(request.messages));
      return { content: "ok", usage: { totalTokens: 900 } };
    },
  } as unknown as ModelProvider;
  const limiter = new RateLimiter({ rpm: 100, rpd: 100, tpm: 6400, tpd: 1_000_000 }, { log: (m) => messages.push(m) });

  await limitProvider(provider, limiter).generate(conversation() as never);

  assert.ok(sent[0].length / 4 <= requestBudget(limiter.limits));
  assert.match(messages.join("\n"), /Request trimmed from \d+ to \d+ tokens \(cap 4736\): 1 older tool result\(s\) omitted/, "stops trimming once it fits");
});

test("a 413 or a short rate limit is not charged to the daily budget and does not block the model", async () => {
  let now = 1_000_000;
  const limits: RateLimits = { rpm: 100, rpd: 90, tpm: 6400, tpd: 180_000 };
  const fail: Record<string, Error | undefined> = {
    a: Object.assign(new Error("Request Entity Too Large"), { status: 413 }),
  };
  const calls: string[] = [];
  const pool = new ModelPool({
    models: ["a", "b"],
    limits,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    makeProvider: (model) =>
      ({
        id: `groq:${model}`,
        supports: ["text"],
        async generate() {
          calls.push(model);
          const error = fail[model];
          if (error) throw error;
          return { content: model, usage: { totalTokens: 100 } };
        },
      }) as unknown as ModelProvider,
  });

  await assert.rejects(pool.provider().generate({ messages: [] } as never), /Too Large/);
  assert.deepEqual(pool.limiters[0].dailyUsage(), { requests: 0, tokens: 0 }, "the 413 is not charged");
  assert.equal(pool.currentModel, "a", "a 413 does not block the model");

  fail.a = Object.assign(new Error("rate limited"), { status: 429, retryAfterMs: 120_000 });
  const answer = await pool.provider().generate({ messages: [] } as never);
  assert.equal(answer.content, "b");
  assert.deepEqual(pool.limiters[0].dailyUsage(), { requests: 0, tokens: 0 }, "the 429 is not charged");
  const [a] = pool.status();
  assert.equal(a.availableNow, false);
  assert.equal(a.freeAt, 1_000_000 + 120_500, "blocked only for the wait Groq asked");
  assert.equal(a.reason, "rate limit");

  now += 121_000;
  fail.a = undefined;
  assert.equal((await pool.provider().generate({ messages: [] } as never)).content, "a", "back on the first model");
});

test("a model out of daily budget frees up when its oldest calls leave the 24-hour window", () => {
  const now = 30 * 3_600_000;
  const at = [now - 20 * 3_600_000, now - 2 * 3_600_000];
  // Two calls of 4,500 tokens, 20 h and 2 h ago: a 5,000-token request fits once the first ages out.
  const file = join(makeFixtureRoot({}), "usage.json");
  writeFileSync(file, JSON.stringify({ calls: at.map((t) => ({ at: t, tokens: 4500 })) }));
  const limiter = new RateLimiter({ rpm: 100, rpd: 90, tpm: 6400, tpd: 10_000 }, { file, now: () => now });
  assert.equal(limiter.dailyFreeAt(5000), at[0] + 24 * 3_600_000);
  assert.equal(limiter.dailyFreeAt(500), now, "a small request fits now");
});

test("read_file sends only the relevant snippet of a long file", () => {
  const lines = Array.from({ length: 500 }, (_, i) => (i === 300 ? "export const merge = () => {};" : `// line ${i + 1}`));
  const root = makeFixtureRoot({ "source/merge.ts": lines.join("\n"), "source/small.ts": "a\nb\n" });

  const around = readSourceSnippet(root, "source/merge.ts", ["source"], { around: "export const merge" });
  assert.match(around, /301: export const merge/);
  assert.ok(around.split("\n").length <= MAX_SNIPPET_LINES + 2);
  assert.doesNotMatch(around, /^1: /m);

  const range = readSourceSnippet(root, "source/merge.ts", ["source"], { startLine: 10, endLine: 500 });
  assert.match(range, /^10: \/\/ line 10/);
  assert.match(range, /lines 10-89 of 500/);

  assert.match(readSourceSnippet(root, "source/merge.ts", ["source"]), /has 500 lines; first 60 shown/);
  assert.equal(readSourceSnippet(root, "source/small.ts", ["source"]), "1: a\n2: b\n3: ");
  assert.match(readSourceSnippet(root, "source/merge.ts", ["source"], { around: "nowhere" }), /no line of source\/merge\.ts contains/);
});

test("through the model pool, the whole request (system prompt, history, source snippets, tools) stays under each model's cap", async () => {
  const sent: { model: string; chars: number }[] = [];
  const limits: RateLimits = { rpm: 100, rpd: 90, tpm: 6400, tpd: 180_000 };
  const pool = new ModelPool({
    models: ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"],
    limits,
    makeProvider: (model) =>
      ({
        id: `groq:${model}`,
        supports: ["text"],
        async generate(request: { messages: unknown[]; tools: unknown }) {
          sent.push({ model, chars: JSON.stringify(request.messages).length + JSON.stringify(request.tools).length });
          return { content: "diagnosis", usage: { totalTokens: 500 } };
        },
      }) as unknown as ModelProvider,
  });
  // Roughly the 71 KB request Groq refused with a 413: a long system prompt, earlier turns and file reads.
  const messages: { role: string; content: string; toolCalls?: unknown[] }[] = [
    { role: "system", content: `You are a test-failure analyst. ${big(3000, "s")}` },
    { role: "user", content: "Run the tests. If any fail, find and explain the cause." },
  ];
  for (let turn = 0; turn < 6; turn++) {
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${turn}`, name: "read_file", arguments: {} }] });
    messages.push({ role: "tool", content: `source/utils/merge.ts lines: ${big(11_000, "m")}` });
  }
  const request = { messages, tools: [{ name: "read_file", description: big(800, "d") }] };
  assert.ok(requestTokens(request) > 16_000, "the request starts over the size Groq refused");

  await pool.provider().generate(request as never);

  assert.equal(sent.length, 1);
  assert.ok(sent[0].chars / 4 <= requestBudget(limits), `${Math.ceil(sent[0].chars / 4)} tokens sent`);
  assert.ok(sent[0].chars < 69_717, "under the byte limit the 413 named");
});

test("the target's SonarQube scan is its own project, with its work files outside the target repo", () => {
  const settings = {
    organization: "ayuschmishra",
    projectKey: "ayuschmishra_ky",
    sources: "source",
    tests: "test,test-d",
    branch: "nightshift-target",
  };
  assert.deepEqual(targetSonarConfig(settings, "/w", {}), { missing: "SONAR_TOKEN is not set" });
  assert.match(String((targetSonarConfig(undefined, "/w", { SONAR_TOKEN: "t" }) as { missing: string }).missing), /target\.sonar/);

  const config = targetSonarConfig(settings, "/ns/.nightshift/sonar-target", { SONAR_TOKEN: "t" });
  assert.ok(!("missing" in config));
  assert.equal(config.coverage, false);
  const args = scannerArgs(config);
  for (const arg of [
    "-Dsonar.projectKey=ayuschmishra_ky",
    "-Dsonar.organization=ayuschmishra",
    "-Dsonar.sources=source",
    "-Dsonar.tests=test,test-d",
    "-Dsonar.working.directory=/ns/.nightshift/sonar-target",
    "-Dsonar.branch.name=nightshift-target",
  ]) {
    assert.ok(args.includes(arg), arg);
  }
  assert.deepEqual(scannerArgs({ hostUrl: "h", organization: "o", projectKey: "k", token: "t" }), [], "nightshift's own scan uses its properties file");
});
