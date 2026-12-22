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
  assert.ok(ledger.a.tokens > 3072);
  const resumed = structuredClone(ledger);
  await assert.rejects(budgeted(pool, resumed, () => saves++, () => call()), /per-bug/);
  assert.equal(calls.length, 6);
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

test("a model reaching its 90% ceiling falls back without charging the skipped dispatch", async () => {
  const ledger: Ledger = {};
  const calls: string[] = [];
  const { pool, call } = fixture((model) => calls.push(model), 2);
  await budgeted(pool, ledger, () => {}, async () => { await call(); await call(); });
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(ledger.a.requests, 1);
  assert.equal(ledger.b.requests, 1);
});
