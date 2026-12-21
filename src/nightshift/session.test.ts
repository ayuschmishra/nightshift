import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  BUGGY_CART_SOURCE,
  CART_TEST_SOURCE,
  RECORDED_FAILURE,
  makeFixtureRoot,
} from "../agent/fixtures.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import { RateLimiter } from "./groq-limiter.js";
import { createLogger, localTimestamp } from "./logger.js";
import { parseDuration } from "./keep-awake.js";
import type { NightshiftDeps } from "./pipeline.js";
import { loadSession, newSession, noChangeStreak, runSession } from "./session.js";
import type { SonarResult } from "./sonar.js";
import { paths, writeJsonAtomic } from "./state.js";

const PASSING: TestRunResult = {
  exitCode: 0,
  passed: true,
  files: [],
  output: "ℹ tests 3\nℹ pass 3\nℹ fail 0",
};
const MIN = 60_000;
const SONAR_OK: SonarResult = {
  qualityGate: "OK",
  conditions: [],
  measures: { bugs: "0", coverage: "82.3" },
  dashboardUrl: "https://sonarcloud.io/dashboard?id=x",
  scannerExitCode: 0,
};

function cartSuite(root: string): TestRunResult {
  return readFileSync(join(root, "src/cart.ts"), "utf8").includes("items.length - 1")
    ? RECORDED_FAILURE
    : PASSING;
}

/** A fake clock the session's sleeps move forward; each step of a check takes `stepMs`. */
function harness(root: string, options: { stepMs?: number; bugAtCheck?: number } = {}) {
  let now = new Date(2026, 11, 22, 0, 0, 0).getTime();
  const sonarChecks: number[] = [];
  const checks: number[] = [];
  const messages: string[] = [];
  const limiter = new RateLimiter({ rpm: 8, rpd: 80, tpm: 6400, tpd: 160_000 }, { now: () => now });
  const depsFor = ({ index, final }: { index: number; final: boolean }): NightshiftDeps => {
    checks.push(index);
    if (index === options.bugAtCheck) writeFileSync(join(root, "src/cart.ts"), BUGGY_CART_SOURCE);
    return {
      runTests: (dir) => {
        now += options.stepMs ?? 1000;
        return cartSuite(dir);
      },
      runTirion: ({ root: dir }) => {
        const file = join(dir, "src/cart.ts");
        writeFileSync(file, readFileSync(file, "utf8").replace("items.length - 1", "items.length"));
        return { exitCode: 0, answer: "Fixed line 9.", stderr: "" };
      },
      analyze: async () => {
        limiter.settle(await limiter.acquire(500), 700);
        return "Line 9 skips the last item.";
      },
      ...(index === 0 || final
        ? {
            sonar: async () => {
              sonarChecks.push(index);
              return SONAR_OK;
            },
          }
        : { sonarUnavailable: "SonarQube runs on the first and final checks" }),
      now: () => new Date(now),
    };
  };
  return {
    depsFor,
    limiter,
    sonarChecks,
    checks,
    messages,
    now: () => new Date(now),
    sleep: async (ms: number) => {
      assert.ok(ms <= MIN, "the session wakes at least once a minute");
      now += ms;
    },
    log: (message: string) => messages.push(message),
  };
}

function cartProject(): string {
  return makeFixtureRoot({ "src/cart.ts": BUGGY_CART_SOURCE.replace("items.length - 1", "items.length"), "src/cart.test.ts": CART_TEST_SOURCE });
}

test("a session checks every interval, runs a final check, and writes the morning report", async () => {
  const root = cartProject();
  const h = harness(root, { bugAtCheck: 2 });

  const result = await runSession({
    root,
    durationMs: 60 * MIN,
    intervalMs: 15 * MIN,
    depsFor: h.depsFor,
    now: h.now,
    sleep: h.sleep,
    log: h.log,
    logFile: "C:/logs/session.log",
    model: "groq:openai/gpt-oss-120b",
    limiter: h.limiter,
  });

  assert.equal(result.status, "done");
  const { state } = result;
  assert.equal(state.cycles.length, 5, "checks at 0, 15, 30, 45 min and a final one at 60");
  assert.deepEqual(
    state.cycles.map((cycle) => Math.round((Date.parse(cycle.scheduledFor) - Date.parse(state.startedAt)) / MIN)),
    [0, 15, 30, 45, 60],
  );
  assert.deepEqual(state.cycles.map((cycle) => cycle.outcome), ["green", "green", "repaired", "green", "green"]);
  assert.deepEqual(h.sonarChecks, [0, 4], "SonarQube runs on the first and final checks only");
  assert.equal(state.cycles[4].final, true);
  assert.deepEqual(state.cycles[2].repairedFiles, ["src/cart.ts"]);
  assert.equal(state.groq?.stats.requests, 1);

  const report = readFileSync(result.reportPath, "utf8");
  assert.equal(readFileSync(join(paths(root).reports, "morning-report.md"), "utf8"), report);
  assert.match(report, /\*\*5 checks completed; 1 repair\(s\) made and verified; the code ended green\.\*\*/);
  assert.match(report, /Planned: 1h 0m, a check every 15 min/);
  assert.match(report, /Log: C:\/logs\/session\.log/);
  assert.match(report, /### Check 3 [\s\S]*Failing: cartTotal sums price \* quantity over every item/);
  assert.match(report, /> Line 9 skips the last item\./);
  assert.match(report, /Quality gate: \*\*Passed\*\*/);
  assert.match(report, /This session: 1 requests, 700 tokens/);
  assert.match(report, /\| 5 \| .* \| green \| final; SonarQube: OK \|/);
  assert.ok(existsSync(join(paths(root).sessions, `${state.id}.json`)));
  assert.equal(existsSync(paths(root).sessionLock), false);
});

test("a repair is listed even when its check needs attention for the quality gate", async () => {
  const root = cartProject();
  const h = harness(root, { bugAtCheck: 0 });
  const result = await runSession({
    root,
    durationMs: 15 * MIN,
    intervalMs: 15 * MIN,
    depsFor: (cycle) => ({
      ...h.depsFor(cycle),
      sonar: async () => ({
        ...SONAR_OK,
        qualityGate: "ERROR",
        conditions: [{ status: "ERROR", metricKey: "new_security_rating", comparator: "GT", errorThreshold: "1", actualValue: "2" }],
      }),
    }),
    now: h.now,
    sleep: h.sleep,
  });

  assert.equal(result.status, "done");
  assert.equal(result.state.cycles[0].outcome, "needs_attention");
  const report = readFileSync(result.reportPath, "utf8");
  assert.match(report, /\*\*Needs your attention\.\*\*/);
  assert.match(report, /### Check 1 [\s\S]*Files changed by Tirion: src\/cart\.ts \(check outcome: needs_attention\)/);
  assert.match(report, /new_security_rating is 2 \(fails when > 1\)/);
  assert.doesNotMatch(report, /None were needed/);
});

test("three checks in a row where Tirion changes nothing stop the session as stuck, with no SonarQube scans", async () => {
  const root = cartProject();
  const h = harness(root, { bugAtCheck: 0 });
  let tirionRuns = 0;

  const result = await runSession({
    root,
    durationMs: 6 * 60 * MIN,
    intervalMs: 15 * MIN,
    depsFor: (cycle) => ({
      ...h.depsFor(cycle),
      runTirion: () => {
        tirionRuns++;
        return { exitCode: 0, answer: "The edit was denied.", stderr: "" };
      },
    }),
    now: h.now,
    sleep: h.sleep,
    log: h.log,
  });

  assert.equal(result.status, "done");
  const { state } = result;
  assert.equal(state.cycles.length, 3, "stops after the third no-change check, not at the planned end");
  assert.equal(tirionRuns, 3);
  assert.deepEqual(state.stuck, { atCheck: 3, reason: "Tirion changed no files in 3 checks in a row" });
  assert.deepEqual(h.sonarChecks, [], "no SonarQube scan in a loop where nothing changed");
  const report = readFileSync(result.reportPath, "utf8");
  assert.match(report, /\*\*Stuck: Tirion changed no files in 3 checks in a row\. The session stopped early\.\*\*/);
  assert.match(report, /\| 3 \| .* \| needs_attention \| .*Tirion changed nothing/);
  assert.match(h.messages.join("\n"), /Stuck: Tirion changed no files in 3 checks in a row; stopping the session\./);
});

test("a check that changes files or goes green resets the no-change count", () => {
  const base = { final: false, scheduledFor: "", startedAt: "", failing: [] };
  const none = { ...base, index: 0, outcome: "needs_attention" as const, repairAttempted: true, repairedFiles: [] };
  const fixed = { ...base, index: 0, outcome: "repaired" as const, repairAttempted: true, repairedFiles: ["source/a.ts"] };
  const green = { ...base, index: 0, outcome: "green" as const, repairedFiles: [] };
  const error = { ...base, index: 0, outcome: "error" as const, repairedFiles: [] };
  assert.equal(noChangeStreak([none, none, fixed, none, none]), 2);
  assert.equal(noChangeStreak([none, green, none]), 1);
  assert.equal(noChangeStreak([none, error, none, none]), 3, "an errored check neither counts nor breaks the streak");
  assert.equal(noChangeStreak([]), 0);
});

test("a check that overruns skips the slots it missed", async () => {
  const root = cartProject();
  const h = harness(root, { stepMs: 20 * MIN });

  const result = await runSession({
    root, durationMs: 60 * MIN, intervalMs: 15 * MIN, depsFor: h.depsFor, now: h.now, sleep: h.sleep, log: h.log,
  });

  assert.equal(result.status, "done");
  const offsets = result.state.cycles.map((cycle) =>
    Math.round((Date.parse(cycle.startedAt) - Date.parse(result.state.startedAt)) / MIN),
  );
  assert.deepEqual(offsets, [0, 30, 60]);
  assert.match(h.messages.join("\n"), /skipping 1 missed slot/);
});

test("a session killed mid-check resumes, redoes that check and keeps its schedule", async () => {
  const root = cartProject();
  const h = harness(root);
  const crashed = newSession(h.now(), 60 * MIN, 15 * MIN);
  crashed.cycles = [
    { index: 0, final: false, scheduledFor: crashed.startedAt, startedAt: crashed.startedAt, finishedAt: crashed.startedAt, outcome: "green", failing: [], repairedFiles: [] },
    { index: 1, final: false, scheduledFor: crashed.startedAt, startedAt: crashed.startedAt, failing: [], repairedFiles: [] },
  ];
  crashed.groq = {
    limits: h.limiter.limits,
    stats: { requests: 3, tokens: 2100, throttledWaits: 1, waitedMs: 5000, rateLimitErrors: 0, refused: 0 },
    last24h: { requests: 3, tokens: 2100 },
  };
  writeJsonAtomic(paths(root).session, crashed);
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(paths(root).sessionLock, JSON.stringify({ pid: deadPid, acquiredAt: crashed.startedAt }));

  const result = await runSession({
    root, durationMs: 6 * 60 * MIN, intervalMs: 5 * MIN, depsFor: h.depsFor, now: h.now, sleep: h.sleep, log: h.log,
    limiter: h.limiter,
  });

  assert.equal(result.status, "done");
  const { state } = result;
  assert.equal(state.id, crashed.id, "the same session continues");
  assert.equal(state.intervalMs, 15 * MIN, "its original schedule is kept");
  assert.equal(state.recoveries, 1);
  assert.equal(state.groq?.stats.requests, 3, "Groq counts carry over the restart");
  assert.equal(state.groq?.stats.waitedMs, 5000);
  assert.equal(state.cycles[1].outcome, "interrupted");
  assert.equal(state.cycles[2].outcome, "green", "the interrupted check is redone at once");
  assert.equal(state.cycles.at(-1)?.final, true);
  assert.match(state.recoveryLog.join("\n"), /stale lock from pid/);
  assert.match(readFileSync(result.reportPath, "utf8"), /Recovered from 1 interruption/);
});

test("a second session does not start while one is running", async () => {
  const root = cartProject();
  writeJsonAtomic(paths(root).sessionLock, { pid: process.pid, acquiredAt: "now" });
  const h = harness(root);
  const result = await runSession({ root, durationMs: MIN, intervalMs: MIN, depsFor: h.depsFor, now: h.now, sleep: h.sleep });
  assert.equal(result.status, "busy");
  assert.equal(loadSession(root), undefined);
});

test("stopping a session early still writes a report that says so", async () => {
  const root = cartProject();
  const h = harness(root);
  const controller = new AbortController();
  const result = await runSession({
    root,
    durationMs: 60 * MIN,
    intervalMs: 15 * MIN,
    depsFor: (cycle) => {
      if (cycle.index === 1) controller.abort();
      return h.depsFor(cycle);
    },
    now: h.now,
    sleep: h.sleep,
    signal: controller.signal,
  });

  assert.equal(result.status, "done");
  assert.equal(result.state.stoppedEarly, true);
  assert.equal(result.state.cycles.length, 2);
  assert.match(readFileSync(result.reportPath, "utf8"), /stopped before its planned end/);
});

test("log lines carry a local timestamp with its offset", () => {
  const root = makeFixtureRoot({});
  const file = join(root, "logs", "x.log");
  const at = new Date(2026, 11, 22, 2, 15, 7);
  const log = createLogger(file, { now: () => at, echo: false });
  log("first\nsecond");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => line.startsWith(localTimestamp(at))));
  assert.match(localTimestamp(at), /^2026-12-22 02:15:07 [+-]\d\d:\d\d$/);
});

test("durations parse hours, minutes and seconds", () => {
  assert.equal(parseDuration("6h"), 6 * 60 * MIN);
  assert.equal(parseDuration("15m"), 15 * MIN);
  assert.equal(parseDuration("1h30m"), 90 * MIN);
  assert.equal(parseDuration("90s"), 90_000);
  assert.throws(() => parseDuration("soon"), /Invalid duration/);
  assert.throws(() => parseDuration(""), /Invalid duration/);
});
