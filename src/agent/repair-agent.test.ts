import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRepairPrompt, repairFailingTests, type TirionRunner } from "./repair-agent.js";
import type { TestRunResult } from "./suite-runner.js";
import {
  BUGGY_CART_SOURCE,
  CART_TEST_SOURCE,
  RECORDED_FAILURE,
  makeFixtureRoot,
} from "./fixtures.js";

const PASSING: TestRunResult = { exitCode: 0, passed: true, files: [], output: "ℹ pass 3" };

function cartProject(): string {
  return makeFixtureRoot({
    "src/cart.ts": BUGGY_CART_SOURCE,
    "src/cart.test.ts": CART_TEST_SOURCE,
  });
}

/** Stands in for the real suite: fails while the off-by-one loop is in src/cart.ts. */
function cartSuite(root: string): TestRunResult {
  const source = readFileSync(join(root, "src/cart.ts"), "utf8");
  return source.includes("items.length - 1") ? RECORDED_FAILURE : PASSING;
}

test("a repair Tirion makes is verified by rerunning the tests", () => {
  const root = cartProject();
  const prompts: string[] = [];
  const tirion: TirionRunner = ({ root: dir, prompt }) => {
    prompts.push(prompt);
    const file = join(dir, "src/cart.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace("items.length - 1", "items.length"));
    return { exitCode: 0, answer: "Fixed src/cart.ts line 9.", stderr: "" };
  };

  const result = repairFailingTests({
    root,
    runTests: cartSuite,
    runTirion: tirion,
    analysis: "Line 9 skips the last item.",
  });

  assert.equal(result.status, "fixed");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /11 !== 31/, "Tirion is shown the failing output");
  assert.match(prompts[0], /Line 9 skips the last item\./, "Tirion is given the analysis");
  assert.match(prompts[0], /Do not edit any \*\.test\.ts file/);
  assert.equal(result.after.passed, true);
});

test("a repair that edits the test instead of the code is rejected", () => {
  const root = cartProject();
  const tirion: TirionRunner = ({ root: dir }) => {
    writeFileSync(join(dir, "src/cart.test.ts"), CART_TEST_SOURCE.replace("31", "11"));
    writeFileSync(join(dir, "src/cart.ts"), BUGGY_CART_SOURCE.replace("items.length - 1", "items.length"));
    return { exitCode: 0, answer: "Done.", stderr: "" };
  };

  const result = repairFailingTests({ root, runTests: cartSuite, runTirion: tirion });

  assert.equal(result.status, "not_fixed");
  assert.deepEqual(result.protectedChanges, [join("src", "cart.test.ts")]);
});

test("a repair that leaves the tests failing is not verified", () => {
  const root = cartProject();
  const result = repairFailingTests({
    root,
    runTests: cartSuite,
    runTirion: () => ({ exitCode: 1, answer: "", stderr: "provider unreachable" }),
  });

  assert.equal(result.status, "not_fixed");
  assert.equal(result.reasons.length, 2);
  assert.match(result.reasons.join("\n"), /exited with code 1/);
  assert.match(result.reasons.join("\n"), /tests still fail/);
});

test("Tirion is not called when the suite already passes", () => {
  let called = false;
  const result = repairFailingTests({
    root: cartProject(),
    runTests: () => PASSING,
    runTirion: () => {
      called = true;
      return { exitCode: 0, answer: "", stderr: "" };
    },
  });

  assert.equal(result.status, "nothing_to_fix");
  assert.equal(called, false);
});

test("the prompt carries the failure without an analysis section when none is given", () => {
  const prompt = buildRepairPrompt(RECORDED_FAILURE);
  assert.match(prompt, /Failing run \(exit code 1\)/);
  assert.doesNotMatch(prompt, /Diagnosis/);
});
