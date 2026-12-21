import { setTimeout as delay } from "node:timers/promises";
import { runNightshift, type NightshiftDeps, type NightshiftResult } from "./pipeline.js";
import { loadState } from "./state.js";

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Wakes at least this often, so a machine that slept past the start time runs soon after waking. */
const MAX_SLEEP_MS = 60_000;

export const realSleep: Sleep = async (ms, signal) => {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // aborted
  }
};

export function parseTime(at: string): { hour: number; minute: number } {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(at.trim());
  if (!match) throw new Error(`Invalid time "${at}": use 24-hour HH:MM, for example 02:00`);
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** The next local time at `at` (HH:MM) strictly after `from`. */
export function nextRunAt(at: string, from: Date): Date {
  const { hour, minute } = parseTime(at);
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

async function waitUntil(target: Date, now: () => Date, sleep: Sleep, signal?: AbortSignal) {
  while (!signal?.aborted) {
    const remaining = target.getTime() - now().getTime();
    if (remaining <= 0) return;
    await sleep(Math.min(remaining, MAX_SLEEP_MS), signal);
  }
}

export type SchedulerOptions = {
  root: string;
  /** Daily start time, 24-hour HH:MM in local time. */
  at: string;
  deps: NightshiftDeps;
  /** Stop after the first scheduled run. */
  once?: boolean;
  sleep?: Sleep;
  signal?: AbortSignal;
  log?: (message: string) => void;
};

/**
 * Runs the nightly pipeline every day at `at`. On start it first resumes a run that a crash
 * left unfinished.
 */
export async function runScheduler(options: SchedulerOptions): Promise<NightshiftResult[]> {
  parseTime(options.at);
  const { root, deps, signal } = options;
  const sleep = options.sleep ?? realSleep;
  const log = options.log ?? (() => {});
  const results: NightshiftResult[] = [];

  const runOnce = async () => {
    try {
      const result = await runNightshift(root, deps, log);
      results.push(result);
      if (result.status === "busy") log(`Skipped: another run (pid ${result.holder.pid}) holds the lock.`);
      else log(`Run ${result.state.id} finished: ${result.state.outcome}. Report: ${result.reportPath}`);
    } catch (error) {
      log(`Run failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  if (loadState(root)?.status === "running") {
    log("Found an interrupted run; resuming it now.");
    await runOnce();
  }
  while (!signal?.aborted) {
    const next = nextRunAt(options.at, deps.now());
    log(`Next run at ${next.toLocaleString()}.`);
    await waitUntil(next, deps.now, sleep, signal);
    if (signal?.aborted) break;
    await runOnce();
    if (options.once) break;
  }
  return results;
}
