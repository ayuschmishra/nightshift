import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeFixtureRoot } from "../agent/fixtures.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import { runNightshift, type NightshiftDeps } from "./pipeline.js";
import type { RepairStepResult } from "./outcome.js";
import { summarizeTests } from "./report.js";
import {
  assertTargetBranch,
  currentBranch,
  isProtectedIn,
  loadTarget,
  repairRulesFor,
  sonarBranchNote,
  watchedPaths,
  type Target,
} from "./target.js";

const AVA_FAILURE = [
  "  ✘ [fail]: mixed-case standard method is uppercased Rejected promise returned by test",
  "  ✘ [fail]: retry - numeric `retry` keeps object defaults",
  "  2 tests failed",
].join("\n");

function kyLike(): { home: string; target: Target } {
  const home = makeFixtureRoot({ "src/cart.ts": "export {};\n" });
  const repo = makeFixtureRoot({
    "source/normalize.ts": "export const up = (s: string) => s;\n",
    "test/methods.ts": "// test\n",
  });
  writeFileSync(
    join(home, "nightshift.config.json"),
    JSON.stringify({
      target: {
        path: repo,
        branch: "nightshift-target",
        testCommand: "npx ava",
        sourceDirs: ["source"],
        protectedPaths: ["test/", "package.json"],
      },
    }),
  );
  return { home, target: loadTarget(home) };
}

test("without a config the target is the sample app", () => {
  const home = makeFixtureRoot({});
  const target = loadTarget(home);
  assert.equal(target.sample, true);
  assert.equal(target.root, home);
});

test("the config names the target repo, its branch and what a repair may touch", () => {
  const { target } = kyLike();
  assert.equal(target.sample, false);
  assert.equal(target.branch, "nightshift-target");
  assert.deepEqual(watchedPaths(target), ["source", "test", "package.json"]);
  const isProtected = isProtectedIn(target);
  assert.equal(isProtected("test/methods.ts"), true);
  assert.equal(isProtected("package.json"), true);
  assert.equal(isProtected("source/normalize.ts"), false);
  assert.match(repairRulesFor(target).forbidden, /anything under test\//);
});

test("a target scanned without its own SonarQube branch gets a note saying main holds its code", () => {
  const { target } = kyLike();
  assert.equal(sonarBranchNote(target), undefined, "no sonar settings, no note");
  const withSonar = { ...target, sonar: { organization: "o", projectKey: "ayuschmishra_ky" } };
  assert.match(String(sonarBranchNote(withSonar)), /"main" branch for ayuschmishra_ky holds nightshift-target's code/);
  assert.equal(sonarBranchNote({ ...withSonar, sonar: { ...withSonar.sonar, branch: "nightshift-target" } }), undefined);
});

test("a target on the wrong branch is refused", () => {
  const { target } = kyLike();
  assert.throws(() => assertTargetBranch(target, () => "main"), /on branch "main", not "nightshift-target"/);
  assert.doesNotThrow(() => assertTargetBranch(target, () => "nightshift-target"));
});

test("the branch is read from .git/HEAD, including in a worktree", () => {
  const repo = makeFixtureRoot({ ".git/HEAD": "ref: refs/heads/nightshift-target\n" });
  assert.equal(currentBranch(repo), "nightshift-target");
  const worktree = makeFixtureRoot({ ".git": `gitdir: ${join(repo, ".git")}\n` });
  assert.equal(currentBranch(worktree), "nightshift-target");
  const detached = makeFixtureRoot({ ".git/HEAD": "0123456789abcdef\n" });
  assert.equal(currentBranch(detached), "HEAD");
});

test("ava output is summarized with its failing test names", () => {
  const summary = summarizeTests(AVA_FAILURE);
  assert.equal(summary.fail, 2);
  assert.deepEqual(summary.failing, [
    "mixed-case standard method is uppercased",
    "retry - numeric `retry` keeps object defaults",
  ]);
  assert.equal(summarizeTests("  1562 tests passed").tests, 1562);
});

test("the pipeline tests and repairs the target repo, and rejects edits to its tests", async () => {
  const { home, target } = kyLike();
  const failing: TestRunResult = { exitCode: 1, passed: false, files: [], output: AVA_FAILURE };
  const passing: TestRunResult = { exitCode: 0, passed: true, files: [], output: "  3 tests passed" };
  const roots: string[] = [];
  const deps: NightshiftDeps = {
    workRoot: target.root,
    watchPaths: watchedPaths(target),
    isProtected: isProtectedIn(target),
    repairRules: repairRulesFor(target),
    runTests: (dir) => {
      roots.push(dir);
      return readFileSync(join(dir, "source/normalize.ts"), "utf8").includes("toUpperCase") ? passing : failing;
    },
    runTirion: ({ root, prompt }) => {
      assert.match(prompt, /Do not edit anything under test\//);
      writeFileSync(join(root, "source/normalize.ts"), "export const up = (s: string) => s.toUpperCase();\n");
      writeFileSync(join(root, "test/methods.ts"), "// edited\n");
      return { exitCode: 0, answer: "done", stderr: "" };
    },
    now: () => new Date(2026, 11, 22, 2, 0, 0),
  };

  const result = await runNightshift(home, deps);

  assert.equal(result.status, "done");
  assert.deepEqual(roots, [target.root, target.root]);
  const repair = result.state.steps.repair.result as RepairStepResult;
  assert.deepEqual(repair.changedFiles, ["source/normalize.ts", "test/methods.ts"]);
  assert.deepEqual(repair.protectedChanges, ["test/methods.ts"]);
  assert.equal(result.state.outcome, "needs_attention");
});
