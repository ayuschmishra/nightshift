import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type TestRunResult = {
  exitCode: number;
  passed: boolean;
  files: string[];
  output: string;
};

const MAX_OUTPUT_CHARS = 8000;

/** Compiled app test files under dist/, excluding agent and nightshift tests so a run never recurses into itself. */
export function findTestFiles(root: string): string[] {
  const dist = join(root, "dist");
  return readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".test.js"))
    .filter((file) => {
      const parts = file.split(sep);
      return !parts.includes("agent") && !parts.includes("nightshift");
    })
    .map((file) => relative(root, join(dist, file)))
    .sort((a, b) => a.localeCompare(b));
}

/** Runs the project's compiled tests with Node's test runner and captures the result. */
export function runProjectTests(root: string): TestRunResult {
  const files = findTestFiles(root);
  // A parent node --test sets NODE_TEST_CONTEXT; inheriting it makes the child skip every file
  // and exit 0, which would report a false pass.
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  const child = spawnSync(process.execPath, ["--test", ...files], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  const combined = `${child.stdout ?? ""}${child.stderr ?? ""}`;
  const output =
    combined.length > MAX_OUTPUT_CHARS
      ? `...[truncated]\n${combined.slice(-MAX_OUTPUT_CHARS)}`
      : combined;
  const exitCode = child.status ?? 1;
  return { exitCode, passed: exitCode === 0, files, output };
}
