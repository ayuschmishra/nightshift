import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUGGY_CART_SOURCE,
  CART_TEST_SOURCE,
  RECORDED_FAILURE,
  makeFixtureRoot,
} from "../agent/fixtures.js";
import type { TirionRunner } from "../agent/repair-agent.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import type { RepairStepResult } from "./outcome.js";
import { runNightshift, snapshotSourceFiles, type NightshiftDeps } from "./pipeline.js";
import { summarizeTests } from "./report.js";
import { loadState, newRunState, paths, saveState } from "./state.js";

const PASSING: TestRunResult = {
  exitCode: 0,
  passed: true,
  files: [],
  output: "✔ cartTotal sums price * quantity over every item (0.2ms)\nℹ tests 3\nℹ pass 3\nℹ fail 0",
};

function cartProject(): string {
  return makeFixtureRoot({ "src/cart.ts": BUGGY_CART_SOURCE, "src/cart.test.ts": CART_TEST_SOURCE });
}

function cartSuite(root: string): TestRunResult {
  const source = readFileSync(join(root, "src/cart.ts"), "utf8");
  return source.includes("items.length - 1") ? RECORDED_FAILURE : PASSING;
}

const fixCart: TirionRunner = ({ root }) => {
  const file = join(root, "src/cart.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace("items.length - 1", "items.length"));
  return { exitCode: 0, answer: "Changed src/cart.ts line 9 to i < items.length.", stderr: "" };
};

function fakeDeps(overrides: Partial<NightshiftDeps> = {}) {
  const calls = { tests: 0, tirion: 0, prompts: [] as string[] };
  const deps: NightshiftDeps = {
    runTests: (root) => {
      calls.tests++;
      return (overrides.runTests ?? cartSuite)(root);
    },
    runTirion: (input) => {
      calls.tirion++;
      calls.prompts.push(input.prompt);
      return (overrides.runTirion ?? fixCart)(input);
    },
    analyze: overrides.analyze,
    now: () => new Date(2026, 11, 22, 2, 0, 0),
  };
  return { deps, calls };
}

function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

test("a green suite skips the repair and reports nothing to do", async () => {
  const root = cartProject();
  const { deps, calls } = fakeDeps({ runTests: () => PASSING });

  const result = await runNightshift(root, deps);

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "green");
  assert.equal(calls.tirion, 0);
  assert.equal(result.state.steps.repair.status, "skipped");
  assert.match(readFileSync(result.reportPath, "utf8"), /Nothing to repair/);
  assert.ok(existsSync(join(paths(root).reports, "latest.md")));
  assert.ok(existsSync(join(paths(root).runs, `${result.state.id}.json`)));
  assert.equal(existsSync(paths(root).lock), false, "the lock is released");
});

test("a failing suite is diagnosed, repaired by Tirion and verified", async () => {
  const root = cartProject();
  const { deps, calls } = fakeDeps({ analyze: async () => "Line 9 skips the last item." });

  const result = await runNightshift(root, deps);

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "repaired");
  assert.equal(calls.tests, 2);
  assert.match(calls.prompts[0], /Line 9 skips the last item\./);
  const repair = result.state.steps.repair.result as RepairStepResult;
  assert.deepEqual(repair.changedFiles, ["src/cart.ts"]);
  const report = readFileSync(result.reportPath, "utf8");
  assert.match(report, /repaired by Tirion, and the fix was verified/);
  assert.match(report, /Failing:\n- cartTotal sums price \* quantity over every item/);
  assert.match(report, /Files changed: src\/cart\.ts/);
  assert.match(report, /> Line 9 skips the last item\./);
});

test("a run that crashed during the repair resumes there without redoing finished steps", async () => {
  const root = cartProject();
  const crashed = newRunState(new Date(2026, 11, 22, 2, 0, 0));
  crashed.steps.baseline = { status: "done", attempts: 1, result: RECORDED_FAILURE };
  crashed.steps.analyze = { status: "skipped", attempts: 1, note: "no Omega model configured" };
  crashed.steps.repair = { status: "running", attempts: 1, checkpoint: { before: snapshotSourceFiles(root) } };
  saveState(root, crashed);
  writeFileSync(paths(root).lock, JSON.stringify({ pid: deadPid(), acquiredAt: crashed.startedAt }));
  const { deps, calls } = fakeDeps();

  const result = await runNightshift(root, deps);

  assert.equal(result.status, "done");
  assert.equal(result.state.id, crashed.id, "the same run continues");
  assert.equal(result.state.outcome, "repaired");
  assert.equal(calls.tests, 1, "only the verification run; the baseline was not repeated");
  assert.equal(calls.tirion, 1);
  assert.equal(result.state.recoveries, 1);
  assert.equal(result.state.steps.repair.attempts, 2);
  const log = result.state.recoveryLog.join("\n");
  assert.match(log, /stale lock from pid/);
  assert.match(log, /step repair was interrupted on attempt 1/);
  assert.match(readFileSync(result.reportPath, "utf8"), /Recovered from 1 interruption/);
});

test("a step interrupted too many times is given up and flagged", async () => {
  const root = cartProject();
  const crashed = newRunState(new Date(2026, 11, 22, 2, 0, 0));
  crashed.steps.baseline = { status: "done", attempts: 1, result: RECORDED_FAILURE };
  crashed.steps.analyze = { status: "skipped", attempts: 1 };
  crashed.steps.repair = { status: "running", attempts: 3, checkpoint: { before: {} } };
  saveState(root, crashed);
  const { deps, calls } = fakeDeps();

  const result = await runNightshift(root, deps);

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "needs_attention");
  assert.equal(calls.tirion, 0);
  assert.equal(result.state.steps.repair.status, "failed");
  assert.equal(result.state.steps.verify.status, "pending");
  assert.match(readFileSync(result.reportPath, "utf8"), /step repair failed: interrupted 3 times/);
});

test("a repair that edits a test is flagged instead of reported as fixed", async () => {
  const root = cartProject();
  const { deps } = fakeDeps({
    runTirion: ({ root: dir }) => {
      writeFileSync(join(dir, "src/cart.test.ts"), CART_TEST_SOURCE.replace("31", "11"));
      return fixCart({ root: dir, prompt: "" });
    },
  });

  const result = await runNightshift(root, deps);

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "needs_attention");
  const repair = result.state.steps.repair.result as RepairStepResult;
  assert.deepEqual(repair.protectedChanges, ["src/cart.test.ts"]);
});

test("a run does not start while another live process holds the lock", async () => {
  const root = cartProject();
  mkdirSync(paths(root).dir, { recursive: true });
  writeFileSync(paths(root).lock, JSON.stringify({ pid: process.pid, acquiredAt: "now" }));
  const { deps, calls } = fakeDeps();

  const result = await runNightshift(root, deps);

  assert.equal(result.status, "busy");
  assert.equal(result.holder.pid, process.pid);
  assert.equal(calls.tests, 0);
  assert.ok(existsSync(paths(root).lock), "another run's lock is left alone");
  assert.equal(loadState(root), undefined);
});

test("a corrupt state file is set aside and a new run starts", async () => {
  const root = cartProject();
  mkdirSync(paths(root).dir, { recursive: true });
  writeFileSync(paths(root).state, "{ not json");
  const { deps } = fakeDeps({ runTests: () => PASSING });

  const result = await runNightshift(root, deps);

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "green");
});

test("test summaries read node --test counts and failing names", () => {
  const summary = summarizeTests(RECORDED_FAILURE.output);
  assert.equal(summary.tests, 3);
  assert.equal(summary.fail, 1);
  assert.deepEqual(summary.failing, ["cartTotal sums price * quantity over every item"]);
});
