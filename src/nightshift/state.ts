import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const STEP_NAMES = ["baseline", "analyze", "repair", "verify", "sonar"] as const;
export type StepName = (typeof STEP_NAMES)[number];
export type StepStatus = "pending" | "running" | "done" | "skipped" | "failed";

export type StepRecord = {
  status: StepStatus;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  /** Why the step was skipped, or what it noted. */
  note?: string;
  error?: string;
  /** Data saved before long work starts, so a resumed attempt can reuse it. */
  checkpoint?: unknown;
  result?: unknown;
};

export type RunOutcome = "green" | "repaired" | "needs_attention";

export type RunState = {
  version: 1;
  id: string;
  status: "running" | "completed";
  outcome?: RunOutcome;
  startedAt: string;
  finishedAt?: string;
  /** How many times this run was resumed after being interrupted. */
  recoveries: number;
  recoveryLog: string[];
  steps: Record<StepName, StepRecord>;
  reportPath?: string;
};

export type LockInfo = { pid: number; runId?: string; acquiredAt: string };

export function paths(root: string) {
  const dir = join(root, ".nightshift");
  return {
    dir,
    state: join(dir, "state.json"),
    lock: join(dir, "lock"),
    runs: join(dir, "runs"),
    reports: join(dir, "reports"),
    logs: join(dir, "logs"),
    sessions: join(dir, "sessions"),
    session: join(dir, "session.json"),
    sessionLock: join(dir, "session.lock"),
    groqUsage: join(dir, "groq-usage.json"),
  };
}

export function runId(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `run-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  );
}

export function newRunState(now: Date): RunState {
  const steps = Object.fromEntries(
    STEP_NAMES.map((name) => [name, { status: "pending", attempts: 0 }]),
  ) as Record<StepName, StepRecord>;
  return {
    version: 1,
    id: runId(now),
    status: "running",
    startedAt: now.toISOString(),
    recoveries: 0,
    recoveryLog: [],
    steps,
  };
}

/** Writes JSON through a temporary file and a rename, so a crash never leaves a half-written file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  // On Windows a rename can fail for a moment while another reader (an indexer, antivirus) holds
  // the target open: retry briefly before giving up.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 9 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

/** The current or most recent run. An unreadable state file is moved aside and treated as absent. */
export function loadState(root: string): RunState | undefined {
  const file = paths(root).state;
  if (!existsSync(file)) return undefined;
  try {
    const state = JSON.parse(readFileSync(file, "utf8")) as RunState;
    // Runs saved before a step was added get that step as pending.
    for (const name of STEP_NAMES) state.steps[name] ??= { status: "pending", attempts: 0 };
    return state;
  } catch {
    renameSync(file, `${file}.corrupt-${Date.now()}`);
    return undefined;
  }
}

export function saveState(root: string, state: RunState): void {
  writeJsonAtomic(paths(root).state, state);
}

export function archiveRun(root: string, state: RunState): void {
  writeJsonAtomic(join(paths(root).runs, `${state.id}.json`), state);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readLock(root: string, file: string = paths(root).lock): LockInfo | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as LockInfo;
  } catch {
    return { pid: -1, acquiredAt: "unknown" };
  }
}

export type LockResult =
  | { acquired: true; staleLock?: LockInfo }
  | { acquired: false; holder: LockInfo };

/**
 * Takes the run lock. A lock whose process is gone was left by a crash: it is removed and
 * reported as `staleLock`. A lock held by a live process means another run is active.
 */
export function acquireLock(
  root: string,
  now: Date,
  runIdHint?: string,
  file: string = paths(root).lock,
): LockResult {
  mkdirSync(dirname(file), { recursive: true });
  let staleLock: LockInfo | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, "wx");
      const info: LockInfo = { pid: process.pid, runId: runIdHint, acquiredAt: now.toISOString() };
      writeSync(fd, JSON.stringify(info));
      closeSync(fd);
      return { acquired: true, staleLock };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = readLock(root, file) ?? { pid: -1, acquiredAt: "unknown" };
      if (isProcessAlive(holder.pid)) return { acquired: false, holder };
      staleLock = holder;
      rmSync(file, { force: true });
    }
  }
  throw new Error(`Could not take the run lock at ${file}`);
}

export function releaseLock(root: string, file: string = paths(root).lock): void {
  rmSync(file, { force: true });
}
