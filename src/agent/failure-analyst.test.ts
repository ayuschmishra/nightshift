import { test } from "node:test";
import assert from "node:assert/strict";
import { scriptedModel } from "@future-agi/omega-core/testing";
import type { ModelRequest } from "@future-agi/omega-core";
import { answerText, explainTestFailures, readSourceFile } from "./failure-analyst.js";
import { findTestFiles } from "./suite-runner.js";
import {
  BUGGY_CART_SOURCE,
  CART_TEST_SOURCE,
  RECORDED_FAILURE,
  makeFixtureRoot,
} from "./fixtures.js";

const root = process.cwd();

function toolMessages(request: ModelRequest): string[] {
  return request.messages
    .filter((message) => message.role === "tool")
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    );
}

test("agent runs the tests, reads the sources and explains the cart bug", async () => {
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "call-1", name: "run_tests", arguments: {} }] },
      (request) => {
        const [testRun] = toolMessages(request);
        assert.match(testRun, /11 !== 31/, "the model is shown the failing assertion");
        return {
          toolCalls: [
            { id: "call-2", name: "read_file", arguments: { path: "src/cart.test.ts" } },
            { id: "call-3", name: "read_file", arguments: { path: "src/cart.ts" } },
          ],
        };
      },
      (request) => {
        const source = toolMessages(request).join("\n");
        const loop = /(\d+): +for \(let i = 0; i < items\.length - 1; i\+\+\)/.exec(source);
        assert.ok(loop, "the model is shown the cartTotal source");
        return (
          `"cartTotal sums price * quantity over every item" fails: expected 31, got 11. ` +
          `src/cart.ts line ${loop[1]} loops while i < items.length - 1, so the last item ` +
          `(bag, 20) is never added. Fix: use i < items.length.`
        );
      },
    ],
  });

  const fixtureRoot = makeFixtureRoot({
    "src/cart.ts": BUGGY_CART_SOURCE,
    "src/cart.test.ts": CART_TEST_SOURCE,
  });
  const result = await explainTestFailures({
    model: model.id,
    providers: [model],
    root: fixtureRoot,
    runTests: () => RECORDED_FAILURE,
  });

  assert.equal(model.calls, 3);
  const [run, testFile, sourceFile] = result.toolResults;
  assert.equal(run.name, "run_tests");
  assert.equal(run.ok, true);
  const runContent = run.content as { exitCode: number; passed: boolean };
  assert.equal(runContent.exitCode, 1);
  assert.equal(runContent.passed, false);
  assert.equal(testFile.ok, true);
  assert.equal(sourceFile.ok, true);
  assert.match(answerText(result.content), /src\/cart\.ts line 9 .*i < items\.length\./);
});

test("target evidence remains in the user message through oversized tool history and turn limit", async () => {
  const failureEvidence = "methods › mixed-case standard method is uppercased\nHTTPError: 400 Bad Request: Patch";
  const check = (request: ModelRequest) => {
    const user = request.messages.find((message) => message.role === "user");
    assert.ok(answerText(user?.content).includes(failureEvidence));
  };
  const model = scriptedModel({
    turns: [
      ...[1, 2, 3].map((id) => (request: ModelRequest) => {
        check(request);
        return { toolCalls: [{ id: `read-${id}`, name: "read_file", arguments: { path: "src/cart.ts" } }] };
      }),
      (request) => {
        check(request);
        assert.equal(request.toolChoice, "none");
        return "Patch was not uppercased.";
      },
    ],
  });
  const result = await explainTestFailures({
    model: model.id, providers: [model], failureEvidence,
    root: makeFixtureRoot({ "src/cart.ts": "x".repeat(60_000) }),
  });
  assert.equal(model.calls, 4);
  assert.ok(result.toolResults.every((tool) => tool.ok));
});

test("agent reports success when every test passes", async () => {
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "call-1", name: "run_tests", arguments: {} }] },
      (request) => {
        assert.match(toolMessages(request)[0], /"passed":true/);
        return "All tests pass.";
      },
    ],
  });

  const result = await explainTestFailures({
    model: model.id,
    providers: [model],
    root,
    runTests: () => ({ exitCode: 0, passed: true, files: ["dist/x.test.js"], output: "ok" }),
  });

  assert.equal(answerText(result.content), "All tests pass.");
});

test("the suite runner leaves out the agent's own tests", () => {
  const files = findTestFiles(root);
  assert.ok(files.length > 0);
  assert.ok(files.every((file) => !file.includes("agent") && !file.includes("nightshift")));
});

test("read_file refuses paths outside src/", () => {
  assert.throws(() => readSourceFile(root, "package.json"), /only reads files under src/);
  assert.throws(() => readSourceFile(root, "../secret.txt"), /only reads files under src/);
  assert.match(readSourceFile(root, "src/cart.ts"), /^1: export interface CartItem/);
});
