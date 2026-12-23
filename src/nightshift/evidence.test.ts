import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initialEvidence } from "./evidence.js";

const target = { sourceDirs: ["lib"], protectedPaths: ["checks/"] };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "checks"));
  mkdirSync(join(root, "lib"));
  return root;
}

test("failing frames reveal test-only identifiers that lead to implementation snippets", t => {
  const root = fixture(t);
  writeFileSync(join(root, "checks/case.ts"), "test('roundtrip', () => {\n  parseWidget();\n  assert(ok);\n});\ntest('unrelated', () => {});");
  writeFileSync(join(root, "lib/a.ts"), "/**\nroundtrip roundtrip roundtrip\n*/\nconst distractor = 42;");
  writeFileSync(join(root, "lib/b.ts"), "function parseWidget() { return 17; }");
  const output = "✘ [fail]: roundtrip\n## roundtrip\nError: broken\n› fn (checks\\case.ts:3:4)";
  const text = initialEvidence(root, target, output);
  assert.match(text, /^- roundtrip/);
  assert.match(text, /Error: broken/);
  assert.match(text, /checks\/case.ts:1\ntest/);
  assert.match(text, /lib\/b.ts:1\nfunction parseWidget/);
  assert.doesNotMatch(text, /distractor|unrelated/);
});

test("source frames outrank lexical matches and only configured directories are read", t => {
  const root = fixture(t);
  writeFileSync(join(root, "lib/first.ts"), "const roundtrip = true;");
  writeFileSync(join(root, "lib/second.ts"), "throw 123;");
  writeFileSync(join(root, "hidden.ts"), "const roundtrip = 'private';");
  const output = `✘ [fail]: roundtrip\n## roundtrip\n› fn (${join(root, "lib/second.ts")}:1:4)\n› fn (hidden.ts:1:4)`;
  const text = initialEvidence(root, target, output);
  assert.match(text, /throw 123;[\s\S]*const roundtrip/);
  assert.doesNotMatch(text, /private/);
});

test("names precede dumps and UTF-8 clipping never splits a character", t => {
  const root = fixture(t);
  writeFileSync(join(root, "lib/code.ts"), `const roundtrip = '${"🌍".repeat(3000)}';`);
  const output = `✘ [fail]: roundtrip\n✘ [fail]: another\n## roundtrip\nError: ${"🌍".repeat(3000)}\n## another\nError: bad`;
  const text = initialEvidence(root, target, output);
  assert.match(text, /^- roundtrip\n- another/);
  assert.match(text, /lib\/code.ts/);
  assert.ok(Buffer.byteLength(text) <= 6500);
  assert.doesNotMatch(text, /\uFFFD/);
  assert.equal(initialEvidence(root, target, "compiler failed"), "compiler failed");
});
