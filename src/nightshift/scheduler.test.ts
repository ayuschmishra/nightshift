import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { makeFixtureRoot } from "../agent/fixtures.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import { nextRunAt, parseTime, runScheduler } from "./scheduler.js";
import { newRunState, paths, saveState } from "./state.js";

const PASSING: TestRunResult = { exitCode: 0, passed: true, files: [], output: "ℹ tests 1\nℹ pass 1" };

test("nextRunAt picks today when the time is still ahead, otherwise tomorrow", () => {
  const evening = new Date(2026, 11, 21, 22, 0);
  assert.deepEqual(nextRunAt("23:30", evening), new Date(2026, 11, 21, 23, 30));
  assert.deepEqual(nextRunAt("02:00", evening), new Date(2026, 11, 22, 2, 0));
  assert.deepEqual(nextRunAt("22:00", evening), new Date(2026, 11, 22, 22, 0));
  assert.throws(() => parseTime("25:00"), /Invalid time/);
  assert.throws(() => parseTime("2am"), /Invalid time/);
});

test("the scheduler resumes an interrupted run, then runs at the scheduled time", async () => {
  const root = makeFixtureRoot({ "src/app.ts": "export {};\n" });
  const interrupted = newRunState(new Date(2026, 11, 21, 2, 0));
  interrupted.steps.baseline = { status: "running", attempts: 1 };
  saveState(root, interrupted);

  let now = new Date(2026, 11, 21, 22, 0);
  const runTimes: Date[] = [];
  const messages: string[] = [];
  const results = await runScheduler({
    root,
    at: "02:00",
    once: true,
    deps: {
      runTests: () => {
        runTimes.push(now);
        return PASSING;
      },
      runTirion: () => assert.fail("Tirion is not needed for a green suite"),
      now: () => now,
    },
    sleep: async (ms) => {
      assert.ok(ms <= 60_000, "the scheduler wakes at least once a minute");
      now = new Date(now.getTime() + ms);
    },
    log: (message) => messages.push(message),
  });

  assert.equal(results.length, 2);
  assert.deepEqual(runTimes, [new Date(2026, 11, 21, 22, 0), new Date(2026, 11, 22, 2, 0)]);
  const [resumed, scheduled] = results;
  assert.equal(resumed.status, "done");
  assert.equal(resumed.state.id, interrupted.id);
  assert.equal(resumed.state.recoveries, 1);
  assert.equal(scheduled.status, "done");
  assert.notEqual(scheduled.state.id, interrupted.id);
  assert.match(messages.join("\n"), /Found an interrupted run; resuming it now\./);
  assert.equal(readdirSync(paths(root).runs).length, 2);
});
