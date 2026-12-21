import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { localTimestamp } from "./logger.js";
import { join } from "node:path";
import type { TestRunResult } from "../agent/suite-runner.js";
import {
  buildCycleReport,
  runFolderName,
  writeCycleReport,
  type CycleEnd,
  type CycleRecord,
  type CycleReport,
  type GroqModelUsage,
  type LoopRecord,
  type Manifest,
  type SonarSnapshot,
} from "./cycle-report.js";
import { testResult, type AnalyzeStepResult, type RepairStepResult } from "./outcome.js";
import { runNightshift, type NightshiftDeps } from "./pipeline.js";
import { summarizeTests } from "./report.js";
import type { RunState } from "./state.js";
import type { Target } from "./target.js";

export const MANIFEST_FILE = join("runs", "target-manifest.json");
/** Loops in a row where Tirion ran and changed nothing before the run stops as stuck. */
export const CYCLE_MAX_NO_CHANGE = 3;

export function loadManifest(nightshiftRoot: string): Manifest {
  const file = join(nightshiftRoot, MANIFEST_FILE);
  if (!existsSync(file)) throw new Error(`${MANIFEST_FILE} not found`);
  return JSON.parse(readFileSync(file, "utf8")) as Manifest;
}

export type CycleOptions = {
  /** The nightshift root (state, reports). */
  root: string;
  target: Target;
  manifest: Manifest;
  timeCapMs: number;
  /** Dependencies for one loop. */
  depsFor: (loop: number) => NightshiftDeps;
  /** SonarQube scan of the target; absent means the report says it was skipped. */
  scanSonar?: () => Promise<SonarSnapshot>;
  /** Why scanSonar is absent. */
  sonarUnavailable?: string;
  /** A caveat for the report's SonarQube section. */
  sonarNote?: string;
  groqUsage?: () => GroqModelUsage[];
  now?: () => Date;
  log?: (message: string) => void;
};

export type CycleResult = { record: CycleRecord; report: CycleReport; dir: string };

function readFiles(root: string, files: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const file of files) {
    const full = join(root, file);
    out[file] = existsSync(full) ? readFileSync(full, "utf8") : undefined;
  }
  return out;
}

function failingOf(result?: TestRunResult): string[] {
  if (!result) return [];
  return result.passed ? [] : summarizeTests(result.output).failing;
}

function loopFrom(index: number, state: RunState, startedAt: string, finishedAt: string): LoopRecord {
  const baseline = testResult(state, "baseline");
  const verify = testResult(state, "verify");
  const repair = state.steps.repair;
  const analyze = state.steps.analyze;
  const repairResult = repair.status === "done" ? (repair.result as RepairStepResult) : undefined;
  const analysis = analyze.status === "done" ? (analyze.result as AnalyzeStepResult) : undefined;
  const failedStep = Object.entries(state.steps).find(([, step]) => step.status === "failed");
  return {
    index,
    runId: state.id,
    startedAt,
    finishedAt,
    outcome: state.outcome ?? "unfinished",
    failingBefore: failingOf(baseline),
    failingAfter: failingOf(verify ?? baseline),
    tirionRan: repairResult !== undefined,
    tirionExitCode: repairResult?.tirion.exitCode,
    changedFiles: repairResult?.changedFiles ?? [],
    omegaModel: analysis ? (analysis.model ?? "unknown") : undefined,
    omegaNote: analysis ? undefined : analyze.note,
    error: failedStep ? `step ${failedStep[0]} failed: ${failedStep[1].error ?? "unknown error"}` : undefined,
  };
}

async function scan(options: CycleOptions, label: string): Promise<SonarSnapshot> {
  if (!options.scanSonar) return { status: "skipped", reason: options.sonarUnavailable ?? "not configured" };
  options.log?.(`SonarQube scan of the target (${label})...`);
  try {
    const snapshot = await options.scanSonar();
    options.log?.(`SonarQube (${label}): ${snapshot.status === "ok" ? `gate ${snapshot.qualityGate}` : snapshot.reason}`);
    return snapshot;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    options.log?.(`SonarQube (${label}) failed: ${reason}`);
    return { status: "failed", reason };
  }
}

/**
 * One live repair cycle against the target: SonarQube before, then nightshift loops until every
 * test passes, Tirion changes nothing CYCLE_MAX_NO_CHANGE times in a row, or the time cap passes;
 * then SonarQube after and the morning report in runs/<timestamp>/.
 */
export async function runCycle(options: CycleOptions): Promise<CycleResult> {
  const now = options.now ?? (() => new Date());
  const start = now();
  // Every progress line also goes to runs/<timestamp>/live.log, so a stall shows while it happens.
  const dir = join(options.root, "runs", runFolderName(start));
  mkdirSync(dir, { recursive: true });
  const liveLog = join(dir, "live.log");
  let loopTag = "";
  const log = (message: string) => {
    const line = `${loopTag}${message}`;
    appendFileSync(liveLog, `${localTimestamp(now())} ${line}\n`);
    options.log?.(line);
  };
  log(`Live log: ${liveLog}`);
  const files = [...new Set(options.manifest.reverted.flatMap((bug) => bug.filesReverted))];
  const filesBefore = readFiles(options.target.root, files);
  const sonarBefore = await scan(options, "before");

  const loops: LoopRecord[] = [];
  let testsBefore: TestRunResult | undefined;
  let testsAfter: TestRunResult | undefined;
  let endedBy: CycleEnd = "time_cap";
  let noChange = 0;
  for (let index = 1; ; index++) {
    if (loops.length > 0 && now().getTime() - start.getTime() >= options.timeCapMs) {
      endedBy = "time_cap";
      break;
    }
    loopTag = `[loop ${index}] `;
    log(`Loop ${index} starting.`);
    const loopStart = now().toISOString();
    let state: RunState;
    try {
      const result = await runNightshift(options.root, options.depsFor(index), log);
      if (result.status === "busy") throw new Error(`another run (pid ${result.holder.pid}) holds the lock`);
      state = result.state;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      loops.push({
        index,
        startedAt: loopStart,
        finishedAt: now().toISOString(),
        outcome: "error",
        failingBefore: [],
        failingAfter: [],
        tirionRan: false,
        changedFiles: [],
        error: message,
      });
      endedBy = "error";
      break;
    }
    const loop = loopFrom(index, state, loopStart, now().toISOString());
    loops.push(loop);
    const baseline = testResult(state, "baseline");
    const verify = testResult(state, "verify");
    testsBefore ??= baseline;
    testsAfter = verify ?? baseline ?? testsAfter;
    log(
      `Loop ${index}: ${loop.outcome}; failing ${loop.failingBefore.length} -> ${loop.failingAfter.length}` +
        `; Omega ${loop.omegaModel ?? `skipped (${loop.omegaNote ?? "not run"})`}` +
        `; Tirion ${loop.tirionRan ? `exit ${loop.tirionExitCode}, changed ${loop.changedFiles.join(", ") || "nothing"}` : "not run"}`,
    );
    if (baseline?.passed || verify?.passed) {
      endedBy = "done";
      break;
    }
    if (loop.error && !loop.tirionRan) {
      endedBy = "error";
      break;
    }
    noChange = loop.tirionRan && loop.changedFiles.length === 0 ? noChange + 1 : 0;
    if (noChange >= CYCLE_MAX_NO_CHANGE) {
      log(`Stuck: Tirion changed no files in ${noChange} loops in a row.`);
      endedBy = "stuck";
      break;
    }
  }

  loopTag = "";
  log(`Cycle ended: ${endedBy} after ${loops.length} loop(s).`);
  const filesAfter = readFiles(options.target.root, files);
  const changed = files.some((file) => filesBefore[file] !== filesAfter[file]);
  const sonarAfter = changed ? await scan(options, "after") : sonarBefore;
  const record: CycleRecord = {
    startedAt: start.toISOString(),
    finishedAt: now().toISOString(),
    endedBy,
    timeCapMinutes: Math.round(options.timeCapMs / 60_000),
    target: { root: options.target.root, branch: options.target.branch },
    manifest: options.manifest,
    loops,
    testsBefore,
    testsAfter,
    sonarBefore,
    sonarAfter,
    sonarNote: options.sonarNote,
    groq: options.groqUsage?.() ?? [],
    filesBefore,
    filesAfter,
  };
  const report = buildCycleReport(record);
  writeCycleReport(options.root, report);
  log(`Morning report: ${join(dir, "report.md")}`);
  return { record, report, dir };
}
