import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { RECORDED_FAILURE } from "../agent/fixtures.js";
import { trimmedFailure } from "./pipeline.js";
import { condenseOutput } from "./target.js";
import {
  MAX_FAILURE_TOKENS,
  MAX_STACK_LINES,
  estimateTextTokens,
  extractFailures,
  pinnedEvidence,
  trimFailureOutput,
} from "./trim.js";

const stack = (n: number) =>
  Array.from({ length: n }, (_, i) => `      at frame${i} (C:\\ky\\source\\core\\Ky.ts:${i + 1}:5)`);

/** ava output shaped like ky's: summary lines, then one detail block per failing test. */
function avaOutput(names: string[], stackLines = 30): string {
  const lines = [
    ...Array.from({ length: 200 }, (_, i) => `  ✔ passing test ${i} (12ms)`),
    ...names.map((name) => `  ✘ [fail]: retry › ${name} Rejected promise returned by test`),
    "  ─",
  ];
  for (const name of names) {
    lines.push(
      "",
      `  retry › ${name}`,
      "",
      "  Difference (- actual, + expected):",
      "",
      "  - 1",
      "  + 2",
      "",
      ...stack(stackLines),
      "",
      "  ─",
    );
  }
  lines.push("", `  ${names.length} tests failed`);
  return lines.join("\n");
}

test("trimming keeps only failing tests: name, assertion message and 15 stack lines", () => {
  const output = avaOutput(["keeps the other options", "keeps custom status codes"]);
  const trimmed = trimFailureOutput(output);

  assert.doesNotMatch(trimmed, /passing test/);
  assert.match(trimmed, /^2 failing test\(s\):/);
  assert.match(trimmed, /## retry › keeps the other options\n {2}Difference \(- actual, \+ expected\):\n {2}- 1\n {2}\+ 2/);
  assert.match(trimmed, /## retry › keeps custom status codes/);
  const frames = trimmed.split("\n").filter((line) => line.startsWith("at frame"));
  assert.equal(frames.length, 2 * MAX_STACK_LINES);
  assert.ok(frames.includes(`at frame${MAX_STACK_LINES - 1} (C:\\ky\\source\\core\\Ky.ts:${MAX_STACK_LINES}:5)`));
  assert.ok(!trimmed.includes(`at frame${MAX_STACK_LINES} `));
});

test("node --test output is trimmed the same way", () => {
  const [failure] = extractFailures(RECORDED_FAILURE.output);
  assert.equal(failure.name, "cartTotal sums price * quantity over every item");
  assert.ok(failure.message.some((line) => line.includes("11 !== 31")));
});

test("the payload is hard-capped at 2,000 tokens and says how many tests it left out", () => {
  const names = Array.from({ length: 60 }, (_, i) => `failing case number ${i} with a long descriptive title`);
  const output = avaOutput(names);
  assert.ok(estimateTextTokens(output) > 5 * MAX_FAILURE_TOKENS);

  const trimmed = trimFailureOutput(output);

  assert.ok(estimateTextTokens(trimmed) <= MAX_FAILURE_TOKENS, `${estimateTextTokens(trimmed)} tokens`);
  assert.match(trimmed, /## retry › failing case number 0 /);
  assert.match(trimmed, /\.\.\.and \d+ more failing test\(s\) omitted to fit the token cap\./);
});

test("a single huge failure is cut to the cap rather than dropped", () => {
  const output = ["  ✘ [fail]: huge", "  ─", "  huge", ...Array.from({ length: 2000 }, (_, i) => `  line ${i} of an enormous object dump`), "  1 test failed"].join("\n");
  const trimmed = trimFailureOutput(output);
  assert.ok(estimateTextTokens(trimmed) <= MAX_FAILURE_TOKENS);
  assert.match(trimmed, /## huge/);
});

test("output with no failing test names keeps its last lines within the cap", () => {
  const output = `${"x".repeat(20_000)}\nerror TS2304: Cannot find name 'foo'.`;
  const trimmed = trimFailureOutput(output);
  assert.ok(estimateTextTokens(trimmed) <= MAX_FAILURE_TOKENS);
  assert.match(trimmed, /Cannot find name 'foo'/);
});

test("condensed target output still carries the details Omega needs", () => {
  const output = avaOutput(["keeps the other options"], 15);
  const condensed = condenseOutput(`${"noise\n".repeat(3000)}${output}`);
  const trimmed = trimmedFailure({ exitCode: 1, passed: false, files: [], output: condensed }).output;
  assert.match(trimmed, /## retry › keeps the other options\n {2}Difference/);
  assert.doesNotMatch(trimmed, /noise/);
});

test("saved Windows proof pins all seven names and the methods error from the truncated tail", () => {
  const proof = readFileSync("runs/proof/2026-12-22T04-25-01/failing-tests.txt", "utf8");
  const evidence = pinnedEvidence(condenseOutput(proof));
  assert.equal(evidence.match(/^- (?:methods|retry) › /gm)?.length, 7);
  assert.match(evidence, /methods › mixed-case standard method is uppercased/);
  assert.match(evidence, /method: 'Patch'/);
  assert.match(evidence, /HTTPError: Request failed with status code 400 Bad Request: Patch/);
  assert.match(evidence, /methods.ts:105/);
  assert.match(evidence, /keeps `shouldRetry`/);
  assert.ok(evidence.length <= 4000);
});

test("a passing run is passed through untouched", () => {
  const passing = { exitCode: 0, passed: true, files: ["a"], output: "1562 tests passed" };
  assert.equal(trimmedFailure(passing), passing);
});
