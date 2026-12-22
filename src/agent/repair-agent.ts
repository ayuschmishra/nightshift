import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { runProjectTests, type TestRunResult } from "./suite-runner.js";

export type TirionRun = {
  exitCode: number;
  /** Tirion's final answer (stdout of the headless run). */
  answer: string;
  stderr: string;
};

export type TirionRunner = (input: { root: string; prompt: string }) => TirionRun;

export type RepairOptions = {
  /** Project root containing src/ and dist/. Defaults to the current directory. */
  root?: string;
  /** Builds and runs the test suite. Defaults to tsc followed by the project's compiled tests. */
  runTests?: (root: string) => TestRunResult;
  /** Hands the repair to Tirion. Defaults to a headless `tirion --prompt` run. */
  runTirion?: TirionRunner;
  /** Optional diagnosis (for example from the Omega failure analyst) passed on to Tirion. */
  analysis?: string;
};

export type RepairResult =
  | { status: "nothing_to_fix"; before: TestRunResult }
  | {
      status: "fixed" | "not_fixed";
      before: TestRunResult;
      after: TestRunResult;
      tirion: TirionRun;
      /** Test files or agent files Tirion changed; any entry rejects the repair. */
      protectedChanges: string[];
      reasons: string[];
    };

/** Tirion's own --timeout for a repair; the process is killed 30s after it if still running. */
export const TIRION_TIMEOUT_SECONDS = 600;

function childEnv(): NodeJS.ProcessEnv {
  // A parent node --test sets NODE_TEST_CONTEXT; a child that inherits it misreports its tests.
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  return { ...env, NO_COLOR: "1", FORCE_COLOR: "0" };
}

/** Compiles the project with its own TypeScript, then runs the compiled tests. */
export function buildAndRunTests(root: string): TestRunResult {
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const build = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
    cwd: root,
    encoding: "utf8",
    env: childEnv(),
  });
  const buildExit = build.status ?? 1;
  if (buildExit !== 0) {
    return {
      exitCode: buildExit,
      passed: false,
      files: [],
      output: `Build failed:\n${build.stdout ?? ""}${build.stderr ?? ""}`,
    };
  }
  return runProjectTests(root);
}

function tirionArgs(root: string, prompt: string) {
  return ["-C", root, "--mode", "build", "--prompt-permission-mode", "allow-and-record",
    "--timeout", String(TIRION_TIMEOUT_SECONDS), "--quiet", "--prompt", prompt];
}

/** Direct output to a durable log so an orphaned repair can finish after the watcher dies. */
export async function trackedTirion(root: string, prompt: string, file: string, started: (pid: number) => void): Promise<TirionRun> {
  const out = openSync(file, "w");
  try {
    const child = spawn(process.env.TIRION_BIN ?? "tirion", tirionArgs(root, prompt), {
      cwd: root, env: childEnv(), stdio: ["ignore", out, out], timeout: (TIRION_TIMEOUT_SECONDS + 30) * 1000,
    });
    const result = new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve(code ?? 1));
    });
    if (child.pid) started(child.pid);
    return { exitCode: await result, answer: readFileSync(file, "utf8"), stderr: "" };
  } finally {
    closeSync(out);
  }
}

/** Runs Tirion headlessly in build mode so it can edit and test the project. */
export const runTirionHeadless: TirionRunner = ({ root, prompt }) => {
  const bin = process.env.TIRION_BIN ?? "tirion";
  const child = spawnSync(
    bin,
    tirionArgs(root, prompt),
    {
      cwd: root,
      encoding: "utf8",
      env: childEnv(),
      timeout: (TIRION_TIMEOUT_SECONDS + 30) * 1000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (child.error) {
    const timedOut = (child.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    return {
      exitCode: timedOut ? 124 : 1,
      answer: child.stdout ?? "",
      stderr: timedOut
        ? `Tirion timed out after ${TIRION_TIMEOUT_SECONDS}s and was stopped`
        : `Could not run ${bin}: ${child.error.message}`,
    };
  }
  return { exitCode: child.status ?? 1, answer: child.stdout ?? "", stderr: child.stderr ?? "" };
};

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).map((file) => join(dir, file));
}

/** Hashes every file the repair must not touch: test sources and the agents themselves. */
export function snapshotProtectedFiles(root: string): Map<string, string> {
  const src = join(root, "src");
  const snapshot = new Map<string, string>();
  for (const path of walk(src)) {
    const rel = path.slice(root.length + 1);
    const isTest = rel.endsWith(".test.ts");
    const isAgent =
      rel.startsWith(join("src", "agent") + sep) || rel.startsWith(join("src", "nightshift") + sep);
    if (!isTest && !isAgent) continue;
    let content: Buffer;
    try {
      content = readFileSync(path);
    } catch {
      continue; // a directory
    }
    snapshot.set(rel, createHash("sha256").update(content).digest("hex"));
  }
  return snapshot;
}

function changedEntries(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys]
    .filter((key) => before.get(key) !== after.get(key))
    .sort((a, b) => a.localeCompare(b));
}

/** What a repair may edit, what it must leave alone, and how it checks its work. */
export type RepairRules = {
  /** e.g. "application sources under src/" */
  editable: string;
  /** e.g. "any *.test.ts file, package.json or tsconfig.json" */
  forbidden: string;
  /** e.g. "`npm test`" */
  testCommand: string;
};

export function buildRepairPrompt(
  failure: TestRunResult,
  analysis?: string,
  rules?: RepairRules,
): string {
  const ruleLines = rules
    ? [
        `- Change only ${rules.editable}. Do not edit ${rules.forbidden}.`,
        "  The tests are correct; the code is wrong.",
        "- Make the smallest change that fixes the root cause.",
        "- Do not commit.",
        `- Verify by running the project's tests (${rules.testCommand}).`,
      ]
    : [
        "- Change only application sources under src/. Do not edit any *.test.ts file, anything under",
        "  src/agent/ or src/nightshift/, package.json or tsconfig.json. The tests are correct; the code is wrong.",
        "- Make the smallest change that fixes the root cause.",
        "- Do not commit.",
        "- Verify by running the project's tests (`npm test`; in Windows PowerShell use `npm.cmd test`).",
      ];
  return [
    "The test suite of this TypeScript project fails. Fix the bug in the application code so it passes.",
    "",
    "Rules:",
    ...ruleLines,
    "- Finish with the file and line you changed, the old and new code, and why it was wrong.",
    "",
    `Failing run (exit code ${failure.exitCode}):`,
    "```",
    failure.output.trim(),
    "```",
    ...(analysis ? ["", "Diagnosis from the failure analyst:", analysis.trim()] : []),
  ].join("\n");
}

/** Runs the tests, has Tirion fix a failure, then rebuilds and reruns the tests to verify the fix. */
export function repairFailingTests(options: RepairOptions = {}): RepairResult {
  const root = options.root ?? process.cwd();
  const runTests = options.runTests ?? buildAndRunTests;
  const runTirion = options.runTirion ?? runTirionHeadless;

  const before = runTests(root);
  if (before.passed) return { status: "nothing_to_fix", before };

  const protectedBefore = snapshotProtectedFiles(root);
  const tirion = runTirion({ root, prompt: buildRepairPrompt(before, options.analysis) });
  const protectedChanges = changedEntries(protectedBefore, snapshotProtectedFiles(root));
  const after = runTests(root);

  const reasons: string[] = [];
  if (tirion.exitCode !== 0) reasons.push(`Tirion exited with code ${tirion.exitCode}`);
  if (protectedChanges.length > 0) {
    reasons.push(`Tirion changed protected files: ${protectedChanges.join(", ")}`);
  }
  if (!after.passed) reasons.push(`tests still fail after the repair (exit code ${after.exitCode})`);

  return {
    status: reasons.length === 0 ? "fixed" : "not_fixed",
    before,
    after,
    tirion,
    protectedChanges,
    reasons,
  };
}
