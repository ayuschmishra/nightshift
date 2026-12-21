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

/** Instructions for a project whose readable sources live in `dirs` (the default is the sample app's src/). */
export function debuggerInstructions(dirs: readonly string[] = ["src"]): string {
  if (dirs.length === 1 && dirs[0] === "src") return DEBUGGER_INSTRUCTIONS;
  const list = dirs.map((dir) => `${dir}/`).join(", ");
  return [
    "You are a test-failure analyst for a TypeScript project.",
    "1. Always call run_tests first.",
    "2. If every test passes, say so and stop.",
    "3. Otherwise read the failing test and the code it exercises with read_file.",
    `   You can read files under ${list}.`,
    "4. Answer with: the failing test name, expected vs actual values, the root cause",
    "   with file and line, and the minimal fix. Do not claim to have changed any file.",
  ].join("\n");
}

export type DebuggerOptions = {
  /** Project root containing src/ and dist/. Defaults to the current directory. */
  root?: string;
  /** Replaces the real test run, for tests of the agent itself. */
  runTests?: (root: string) => TestRunResult;
  /** Folders under the root that read_file may read. Defaults to ["src"]. */
  readableDirs?: readonly string[];
};

/** Reads a file under one of `dirs` with line numbers; refuses any other path. */
export function readSourceFile(root: string, path: string, dirs: readonly string[] = ["src"]): string {
  const target = resolve(root, path);
  const allowed = dirs.some((dir) => {
    const rel = relative(resolve(root, dir), target);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  });
  if (!allowed) {
    throw new Error(`read_file only reads files under ${dirs.map((dir) => `${dir}/`).join(", ")}: ${path}`);
  }
  return readFileSync(target, "utf8")
    .split(/\r?\n/)
    .map((line, i) => `${i + 1}: ${line}`)
    .join("\n");
}

export function createDebuggerTools(options: DebuggerOptions = {}) {
  const root = options.root ?? process.cwd();
  const runTests = options.runTests ?? runProjectTests;
  const dirs = options.readableDirs ?? ["src"];
  const example = dirs[0] === "src" ? "src/cart.ts" : `${dirs[0]}/index.ts`;

  const runTestsTool = tool({
    name: "run_tests",
    description:
      "Run the project's test suite and return its exit code and output.",
    execute: () => runTests(root),
  });

  const readFileTool = tool({
    name: "read_file",
    description:
      `Read a project file under ${dirs.map((dir) => `${dir}/`).join(", ")} (for example ${example}), returned with line numbers.`,
    inputSchema: { path: "string" },
    execute: ({ path }: { path: string }) => ({
      path,
      content: readSourceFile(root, join(path), dirs),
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
      instructions: debuggerInstructions(options.readableDirs),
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
