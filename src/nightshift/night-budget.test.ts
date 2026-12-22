import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelProvider } from "@future-agi/omega-core";
import { ModelPool } from "./groq-fallback.js";
import { budgeted, preflight } from "./night-budget.js";

type Ledger = Record<string, { requests: number; tokens: number }>;
function fixture(dispatch: (model: string, cap: number) => void, rpd = 100, tpd = 100_000) {
  const pool = new ModelPool({
    models: ["a", "b"],
    limits: { rpm: 100, tpm: 40_000, rpd, tpd },
    sleep: async () => {},
    makeProvider: (model) => ({
      id: model,
      async generate(request: { maxOutputTokens: number }) {
        dispatch(model, request.maxOutputTokens);
        return { content: "ok", usage: { totalTokens: 1 } };
      },
    }) as unknown as ModelProvider,
  });
  const provider = pool.provider();
  const call = (content = "hi") => provider.generate({ messages: [{ role: "user", content }], maxOutputTokens: 5000 } as never);
  return { pool, call };
}

test("preflight sees free capacity when the clock ticks during status collection", () => {
  let now = 100;
  const pool = new ModelPool({
    models: ["a"], limits: { rpm: 10, tpm: 6400, rpd: 90, tpd: 180000 },
    now: () => now++, makeProvider: () => ({ id: "a" }) as ModelProvider,
  });
  preflight(pool, 1);
});

test("preflight aggregates models after daily headroom and checks both dimensions", () => {
  const { pool } = fixture(assert.fail);
  preflight(pool, 6);
  assert.throws(() => preflight(pool, 7), /10%/);
  assert.throws(() => preflight(fixture(assert.fail, 3).pool, 1), /10%/);
});

test("every 429, parse retry and fallback is charged before dispatch and survives restart", async () => {
  const ledger: Ledger = {};
  let saves = 0;
  const calls: string[] = [];
  const { pool, call } = fixture((model, cap) => {
    calls.push(model);
    assert.ok(saves >= calls.length);
    assert.equal(cap, 1024);
    if (calls.length === 1) throw new Error("429");
    if (model === "a") throw new Error("output_parse_failed");
  });
  await budgeted(pool, ledger, () => saves++, () => call());
  assert.deepEqual(calls, ["a", "a", "a", "b"]);
  assert.equal(ledger.a.requests, 3);
  assert.equal(ledger.b.tokens, 1);
  assert.ok(ledger.a.tokens > 2048 && ledger.a.tokens < 3072);
  const resumed = structuredClone(ledger);
  resumed.a.requests = 12;
  await assert.rejects(budgeted(pool, resumed, () => saves++, () => call()), /per-bug/);
  assert.equal(calls.length, 6);
});

test("last request or token reserve forces a plain answer retaining evidence and tool observations", async () => {
  for (const [requests, tokens] of [[14, 100], [2, 17500]]) {
    const sent: { toolChoice?: string; tools?: unknown[]; messages: unknown[] }[] = [];
    const pool = new ModelPool({
      models: ["a"], limits: { rpm: 10, tpm: 6400, rpd: 90, tpd: 180000 },
      makeProvider: () => ({ id: "a", async generate(request: typeof sent[number]) {
        sent.push(request);
        return { content: "cause", usage: { totalTokens: 200 } };
      } }) as unknown as ModelProvider,
    });
    const ledger = { a: { requests, tokens } };
    const call = () => pool.provider().generate({
      messages: [{ role: "user", content: "failure evidence" }, { role: "tool", content: "read code" }],
      tools: [{ name: "read_file" }],
    } as never);
    await budgeted(pool, ledger, () => {}, call);
    assert.equal(sent[0].toolChoice, "none");
    assert.deepEqual(sent[0].tools, []);
    assert.match(JSON.stringify(sent[0].messages), /failure evidence.*read code.*plain text/);
    assert.equal(ledger.a.requests, requests + 1);
    if (requests === 14) await assert.rejects(budgeted(pool, ledger, () => {}, call), /15 requests/);
    assert.equal(sent.length, 1);
  }
});

test("429s on the final turn consume requests, not the tokens reserved for fallback", async () => {
  const { pool, call } = fixture(model => {
    if (model === "a") throw new Error("429");
  });
  const usage: Ledger = { a: { requests: 10, tokens: 18000 } };
  await budgeted(pool, usage, () => {}, () => call("x".repeat(6500)));
  assert.deepEqual(usage.a, { requests: 12, tokens: 18000 });
  assert.deepEqual(usage.b, { requests: 1, tokens: 1 });
  assert.equal(pool.limiters[0].dailyUsage().tokens, 0);
});

test("UTF-8 byte bound, failed persistence and closed scopes prevent dispatch", async () => {
  const { pool, call } = fixture(assert.fail);
  await assert.rejects(budgeted(pool, {}, assert.fail, () => call("界".repeat(10_000))), /per-bug/);
  await assert.rejects(budgeted(pool, {}, () => { throw new Error("disk full"); }, () => call()), /disk full/);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let late!: Promise<unknown>;
  await assert.rejects(budgeted(pool, {}, assert.fail, async () => {
    late = gate.then(() => call());
    throw new Error("timeout");
  }), /timeout/);
  release();
  await assert.rejects(late, /closed/);
});

test("daily reserve blocks a model until the real rolling expiry, not the current time", async () => {
  const { pool, call } = fixture(() => {});
  const first = pool.limiters[0];
  const saved = await first.acquire(92000);
  first.settle(saved);
  assert.equal(pool.status(true)[0].availableNow, false);
  const ledger: Ledger = {};
  await budgeted(pool, ledger, () => {}, async () => { await call(); await call(); });
  assert.equal(pool.status()[0].freeAt, saved.at + 86400000);
  assert.equal(first.stats.refused, 1);
  assert.equal(ledger.b.requests, 2);
});

test("a model reaching its 90% ceiling falls back without charging the skipped dispatch", async () => {
  const ledger: Ledger = {};
  const calls: string[] = [];
  const { pool, call } = fixture((model) => calls.push(model), 2);
  await budgeted(pool, ledger, () => {}, async () => { await call(); await call(); });
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(ledger.a.requests, 1);
  assert.equal(ledger.b.requests, 1);
});
