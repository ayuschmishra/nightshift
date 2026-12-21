import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeFixtureRoot } from "../agent/fixtures.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import { runCycle } from "./cycle.js";
import {
  buildCycleReport,
  renderCycleReport,
  sameTest,
  unifiedDiff,
  type CycleRecord,
  type Manifest,
} from "./cycle-report.js";
import type { NightshiftDeps } from "./pipeline.js";
import { isProtectedIn, loadTarget, repairRulesFor, watchedPaths } from "./target.js";

const BUGGY_NORMALIZE = "export const up = (m: string) =>\n\tmethods.includes(m) ? m.toUpperCase() : m;\n";
const FIXED_NORMALIZE = "export const up = (m: string) =>\n\tmethods.includes(m.toLowerCase()) ? m.toUpperCase() : m;\n";
const ALT_FIX_NORMALIZE = "export const up = (m: string) =>\n\tmethods.some((x) => x === m.toLowerCase()) ? m.toUpperCase() : m;\n";
const BUGGY_MERGE = "export const merge = (a, b) => b;\n";
const FIXED_MERGE = "export const merge = (a, b) => ({...a, ...b});\n";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

const MANIFEST: Manifest = {
  repo: "https://example.test/ky",
  branch: "nightshift-target",
  base: { sha: "1feef4d" },
  reverted: [
    {
      sha: "895086407b7165eb4d46cce470a3ffa27a23bac7",
      message: "Fix mixed-case standard `method` values not being uppercased",
      filesChanged: ["source/utils/normalize.ts", "test/methods.ts"],
      filesReverted: ["source/utils/normalize.ts"],
      failingTests: [{ file: "test/methods.ts", title: "mixed-case standard method is uppercased" }],
      originalDiff: "-\tmethods.includes(m)\n+\tmethods.includes(m.toLowerCase())\n",
      fixedContentSha256: { "source/utils/normalize.ts": hash(FIXED_NORMALIZE) },
    },
    {
      sha: "ee3dec1ac01db18a6ea245109d2f616433b25660",
      message: "Fix extending an object `retry` with a number dropping the other retry options",
      filesChanged: ["source/utils/merge.ts", "test/retry.ts"],
      filesReverted: ["source/utils/merge.ts"],
      failingTests: [
        { file: "test/retry.ts", title: "retry - keeps the other options" },
        { file: "test/retry.ts", title: "retry - keeps custom status codes" },
      ],
      fixedContentSha256: { "source/utils/merge.ts": hash(FIXED_MERGE) },
    },
  ],
};

const failing = (...names: string[]): TestRunResult => ({
  exitCode: 1,
  passed: false,
  files: [],
  output: [...names.map((n) => `  ✘ [fail]: ${n} Rejected promise returned by test`), `  ${names.length} tests failed`].join("\n"),
});
const PASSING: TestRunResult = { exitCode: 0, passed: true, files: [], output: "  1562 tests passed" };
const ALL_FAILING = failing(
  "methods › mixed-case standard method is uppercased",
  "retry › retry - keeps the other options",
  "retry › retry - keeps custom status codes",
);

function fakeRun(overrides: Partial<CycleRecord> = {}): CycleRecord {
  return {
    startedAt: "2026-12-22T01:00:00.000Z",
    finishedAt: "2026-12-22T01:24:00.000Z",
    endedBy: "time_cap",
    timeCapMinutes: 30,
    target: { root: "C:/ky", branch: "nightshift-target" },
    manifest: MANIFEST,
    loops: [
      {
        index: 1,
        startedAt: "2026-12-22T01:00:00.000Z",
        finishedAt: "2026-12-22T01:12:00.000Z",
        outcome: "needs_attention",
        failingBefore: ALL_FAILING.output.split("\n").slice(0, 3),
        failingAfter: ["retry › retry - keeps the other options", "retry › retry - keeps custom status codes"],
        tirionRan: true,
        tirionExitCode: 0,
        changedFiles: ["source/utils/normalize.ts"],
        omegaModel: "openai/gpt-oss-120b",
      },
      {
        index: 2,
        startedAt: "2026-12-22T01:12:00.000Z",
        finishedAt: "2026-12-22T01:24:00.000Z",
        outcome: "needs_attention",
        failingBefore: ["retry › retry - keeps the other options", "retry › retry - keeps custom status codes"],
        failingAfter: ["retry › retry - keeps the other options", "retry › retry - keeps custom status codes"],
        tirionRan: true,
        tirionExitCode: 1,
        changedFiles: [],
        omegaNote: "Omega analysis failed: Groq daily budget reached",
      },
    ],
    testsBefore: ALL_FAILING,
    testsAfter: failing("retry › retry - keeps the other options", "retry › retry - keeps custom status codes"),
    sonarBefore: { status: "ok", qualityGate: "OK", bugs: "0", codeSmells: "12" },
    sonarAfter: { status: "ok", qualityGate: "OK", bugs: "0", codeSmells: "12" },
    groq: [{ model: "openai/gpt-oss-120b", requests: 3, tokens: 5100, refused: 1 }],
    filesBefore: { "source/utils/normalize.ts": BUGGY_NORMALIZE, "source/utils/merge.ts": BUGGY_MERGE },
    filesAfter: { "source/utils/normalize.ts": FIXED_NORMALIZE.replace(/\n/g, "\r\n"), "source/utils/merge.ts": BUGGY_MERGE },
    ...overrides,
  };
}

test("a fake run is judged per bug: fixed and matching, or not fixed", () => {
  const report = buildCycleReport(fakeRun());
  const [methods, retry] = report.bugs;

  assert.equal(methods.fixed, true);
  assert.equal(methods.fixedInLoop, 1);
  assert.equal(methods.verdict, "match", "CRLF line endings still match the upstream fix");
  assert.match(methods.tirionDiff, /^--- a\/source\/utils\/normalize\.ts\n\+\+\+ b\/source\/utils\/normalize\.ts\n@@ -1,2 \+1,2 @@\n export const up/);
  assert.match(methods.tirionDiff, /\n-\tmethods\.includes\(m\) \?/);
  assert.match(methods.tirionDiff, /\n\+\tmethods\.includes\(m\.toLowerCase\(\)\) \?/);

  assert.equal(retry.fixed, false);
  assert.equal(retry.verdict, "not-fixed");
  assert.equal(retry.fixedInLoop, undefined);
  assert.deepEqual(retry.stillFailing, ["retry › retry - keeps the other options", "retry › retry - keeps custom status codes"]);
  assert.equal(retry.tirionDiff, "");

  assert.equal(report.totalLoops, 2);
  assert.equal(report.durationMinutes, 24);
  assert.deepEqual(report.tirion, { calls: 2, failedCalls: 1, loopsWithNoChange: 1 });
  assert.deepEqual(report.groq.diagnosedBy, ["openai/gpt-oss-120b", "none (Omega analysis failed: Groq daily budget reached)"]);
  assert.equal(report.tests.before?.fail, 3);
  assert.equal(report.tests.after?.fail, 2);
  assert.ok(report.needsHuman.some((item) => item.startsWith("ee3dec1 ") && item.includes("is not fixed")));
  assert.ok(report.needsHuman.some((item) => item.includes("30-minute cap")));
  assert.ok(report.needsHuman.some((item) => item.includes("loop 2: Tirion exited with code 1")));
});

test("a passing fix that differs from upstream is different-but-passing", () => {
  const report = buildCycleReport(
    fakeRun({
      endedBy: "done",
      testsAfter: PASSING,
      filesAfter: { "source/utils/normalize.ts": ALT_FIX_NORMALIZE, "source/utils/merge.ts": FIXED_MERGE },
    }),
  );
  assert.deepEqual(report.bugs.map((bug) => bug.verdict), ["different-but-passing", "match"]);
  assert.deepEqual(report.needsHuman.filter((item) => item.includes("not fixed")), []);
});

test("the markdown report carries every section the morning review needs", () => {
  const md = renderCycleReport(buildCycleReport(fakeRun()));
  assert.match(md, /^# Nightshift morning report\n\n\*\*1 of 2 bugs fixed; run hit the time cap\.\*\*/);
  for (const heading of ["## Needs a human", "## Bugs", "## Tests", "## SonarQube (ky)", "## Models and calls", "## Loops"]) {
    assert.ok(md.includes(heading), heading);
  }
  assert.match(md, /\| 8950864 Fix mixed-case .* \| yes \| 1 \| match \|/);
  assert.match(md, /\| ee3dec1 Fix extending .* \| no \| - \| not-fixed \|/);
  assert.match(md, /Original fix:\n\n```diff\n-\tmethods\.includes\(m\)/);
  assert.match(md, /- Before: failed \(exit 1\), 3 failed/);
  assert.match(md, /\| Before \| OK \| 0 \| 12 \|/);
  assert.match(md, /openai\/gpt-oss-120b: 3 requests, 5100 tokens, refused 1 time\(s\)/);
  assert.match(md, /- Tirion: 2 call\(s\), 1 failed, 1 changed nothing/);
});

test("the SonarQube section carries the branch note", () => {
  const note = `SonarQube's "main" branch for ayuschmishra_ky holds nightshift-target's code`;
  const md = renderCycleReport(buildCycleReport(fakeRun({ sonarNote: note })));
  assert.match(md, /\| After \| OK \| 0 \| 12 \|\n\nNote: SonarQube's "main" branch for ayuschmishra_ky holds nightshift-target's code/);
  assert.doesNotMatch(renderCycleReport(buildCycleReport(fakeRun())), /^Note: /m);
});

test("unifiedDiff gives git-style hunks and nothing for equal texts", () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
  const after = before.replace("line 3", "line three").replace("line 15", "line fifteen");
  const diff = unifiedDiff("f.ts", before, after);
  assert.equal(diff.match(/^@@/gm)?.length, 2, "distant changes make two hunks");
  assert.match(diff, /@@ -1,7 \+1,7 @@\n line 0\n line 1\n line 2\n-line 3\n\+line three\n line 4/);
  assert.equal(unifiedDiff("f.ts", "a\r\nb", "a\nb"), "");
  assert.ok(sameTest("retry › retry - x", "retry - x"));
  assert.ok(!sameTest("retry › retry - xy", "retry - x"));
});

function kyRepo() {
  const home = makeFixtureRoot({});
  const repo = makeFixtureRoot({
    "source/utils/normalize.ts": BUGGY_NORMALIZE,
    "source/utils/merge.ts": BUGGY_MERGE,
    "test/methods.ts": "// test\n",
    ".git/HEAD": "ref: refs/heads/nightshift-target\n",
  });
  writeFileSync(
    join(home, "nightshift.config.json"),
    JSON.stringify({ target: { path: repo, branch: "nightshift-target", testCommand: "npx ava", sourceDirs: ["source"], protectedPaths: ["test/"] } }),
  );
  return { home, repo, target: loadTarget(home) };
}

function fakeDeps(target: ReturnType<typeof loadTarget>, tirion: NightshiftDeps["runTirion"]): NightshiftDeps {
  return {
    workRoot: target.root,
    watchPaths: watchedPaths(target),
    isProtected: isProtectedIn(target),
    repairRules: repairRulesFor(target),
    runTests: (dir) => {
      const normalize = readFileSync(join(dir, "source/utils/normalize.ts"), "utf8");
      const merge = readFileSync(join(dir, "source/utils/merge.ts"), "utf8");
      const names = [
        ...(normalize.includes("toLowerCase") ? [] : ["methods › mixed-case standard method is uppercased"]),
        ...(merge.includes("...a") ? [] : ["retry › retry - keeps the other options", "retry › retry - keeps custom status codes"]),
      ];
      return names.length === 0 ? PASSING : failing(...names);
    },
    runTirion: tirion,
    analyze: async () => ({ analysis: "diagnosis", model: "openai/gpt-oss-120b" }),
    sonarUnavailable: "scanned before and after",
    now: () => new Date(),
  };
}

test("a live-style cycle fixes one bug per loop, ends done and writes report.md and report.json", async () => {
  const { home, repo, target } = kyRepo();
  let calls = 0;
  const tirion: NightshiftDeps["runTirion"] = ({ root }) => {
    calls++;
    const file = calls === 1 ? "source/utils/normalize.ts" : "source/utils/merge.ts";
    writeFileSync(join(root, file), calls === 1 ? FIXED_NORMALIZE : FIXED_MERGE);
    return { exitCode: 0, answer: "fixed", stderr: "" };
  };
  const scans: string[] = [];

  const { report, dir } = await runCycle({
    root: home,
    target,
    manifest: MANIFEST,
    timeCapMs: 30 * 60_000,
    depsFor: () => fakeDeps(target, tirion),
    scanSonar: async () => {
      scans.push(readFileSync(join(repo, "source/utils/merge.ts"), "utf8"));
      return { status: "ok", qualityGate: "OK", bugs: "0", codeSmells: "3" };
    },
    groqUsage: () => [{ model: "openai/gpt-oss-120b", requests: 2, tokens: 1800, refused: 0 }],
  });

  assert.equal(report.endedBy, "done");
  assert.equal(report.totalLoops, 2);
  assert.deepEqual(report.bugs.map((bug) => [bug.fixedInLoop, bug.verdict]), [[1, "match"], [2, "match"]]);
  assert.deepEqual(scans, [BUGGY_MERGE, FIXED_MERGE], "SonarQube scans before and after");
  assert.deepEqual(report.needsHuman, []);
  assert.ok(existsSync(join(dir, "report.md")));
  assert.equal(JSON.parse(readFileSync(join(dir, "report.json"), "utf8")).bugs[1].verdict, "match");
  assert.match(dir, /runs[\\/]\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d$/);
  const live = readFileSync(join(dir, "live.log"), "utf8");
  assert.match(live, /\[loop 1\] Loop 1 starting\./);
  assert.match(live, /\[loop 1\] Step analyze \[diagnose\] \(attempt 1\)/);
  assert.match(live, /\[loop 2\] Step repair \[repair\] \(attempt 1\)/);
  assert.match(live, /\[loop 2\] Step verify \[verify\] \(attempt 1\)/);
  assert.match(live, /Cycle ended: done after 2 loop\(s\)\./);
});

test("a diagnosis that takes too long is cut off and the repair still runs", async () => {
  const { home, target } = kyRepo();
  let tirionRuns = 0;
  const { report } = await runCycle({
    root: home,
    target,
    manifest: MANIFEST,
    timeCapMs: 0,
    depsFor: () => ({
      ...fakeDeps(target, () => {
        tirionRuns++;
        return { exitCode: 0, answer: "", stderr: "" };
      }),
      analyze: () => new Promise(() => {}),
      analyzeTimeoutMs: 50,
    }),
  });
  assert.equal(tirionRuns, 1);
  assert.match(report.groq.diagnosedBy[0], /Omega diagnosis timed out after 0s/);
});

test("a cycle where Tirion never changes anything stops as stuck after 3 loops", async () => {
  const { home, target } = kyRepo();
  const { report } = await runCycle({
    root: home,
    target,
    manifest: MANIFEST,
    timeCapMs: 30 * 60_000,
    depsFor: () => fakeDeps(target, () => ({ exitCode: 0, answer: "edit denied", stderr: "" })),
  });
  assert.equal(report.endedBy, "stuck");
  assert.equal(report.totalLoops, 3);
  assert.deepEqual(report.bugs.map((bug) => bug.verdict), ["not-fixed", "not-fixed"]);
  assert.equal(report.sonar.after?.status, "skipped");
  assert.ok(report.needsHuman.some((item) => item.includes("stuck")));
});
