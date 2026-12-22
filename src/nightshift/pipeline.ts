import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { answerText, explainTestFailures } from "../agent/failure-analyst.js";
import {
  buildAndRunTests,
  buildRepairPrompt,
  runTirionHeadless,
  type RepairRules,
  type TirionRunner,
} from "../agent/repair-agent.js";
import {
  isProtectedIn,
  repairRulesFor,
  runTargetTests,
  watchedPaths,
  type Target,
} from "./target.js";
import { runProjectTests, type TestRunResult } from "../agent/suite-runner.js";
import { initialEvidence } from "./evidence.js";
import { MAX_FAILURE_TOKENS, estimateTextTokens, trimFailureOutput } from "./trim.js";
import {
  decideOutcome,
  isProtectedPath,
  testResult,
  type AnalyzeStepResult,
  type RepairStepResult,
} from "./outcome.js";
import { createProviderFromModel } from "@future-agi/omega-core";
import { limitProvider, type RateLimiter } from "./groq-limiter.js";
import type { ModelPool } from "./groq-fallback.js";
import { writeReport } from "./report.js";
import { readSonarConfig, runSonarAnalysis, type SonarResult } from "./sonar.js";
import {
  STEP_NAMES,
  acquireLock,
  archiveRun,
  loadState,
  newRunState,
  releaseLock,
  saveState,
  type LockInfo,
  type RunState,
  type StepName,
  type StepRecord,
} from "./state.js";

export type NightshiftDeps = {
  runTests: (root: string) => TestRunResult;
  runTirion: TirionRunner;
  /** Omega diagnosis of a failing run; absent when no model is configured. */
  analyze?: (root: string, failure: TestRunResult) => Promise<string | AnalyzeStepResult>;
  /** SonarQube Cloud analysis of the code as it stands after the run; absent when not configured. */
  sonar?: (root: string) => Promise<SonarResult>;
  /** Why `sonar` is absent, for the report. */
  sonarUnavailable?: string;
  now: () => Date;
  /** Overrides ANALYZE_TIMEOUT_MS (tests use a short one). */
  analyzeTimeoutMs?: number;
  /** The repository the tests, diagnosis and repair work on; defaults to the nightshift root. */
  workRoot?: string;
  /** Folders and files (relative to workRoot) checked for changes during a repair; default ["src"]. */
  watchPaths?: string[];
  /** Which changed paths reject a repair; defaults to the sample app's rule. */
  isProtected?: (rel: string) => boolean;
  /** Rules given to Tirion; defaults to the sample app's. */
  repairRules?: RepairRules;
};

export type NightshiftResult =
  | { status: "busy"; holder: LockInfo }
  | { status: "done"; state: RunState; reportPath: string };

/** The longest the Omega diagnosis may take before the repair goes ahead without it. */
export const ANALYZE_TIMEOUT_MS = 5 * 60_000;

/** What each step is called in progress lines. */
export const STEP_LABELS: Record<StepName, string> = {
  baseline: "test",
  analyze: "diagnose",
  repair: "repair",
  verify: "verify",
  sonar: "sonar",
};

/**
 * Rejects when `promise` takes longer than `ms`. The timer is referenced, so the timeout still
 * fires when the step's work holds nothing that keeps Node alive; it is cleared once either settles.
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A step left running by a crash is retried until it has been started this many times. */
export const MAX_STEP_ATTEMPTS = 3;
const MAX_STDERR_CHARS = 4000;

export type DefaultDepsOptions = {
  /** Meters every Omega model call (for Groq's rate limits). */
  limiter?: RateLimiter;
  /** Why SonarQube is left out of this run, when it is. */
  skipSonar?: string;
  /** The repository to maintain; the sample app when absent. */
  target?: Target;
  /** Groq models with their own budgets and fallback; replaces `limiter` for Omega's calls. */
  pool?: ModelPool;
};

export function defaultDeps(
  model?: string,
  root: string = process.cwd(),
  options: DefaultDepsOptions = {},
): NightshiftDeps {
  const sonarConfig = readSonarConfig(root);
  const sonarDeps: Pick<NightshiftDeps, "sonar" | "sonarUnavailable"> = options.skipSonar
    ? { sonarUnavailable: options.skipSonar }
    : "missing" in sonarConfig
      ? { sonarUnavailable: `SonarQube not configured: ${sonarConfig.missing}` }
      : { sonar: (dir: string) => runSonarAnalysis(dir, sonarConfig) };
  const { limiter, target, pool } = options;
  const agentModel = pool ? pool.id : model;
  const providersFor = () =>
    pool
      ? [pool.provider()]
      : limiter && model
        ? [limitProvider(createProviderFromModel(model), limiter)]
        : undefined;
  const meter = limiter ?? pool?.limiters[0];
  /** Records which model wrote the diagnosis. */
  const diagnosis = (content: unknown): AnalyzeStepResult => {
    const analysis = answerText(content);
    const by = pool?.lastModel ?? model?.replace(/^groq:/, "");
    if (pool) pool.limiters[0].log(`Diagnosis written by ${by ?? "no model (no call made)"}`);
    return { analysis, model: by };
  };
  if (target && !target.sample) {
    return {
      ...sonarDeps,
      workRoot: target.root,
      watchPaths: watchedPaths(target),
      isProtected: isProtectedIn(target),
      repairRules: repairRulesFor(target),
      runTests: () => runTargetTests(target),
      runTirion: runTirionHeadless,
      analyze: agentModel
        ? async (dir, failure) => {
            if (pool) pool.lastModel = undefined;
            // The analyst reads the run that just failed rather than running a large suite again.
            const result = await explainTestFailures({
              model: agentModel,
              root: dir,
              providers: providersFor(),
              readableDirs: [...target.sourceDirs, ...target.protectedPaths.filter((p) => p.endsWith("/")).map((p) => p.slice(0, -1))],
              failureEvidence: initialEvidence(dir, target, failure.output) || `Tests failed (exit ${failure.exitCode}); no output.`,
              runTests: () => trimmedFailure(failure, meter),
            });
            return diagnosis(result.content);
          }
        : undefined,
      now: () => new Date(),
    };
  }
  return {
    ...sonarDeps,
    runTests: buildAndRunTests,
    runTirion: runTirionHeadless,
    analyze: agentModel
      ? async (dir) => {
          if (pool) pool.lastModel = undefined;
          const result = await explainTestFailures({
            model: agentModel,
            root: dir,
            providers: providersFor(),
            runTests: (r) => trimmedFailure(runProjectTests(r), meter),
          });
          return diagnosis(result.content);
        }
      : undefined,
    now: () => new Date(),
  };
}

/** The test run as Omega sees it: only the failing tests, capped at MAX_FAILURE_TOKENS. */
export function trimmedFailure(result: TestRunResult, limiter?: RateLimiter): TestRunResult {
  if (result.passed) return result;
  const output = trimFailureOutput(result.output, MAX_FAILURE_TOKENS);
  limiter?.log(
    `Omega gets the failing tests only: ${estimateTextTokens(output)} tokens ` +
      `(from ${estimateTextTokens(result.output)} in the full output)`,
  );
  return { ...result, files: [], output };
}

/**
 * Content hashes of every file under the given folders (and of the given files), keyed by
 * forward-slash path relative to the root.
 */
export function snapshotSourceFiles(root: string, paths: readonly string[] = ["src"]): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const hash = (full: string) => {
    const rel = relative(root, full).split(sep).join("/");
    snapshot[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
  };
  for (const path of paths) {
    const start = join(root, path);
    if (!existsSync(start)) continue;
    if (statSync(start).isFile()) {
      hash(start);
      continue;
    }
    for (const entry of readdirSync(start, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) hash(join(entry.parentPath, entry.name));
    }
  }
  return snapshot;
}

function changedFiles(before: Record<string, string>, after: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => before[key] !== after[key])
    .sort((a, b) => a.localeCompare(b));
}

type StepOutcome = { status: "done" | "skipped"; result?: unknown; note?: string };
type StepContext = {
  root: string;
  deps: NightshiftDeps;
  state: RunState;
  step: StepRecord;
  save: () => void;
};

/** True when the tests failed, Tirion ran, and it changed no watched file. */
export function repairChangedNothing(state: RunState): boolean {
  const repair = state.steps.repair;
  return (
    repair.status === "done" && (repair.result as RepairStepResult | undefined)?.changedFiles.length === 0
  );
}

function baselineFailure(state: RunState): TestRunResult | undefined {
  const baseline = testResult(state, "baseline");
  return baseline && !baseline.passed ? baseline : undefined;
}

const STEPS: Record<StepName, (ctx: StepContext) => Promise<StepOutcome>> = {
  async baseline({ root, deps }) {
    return { status: "done", result: deps.runTests(deps.workRoot ?? root) };
  },

  async analyze({ root: home, deps, state }) {
    const root = deps.workRoot ?? home;
    const failure = baselineFailure(state);
    if (!failure) return { status: "skipped", note: "the tests passed" };
    if (!deps.analyze) return { status: "skipped", note: "no Omega model configured (set OMEGA_MODEL)" };
    try {
      const answer = await withTimeout(
        deps.analyze(root, failure),
        deps.analyzeTimeoutMs ?? ANALYZE_TIMEOUT_MS,
        "Omega diagnosis",
      );
      const result: AnalyzeStepResult = typeof answer === "string" ? { analysis: answer } : answer;
      return { status: "done", result };
    } catch (error) {
      // A missing diagnosis should not block the repair; Tirion still gets the test output.
      const message = error instanceof Error ? error.message : String(error);
      return { status: "skipped", note: `Omega analysis failed: ${message}` };
    }
  },

  async repair({ root: home, deps, state, step, save }) {
    const root = deps.workRoot ?? home;
    const failure = baselineFailure(state);
    if (!failure) return { status: "skipped", note: "the tests passed" };
    // Saved before Tirion starts, so a resumed attempt compares against the original sources.
    if (!step.checkpoint) {
      step.checkpoint = { before: snapshotSourceFiles(root, deps.watchPaths) };
      save();
    }
    const before = (step.checkpoint as { before: Record<string, string> }).before;
    const analyze = state.steps.analyze;
    const analysis =
      analyze.status === "done" ? (analyze.result as AnalyzeStepResult).analysis : undefined;
    const tirion = deps.runTirion({ root, prompt: buildRepairPrompt(failure, analysis, deps.repairRules) });
    const changed = changedFiles(before, snapshotSourceFiles(root, deps.watchPaths));
    const result: RepairStepResult = {
      tirion: { ...tirion, stderr: tirion.stderr.slice(-MAX_STDERR_CHARS) },
      changedFiles: changed,
      protectedChanges: changed.filter((path) => (deps.isProtected ?? isProtectedPath)(path)),
    };
    return { status: "done", result };
  },

  async verify({ root, deps, state }) {
    if (!baselineFailure(state)) return { status: "skipped", note: "the tests passed" };
    return { status: "done", result: deps.runTests(deps.workRoot ?? root) };
  },

  async sonar({ root, deps, state }) {
    if (repairChangedNothing(state)) {
      return { status: "skipped", note: "Tirion changed no files in this loop, so the code is as last scanned" };
    }
    if (!deps.sonar) {
      return { status: "skipped", note: deps.sonarUnavailable ?? "SonarQube not configured" };
    }
    return { status: "done", result: await deps.sonar(root) };
  },
};

/**
 * Runs one nightly pass: baseline tests, Omega diagnosis, Tirion repair, verification,
 * SonarQube Cloud analysis, report.
 * Progress is saved after every step. An interrupted run is resumed from its first unfinished
 * step; a step that was interrupted is retried up to MAX_STEP_ATTEMPTS times in total.
 */
export async function runNightshift(
  root: string,
  deps: NightshiftDeps,
  log: (message: string) => void = () => {},
): Promise<NightshiftResult> {
  const lock = acquireLock(root, deps.now());
  if (!lock.acquired) return { status: "busy", holder: lock.holder };
  try {
    const stamp = () => deps.now().toISOString();
    const localStamp = () => deps.now().toLocaleString();
    let state = loadState(root);
    if (state && state.status === "running") {
      state.recoveries += 1;
      const lockNote = lock.staleLock ? ` (stale lock from pid ${lock.staleLock.pid})` : "";
      state.recoveryLog.push(`${localStamp()}: resumed interrupted run${lockNote}`);
      log(`Resuming interrupted run ${state.id}${lockNote}.`);
    } else {
      state = newRunState(deps.now());
      log(`Starting run ${state.id}.`);
    }
    const current = state;
    const save = () => saveState(root, current);
    save();

    for (const name of STEP_NAMES) {
      const step = current.steps[name];
      if (step.status === "done" || step.status === "skipped") continue;
      if (step.status === "failed") break;
      if (step.status === "running") {
        current.recoveryLog.push(
          `${localStamp()}: step ${name} was interrupted on attempt ${step.attempts}`,
        );
        if (step.attempts >= MAX_STEP_ATTEMPTS) {
          step.status = "failed";
          step.error = `interrupted ${step.attempts} times; giving up`;
          step.finishedAt = stamp();
          save();
          break;
        }
      }
      step.status = "running";
      step.attempts += 1;
      step.startedAt = stamp();
      delete step.error;
      save();
      log(`Step ${name} [${STEP_LABELS[name]}] (attempt ${step.attempts})...`);
      try {
        const outcome = await STEPS[name]({ root, deps, state: current, step, save });
        step.status = outcome.status;
        step.result = outcome.result;
        step.note = outcome.note;
      } catch (error) {
        step.status = "failed";
        step.error = error instanceof Error ? error.message : String(error);
      }
      step.finishedAt = stamp();
      save();
      log(`Step ${name}: ${step.status}${step.note ? ` (${step.note})` : ""}${step.error ? ` - ${step.error}` : ""}`);
      if (step.status === "failed") break;
    }

    current.status = "completed";
    current.outcome = decideOutcome(current);
    current.finishedAt = stamp();
    const reportPath = writeReport(root, current);
    current.reportPath = reportPath;
    save();
    archiveRun(root, current);
    return { status: "done", state: current, reportPath };
  } finally {
    releaseLock(root);
  }
}
