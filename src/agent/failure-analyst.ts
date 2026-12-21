import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { runAgent, tool } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import { runProjectTests, type TestRunResult } from "./suite-runner.js";

export const DEBUGGER_INSTRUCTIONS = [
  "You are a test-failure analyst for a TypeScript project.",
  "1. Always call run_tests first.",
  "2. If every test passes, say so and stop.",
  "3. Otherwise read the failing test and the code it exercises with read_file.",
  "   Read the TypeScript sources under src/ (for dist/foo.test.js read src/foo.test.ts), never dist/.",
  "4. Answer with: the failing test name, expected vs actual values, the root cause",
  "   with file and line, and the minimal fix. Do not claim to have changed any file.",
].join("\n");

export type DebuggerOptions = {
  /** Project root containing src/ and dist/. Defaults to the current directory. */
  root?: string;
  /** Replaces the real test run, for tests of the agent itself. */
  runTests?: (root: string) => TestRunResult;
};

/** Reads a file under src/ with line numbers; refuses paths outside src/. */
export function readSourceFile(root: string, path: string): string {
  const srcDir = resolve(root, "src");
  const target = resolve(root, path);
  const rel = relative(srcDir, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`read_file only reads files under src/: ${path}`);
  }
  return readFileSync(target, "utf8")
    .split(/\r?\n/)
    .map((line, i) => `${i + 1}: ${line}`)
    .join("\n");
}

export function createDebuggerTools(options: DebuggerOptions = {}) {
  const root = options.root ?? process.cwd();
  const runTests = options.runTests ?? runProjectTests;

  const runTestsTool = tool({
    name: "run_tests",
    description:
      "Run the project's compiled test suite with node --test and return exit code and output.",
    execute: () => runTests(root),
  });

  const readFileTool = tool({
    name: "read_file",
    description:
      "Read a project source file under src/ (for example src/cart.ts), returned with line numbers.",
    inputSchema: { path: "string" },
    execute: ({ path }: { path: string }) => ({
      path,
      content: readSourceFile(root, join(path)),
    }),
  });

  return [runTestsTool, readFileTool];
}

export type ExplainOptions = DebuggerOptions & {
  /** A vendor:model string such as "openai:gpt-4o-mini", or the id of a provider in `providers`. */
  model: string;
  /** Explicit providers (for example a scripted model in tests). */
  providers?: ModelProvider[];
};

/** Runs the Omega agent that runs the tests, inspects failures and explains their cause. */
export async function explainTestFailures(options: ExplainOptions) {
  return runAgent(
    {
      name: "Test failure analyst",
      instructions: DEBUGGER_INSTRUCTIONS,
      model: options.model,
      tools: createDebuggerTools(options),
    },
    "Run the tests. If any fail, find and explain the cause.",
    options.providers ? { providers: options.providers } : undefined,
  );
}

export function answerText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
      .join("");
  }
  return String(content ?? "");
}
