import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LimiterStats, RateLimiter, RateLimits } from "./groq-limiter.js";
import { localTimestamp } from "./logger.js";
import { sonarResult, testResult, type AnalyzeStepResult, type RepairStepResult } from "./outcome.js";
import { runNightshift, type NightshiftDeps } from "./pipeline.js";
import { describeSonar, describeTests, quote, summarizeTests } from "./report.js";
import { realSleep, type Sleep } from "./scheduler.js";
import {
  acquireLock,
  paths,
  releaseLock,
  runId,
  writeJsonAtomic,
  type LockInfo,
  type RunState,
} from "./state.js";

export type CycleOutcome = "green" | "repaired" | "needs_attention" | "busy" | "error" | "interrupted";

export type CycleRecord = {
  index: number;
  final: boolean;
  scheduledFor: string;
  startedAt: string;
  finishedAt?: string;
  outcome?: CycleOutcome;
  runId?: string;
  reportPath?: string;
  /** Failing tests at the start of the check. */
  failing: string[];
  repairedFiles: string[];
  /** True when the tests failed and Tirion was run on them in this check. */
  repairAttempted?: boolean;
  sonarGate?: string;
  note?: string;
};

export type SessionState = {
  version: 1;
  id: string;
  status: "running" | "completed";
  startedAt: string;
  endsAt: string;
  finishedAt?: string;
  durationMs: number;
  intervalMs: number;
  /** When the next regular check is due. */
  nextAt: string;
  logFile?: string;
  model?: string;
  recoveries: number;
  recoveryLog: string[];
  stoppedEarly?: boolean;
  /** Set when the session stopped because repairs kept changing nothing. */
  stuck?: { atCheck: number; reason: string };
  cycles: CycleRecord[];
  groq?: { limits: RateLimits; stats: LimiterStats; last24h: { requests: number; tokens: number } };
  reportPath?: string;
};

export type SessionOptions = {
  root: string;
  durationMs: number;
  intervalMs: number;
  /** Builds the dependencies for one check; `final` is the check at the end of the session. */
  depsFor: (cycle: { index: number; final: boolean }) => NightshiftDeps;
  now?: () => Date;
  sleep?: Sleep;
  signal?: AbortSignal;
  log?: (message: string) => void;
  logFile?: string;
  model?: string;
  limiter?: RateLimiter;
};

export type SessionResult =
  | { status: "busy"; holder: LockInfo }
  | { status: "done"; state: SessionState; reportPath: string };

/** Wakes at least this often, so a machine that slept past a check runs it soon after waking. */
const MAX_SLEEP_MS = 60_000;

export function loadSession(root: string): SessionState | undefined {
  const file = paths(root).session;
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SessionState;
  } catch {
    renameSync(file, `${file}.corrupt-${Date.now()}`);
    return undefined;
  }
}

function saveSession(root: string, state: SessionState): void {
  writeJsonAtomic(paths(root).session, state);
}

function loadRun(root: string, id?: string): RunState | undefined {
  if (!id) return undefined;
  const file = join(paths(root).runs, `${id}.json`);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RunState;
  } catch {
    return undefined;
  }
}

export function newSession(now: Date, durationMs: number, intervalMs: number): SessionState {
  return {
    version: 1,
    id: runId(now).replace(/^run-/, "session-"),
    status: "running",
    startedAt: now.toISOString(),
    endsAt: new Date(now.getTime() + durationMs).toISOString(),
    durationMs,
    intervalMs,
    nextAt: now.toISOString(),
    recoveries: 0,
    recoveryLog: [],
    cycles: [],
  };
}

function fillCycle(record: CycleRecord, run: RunState): void {
  record.runId = run.id;
  record.outcome = run.outcome;
  record.reportPath = run.reportPath;
  const baseline = testResult(run, "baseline");
  if (baseline && !baseline.passed) record.failing = summarizeTests(baseline.output).failing;
  const repair = run.steps.repair;
  if (repair.status === "done") {
    record.repairAttempted = true;
    record.repairedFiles = (repair.result as RepairStepResult).changedFiles;
  }
  const sonar = sonarResult(run);
  if (sonar) record.sonarGate = sonar.qualityGate;
  else if (run.steps.sonar?.status === "failed") record.sonarGate = "analysis failed";
}

/** After this many checks in a row where Tirion ran but changed no file, the session stops as stuck. */
export const MAX_NO_CHANGE_LOOPS = 3;

/**
 * How many of the latest checks in a row ran Tirion and got no file changed. Checks that errored,
 * were interrupted or found the lock taken neither count nor break the streak; any other check
 * (green, or a repair that changed something) ends it.
 */
export function noChangeStreak(cycles: readonly CycleRecord[]): number {
  let streak = 0;
  for (let i = cycles.length - 1; i >= 0; i--) {
    const cycle = cycles[i];
    if (cycle.repairAttempted && cycle.repairedFiles.length === 0) streak++;
    else if (cycle.outcome === "error" || cycle.outcome === "busy" || cycle.outcome === "interrupted") continue;
    else break;
  }
  return streak;
}

/**
 * Runs maintenance checks every `intervalMs` for `durationMs`, then a final check, then writes the
 * session's morning report. Progress is saved after every check; a session interrupted by a crash
 * resumes when started again, and an interrupted check is redone at once.
 */
export async function runSession(options: SessionOptions): Promise<SessionResult> {
  const { root, signal } = options;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? realSleep;
  const log = options.log ?? (() => {});
  const lock = acquireLock(root, now(), undefined, paths(root).sessionLock);
  if (!lock.acquired) return { status: "busy", holder: lock.holder };

  try {
    let state = loadSession(root);
    if (state?.status === "running") {
      state.recoveries += 1;
      const lockNote = lock.staleLock ? ` (stale lock from pid ${lock.staleLock.pid})` : "";
      state.recoveryLog.push(`${localTimestamp(now())}: session resumed after an interruption${lockNote}`);
      // Carry the Groq counts of the interrupted process into this one.
      if (options.limiter && state.groq) {
        const stats = options.limiter.stats;
        for (const key of Object.keys(stats) as (keyof typeof stats)[]) stats[key] += state.groq.stats[key] ?? 0;
      }
      const last = state.cycles.at(-1);
      if (last && !last.finishedAt) {
        last.finishedAt = now().toISOString();
        last.outcome = "interrupted";
        last.note = "interrupted; redone at once";
        state.recoveryLog.push(`${localTimestamp(now())}: check ${last.index + 1} was interrupted; redoing it`);
        if (!last.final) state.nextAt = now().toISOString();
      }
      log(`Resuming session ${state.id}${lockNote}; it ends at ${localTimestamp(new Date(state.endsAt))}.`);
    } else {
      state = newSession(now(), options.durationMs, options.intervalMs);
      log(
        `Starting session ${state.id}: a check every ${options.intervalMs / 60_000} min ` +
          `until ${localTimestamp(new Date(state.endsAt))}.`,
      );
    }
    const session = state;
    session.logFile = options.logFile ?? session.logFile;
    session.model = options.model ?? session.model;
    const save = () => {
      if (options.limiter) {
        session.groq = {
          limits: options.limiter.limits,
          stats: { ...options.limiter.stats },
          last24h: options.limiter.dailyUsage(),
        };
      }
      saveSession(root, session);
    };
    save();

    for (;;) {
      const last = session.cycles.at(-1);
      if (last?.final && last.outcome !== "interrupted") break;
      if (signal?.aborted) {
        session.stoppedEarly = true;
        break;
      }
      const endsAt = Date.parse(session.endsAt);
      const final = Date.parse(session.nextAt) >= endsAt || (last?.final ?? false);
      const target = final ? endsAt : Date.parse(session.nextAt);
      if (now().getTime() < target) {
        log(`Next check${final ? " (final)" : ""} at ${localTimestamp(new Date(target))}.`);
        while (!signal?.aborted && now().getTime() < target) {
          await sleep(Math.min(target - now().getTime(), MAX_SLEEP_MS), signal);
        }
        if (signal?.aborted) {
          session.stoppedEarly = true;
          break;
        }
      }

      const record: CycleRecord = {
        index: session.cycles.length,
        final,
        scheduledFor: new Date(target).toISOString(),
        startedAt: now().toISOString(),
        failing: [],
        repairedFiles: [],
      };
      session.cycles.push(record);
      save();
      log(`Check ${record.index + 1}${final ? " (final)" : ""} starting.`);
      try {
        const result = await runNightshift(root, options.depsFor({ index: record.index, final }), log);
        if (result.status === "busy") {
          record.outcome = "busy";
          record.note = `another run (pid ${result.holder.pid}) held the lock`;
        } else {
          fillCycle(record, result.state);
        }
      } catch (error) {
        record.outcome = "error";
        record.note = error instanceof Error ? error.message : String(error);
      }
      record.finishedAt = now().toISOString();
      log(
        `Check ${record.index + 1} finished: ${record.outcome}` +
          `${record.failing.length > 0 ? `; failing: ${record.failing.join(", ")}` : ""}` +
          `${record.repairedFiles.length > 0 ? `; changed: ${record.repairedFiles.join(", ")}` : ""}` +
          `${record.sonarGate ? `; SonarQube gate: ${record.sonarGate}` : ""}` +
          `${record.note ? ` (${record.note})` : ""}`,
      );
      const streak = noChangeStreak(session.cycles);
      if (streak >= MAX_NO_CHANGE_LOOPS) {
        session.stuck = {
          atCheck: record.index + 1,
          reason: `Tirion changed no files in ${streak} checks in a row`,
        };
        log(`Stuck: ${session.stuck.reason}; stopping the session.`);
        save();
        break;
      }
      if (final) {
        save();
        break;
      }
      const start = Date.parse(session.startedAt);
      const elapsed = now().getTime() - start;
      const nextSlot = Math.floor(elapsed / session.intervalMs) + 1;
      const missed = nextSlot - 1 - Math.floor((target - start) / session.intervalMs);
      if (missed > 0) log(`That check overran; skipping ${missed} missed slot(s).`);
      session.nextAt = new Date(start + nextSlot * session.intervalMs).toISOString();
      save();
    }

    session.status = "completed";
    session.finishedAt = now().toISOString();
    save();
    const reportPath = writeSessionReport(root, session);
    session.reportPath = reportPath;
    save();
    mkdirSync(paths(root).sessions, { recursive: true });
    writeJsonAtomic(join(paths(root).sessions, `${session.id}.json`), session);
    log(`Session ${session.id} completed. Morning report: ${reportPath}`);
    return { status: "done", state: session, reportPath };
  } finally {
    releaseLock(root, paths(root).sessionLock);
  }
}

function time(iso?: string): string {
  return iso ? localTimestamp(new Date(iso)) : "not finished";
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function sessionAttention(state: SessionState): string[] {
  const reasons: string[] = [];
  if (state.stuck) {
    reasons.push(`stuck: ${state.stuck.reason}, so the session stopped after check ${state.stuck.atCheck}`);
  }
  if (state.stoppedEarly) reasons.push("the session was stopped before its planned end");
  for (const cycle of state.cycles) {
    const label = `check ${cycle.index + 1} (${time(cycle.startedAt)})`;
    if (cycle.outcome === "needs_attention") {
      reasons.push(`${label} needs attention; see ${cycle.reportPath ?? "its report"}`);
    } else if (cycle.outcome === "error") {
      reasons.push(`${label} failed: ${cycle.note ?? "unknown error"}`);
    }
  }
  if (state.groq && state.groq.stats.refused > 0) {
    reasons.push(
      `the Groq daily budget was reached ${state.groq.stats.refused} time(s); ` +
        "those failures were repaired without an Omega diagnosis",
    );
  }
  return reasons;
}

export function renderSessionReport(root: string, state: SessionState): string {
  const cycles = state.cycles;
  // A repair counts even when its check needs attention for another reason (say, the quality gate).
  const repaired = cycles.filter((cycle) => cycle.repairedFiles.length > 0);
  const reasons = sessionAttention(state);
  const finalCycle = [...cycles].reverse().find((cycle) => cycle.runId);
  const finalRun = loadRun(root, finalCycle?.runId);
  const headline = state.stuck
    ? `Stuck: ${state.stuck.reason}. The session stopped early.`
    : reasons.length > 0
      ? "Needs your attention."
      : `${cycles.length} checks completed; ${repaired.length} repair(s) made and verified; the code ended green.`;
  const repairNote = (cycle: CycleRecord) =>
    cycle.outcome === "repaired" ? "verified" : `check outcome: ${cycle.outcome ?? "unfinished"}`;

  const lines = [
    "# Nightshift morning report",
    "",
    `**${headline}**`,
    "",
    `- Session: ${state.id}`,
    `- Started: ${time(state.startedAt)}`,
    `- Finished: ${time(state.finishedAt)}`,
    `- Planned: ${duration(state.durationMs)}, a check every ${Math.round(state.intervalMs / 60_000)} min`,
    `- Checks run: ${cycles.length}`,
  ];
  if (state.model) lines.push(`- Omega model: ${state.model}`);
  if (state.logFile) lines.push(`- Log: ${state.logFile}`);
  if (state.recoveries > 0) lines.push(`- Recovered from ${state.recoveries} interruption(s)`);

  if (reasons.length > 0) {
    lines.push("", "## What needs your attention", "", ...reasons.map((reason) => `- ${reason}`));
  }

  lines.push("", "## Final state", "");
  if (finalRun) {
    const tests = testResult(finalRun, "verify") ?? testResult(finalRun, "baseline");
    lines.push(`Tests at ${time(finalCycle?.finishedAt)}: ${tests ? describeTests(tests).join("\n") : "not run"}`);
    const sonar = sonarResult(finalRun);
    lines.push("", "### Code quality (SonarQube Cloud)", "");
    if (sonar) lines.push(...describeSonar(sonar));
    else if (finalRun.steps.sonar?.status === "failed") lines.push(`Analysis failed: ${finalRun.steps.sonar.error}`);
    else lines.push(finalRun.steps.sonar?.note ? `Skipped: ${finalRun.steps.sonar.note}.` : "Not run.");
  } else {
    lines.push("No check finished.");
  }

  lines.push("", "## Repairs", "");
  if (repaired.length === 0) lines.push("None were needed.");
  for (const cycle of repaired) {
    const run = loadRun(root, cycle.runId);
    lines.push(
      `### Check ${cycle.index + 1} (${time(cycle.startedAt)})`,
      "",
      `- Failing: ${cycle.failing.join(", ") || "unknown"}`,
      `- Files changed by Tirion: ${cycle.repairedFiles.join(", ")} (${repairNote(cycle)})`,
      `- Report: ${cycle.reportPath ?? "missing"}`,
    );
    const analyze = run?.steps.analyze;
    if (analyze?.status === "done") {
      lines.push("", "Omega's diagnosis:", "", ...quote((analyze.result as AnalyzeStepResult).analysis));
    } else if (analyze?.note) {
      lines.push(`- Omega diagnosis skipped: ${analyze.note}`);
    }
    lines.push("");
  }

  if (state.groq) {
    const { limits, stats, last24h } = state.groq;
    lines.push(
      "",
      "## Groq usage",
      "",
      `- Limits enforced: ${limits.rpm} requests/min, ${limits.rpd} requests/day, ` +
        `${limits.tpm} tokens/min, ${limits.tpd} tokens/day`,
      `- This session: ${stats.requests} requests, ${stats.tokens} tokens`,
      `- Last 24 hours: ${last24h.requests} requests, ${last24h.tokens} tokens`,
      `- Throttled: ${stats.throttledWaits} wait(s), ${Math.round(stats.waitedMs / 1000)}s in total`,
      `- Rate-limit (429) responses: ${stats.rateLimitErrors}; refused for the daily budget: ${stats.refused}`,
    );
  }

  lines.push("", "## Checks", "", "| # | Started | Result | Notes |", "| --- | --- | --- | --- |");
  for (const cycle of cycles) {
    const notes = [
      cycle.final ? "final" : "",
      cycle.failing.length > 0 ? `failing: ${cycle.failing.join(", ")}` : "",
      cycle.repairedFiles.length > 0 ? `changed: ${cycle.repairedFiles.join(", ")}` : "",
      cycle.repairAttempted && cycle.repairedFiles.length === 0 ? "Tirion changed nothing" : "",
      cycle.sonarGate ? `SonarQube: ${cycle.sonarGate}` : "",
      cycle.note ?? "",
    ].filter(Boolean);
    lines.push(
      `| ${cycle.index + 1} | ${time(cycle.startedAt)} | ${cycle.outcome ?? "running"} | ${notes.join("; ").replaceAll("|", "\\|")} |`,
    );
  }

  if (state.recoveryLog.length > 0) {
    lines.push("", "## Recovery log", "", ...state.recoveryLog.map((entry) => `- ${entry}`));
  }
  return `${lines.join("\n")}\n`;
}

/** Writes reports/<session id>.md, and the same text to morning-report.md and latest.md. */
export function writeSessionReport(root: string, state: SessionState): string {
  const dir = paths(root).reports;
  mkdirSync(dir, { recursive: true });
  const text = renderSessionReport(root, state);
  const file = join(dir, `${state.id}.md`);
  writeFileSync(file, text);
  writeFileSync(join(dir, "morning-report.md"), text);
  writeFileSync(join(dir, "latest.md"), text);
  return file;
}
