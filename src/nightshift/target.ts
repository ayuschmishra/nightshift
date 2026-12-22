import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { RepairRules } from "../agent/repair-agent.js";
import type { TargetSonarSettings } from "./sonar.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import { normalizeTestOutput } from "./report.js";
import { extractFailures, trimFailureOutput } from "./trim.js";

export const CONFIG_FILE = "nightshift.config.json";

/** The repository nightshift maintains. */
export type Target = {
  /** Absolute path of the repository. */
  root: string;
  /** The branch the repository must be on; nightshift refuses to touch any other. */
  branch?: string;
  /** Shell command that runs the tests; absent for the built-in sample app (tsc + node --test). */
  testCommand?: string;
  /** Folders the Omega analyst may read and the repair is meant to edit. */
  sourceDirs: string[];
  /** Paths a repair must not change: a trailing "/" means a folder, otherwise an exact file. */
  protectedPaths: string[];
  /** True for the sample app inside this repository. */
  sample: boolean;
  /** The target's own SonarQube Cloud project, separate from nightshift's. */
  sonar?: TargetSonarSettings;
};

type TargetConfig = {
  path?: string;
  branch?: string;
  testCommand?: string;
  sourceDirs?: string[];
  protectedPaths?: string[];
  sonar?: TargetSonarSettings;
};

/** The target from nightshift.config.json, or the sample app when the file names none. */
export function loadTarget(nightshiftRoot: string): Target {
  const file = resolve(nightshiftRoot, CONFIG_FILE);
  const sample: Target = {
    root: nightshiftRoot,
    sourceDirs: ["src"],
    protectedPaths: [],
    sample: true,
  };
  if (!existsSync(file)) return sample;
  const config = (JSON.parse(readFileSync(file, "utf8")) as { target?: TargetConfig }).target;
  if (!config?.path) return sample;
  const root = isAbsolute(config.path) ? config.path : resolve(nightshiftRoot, config.path);
  if (!existsSync(root)) throw new Error(`${CONFIG_FILE}: target path ${root} does not exist`);
  if (!config.testCommand) throw new Error(`${CONFIG_FILE}: target.testCommand is required`);
  return {
    root,
    branch: config.branch,
    testCommand: config.testCommand,
    sourceDirs: config.sourceDirs?.length ? config.sourceDirs : ["src"],
    protectedPaths: config.protectedPaths ?? [],
    sample: false,
    sonar: config.sonar,
  };
}

/**
 * When the target's SonarQube scan has no branch of its own, SonarQube files it under the
 * project's main branch: say so, since that "main" then holds the target branch's code.
 */
export function sonarBranchNote(target: Target): string | undefined {
  if (!target.sonar || target.sonar.branch || !target.branch) return undefined;
  return (
    `SonarQube's "main" branch for ${target.sonar.projectKey} holds ${target.branch}'s code, not the repo's main: ` +
    "the SonarQube Cloud free plan does not return results for other branches."
  );
}

export function describeTarget(target: Target): string {
  if (target.sample) return "the sample app in this repository";
  return `${target.root}${target.branch ? ` (branch ${target.branch})` : ""}`;
}

/** The checked-out branch, read from .git/HEAD (no git process); "HEAD" when detached. */
export function currentBranch(root: string): string {
  let gitDir = resolve(root, ".git");
  if (!existsSync(gitDir)) throw new Error(`${root} is not a git repository`);
  if (statSync(gitDir).isFile()) {
    // A worktree: .git is a file holding "gitdir: <path>".
    const pointer = readFileSync(gitDir, "utf8").trim().replace(/^gitdir:\s*/, "");
    gitDir = isAbsolute(pointer) ? pointer : resolve(root, pointer);
  }
  const head = readFileSync(resolve(gitDir, "HEAD"), "utf8").trim();
  return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : "HEAD";
}

/** Throws unless the target repository is on its configured branch. */
export function assertTargetBranch(target: Target, branchOf: (root: string) => string = currentBranch): void {
  if (!target.branch) return;
  const branch = branchOf(target.root);
  if (branch !== target.branch) {
    throw new Error(
      `target ${target.root} is on branch "${branch}", not "${target.branch}"; refusing to run there`,
    );
  }
}

export function isProtectedIn(target: Target): (rel: string) => boolean {
  return (rel) =>
    target.protectedPaths.some((path) => (path.endsWith("/") ? rel.startsWith(path) : rel === path));
}

/** Folders and files whose contents a repair is checked against. */
export function watchedPaths(target: Target): string[] {
  return [...new Set([...target.sourceDirs, ...target.protectedPaths.map((path) => path.replace(/\/$/, ""))])];
}

export function repairRulesFor(target: Target): RepairRules {
  const list = (paths: string[]) => paths.map((path) => (path.endsWith("/") ? `anything under ${path}` : path));
  return {
    editable: `the library sources under ${target.sourceDirs.map((dir) => `${dir}/`).join(", ")}`,
    forbidden: list(target.protectedPaths).join(", ") || "the tests",
    testCommand: `\`${target.testCommand}\``,
  };
}

const MAX_OUTPUT_CHARS = 8000;
/** The longest a target test run may take before it is stopped and reported as failed. */
export const TEST_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Keeps every failing-test line, each failing test's details (message and first stack lines),
 * then the end of the output, within about MAX_OUTPUT_CHARS.
 */
export function condenseOutput(output: string): string {
  output = normalizeTestOutput(output);
  if (output.length <= MAX_OUTPUT_CHARS) return output;
  const failing = output
    .split(/\r?\n/)
    .filter((line) => /^\s*[✘✖] /.test(line))
    .slice(0, 50)
    .join("\n");
  const details = extractFailures(output).length > 0 ? trimFailureOutput(output, 1000) : "";
  const room = Math.max(1500, MAX_OUTPUT_CHARS - failing.length - details.length);
  return [failing, details, `...[truncated]\n${output.slice(-room)}`].filter(Boolean).join("\n");
}

/** Checks the branch, then runs the target's test command in its root. */
export function runTargetTests(target: Target, branchOf?: (root: string) => string): TestRunResult {
  assertTargetBranch(target, branchOf);
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  const child = spawnSync(target.testCommand ?? "npm test", {
    cwd: target.root,
    shell: true,
    encoding: "utf8",
    env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" },
    maxBuffer: 64 * 1024 * 1024,
    timeout: TEST_TIMEOUT_MS,
  });
  const timedOut = (child.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const note = timedOut
    ? `\nTest run timed out after ${TEST_TIMEOUT_MS / 60_000} min and was stopped.`
    : child.error
      ? `\n${child.error.message}`
      : "";
  const combined = `${child.stdout ?? ""}${child.stderr ?? ""}${note}`;
  const exitCode = timedOut ? 124 : (child.status ?? 1);
  return { exitCode, passed: exitCode === 0, files: [], output: condenseOutput(combined) };
}
