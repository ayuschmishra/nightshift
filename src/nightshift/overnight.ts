import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildRepairPrompt, runTirionHeadless, trackedTirion, type TirionRun } from "../agent/repair-agent.js";
import type { SonarSnapshot } from "./cycle-report.js";
import type { ModelPool } from "./groq-fallback.js";
import { budgeted, preflight } from "./night-budget.js";
import { writeNightReport, type Bug, type Night } from "./night-report.js";
import { withTimeout, type NightshiftDeps } from "./pipeline.js";
import { summarizeTests } from "./report.js";
import { Seeder, type Seed } from "./seeder.js";
import { acquireLock, isProcessAlive, paths, releaseLock, runId, writeJsonAtomic } from "./state.js";
import { sonarBranchNote, type Target } from "./target.js";

const minute = 60_000;
/** Exit code of a test run stopped by its timeout. */
const timedOut = 124;
const checkTries = 3;
/** How far past the requested wait the clock may move before it is logged as possible sleep. */
const sleepGap = 5 * minute;
type Repository = Pick<Seeder, "git" | "head" | "clean" | "prepare" | "publish" | "diff">;
export type Options = {
  repository?: Repository;
  root: string;
  target: Target;
  rehearsal: boolean;
  model: string;
  pool?: ModelPool;
  deps: NightshiftDeps;
  scan: () => Promise<SonarSnapshot>;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  checkpoint?: (s: Night) => void;
};

const temporary = /at capacity|overload|network (?:error|failure|unreachable|request failed)|networkerror|fetch failed|socket hang up|connection (?:reset|refused|lost|closed|timed out|error)|stream (?:disconnected|interrupted)|error sending request|\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ETIMEDOUT|502|503|504)\b/i;

function transientDelay(text: string, previous = 0) {
  const hint = /retry[- ]after:?\s*(\d{1,9})\s*(ms|milliseconds?)?/i.exec(text);
  const requested = Number(hint?.[1] ?? 0) * (hint?.[2] ? 1 : 1000);
  return Math.max(requested, minute, Math.min(15 * minute, previous * 2));
}

export function quotaReset(run: TirionRun, now: number) {
  const text = `${run.stderr}\n${run.answer}`;
  if (!/quota (?:exceeded|exhausted)|insufficient_quota|usage.limit|rate.limit|\b429\b|out of credits|hit your .*limit/i.test(text)) return;
  const iso = /\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/.exec(text);
  const epoch = /resets?[_ ]at["': =]+(\d{10,13})/i.exec(text);
  const relative = /(?:again in|resets? in|retry-after:?)\s*(?:(\d+)\s*h(?:ours?)?\s*)?(?:(\d+)\s*m(?:inutes?)?\s*)?(\d+(?:\.\d+)?)?/i.exec(text);
  const delay = Number(relative?.[1] ?? 0) * 3600 + Number(relative?.[2] ?? 0) * 60 + Number(relative?.[3] ?? 0);
  if (epoch) return Math.max(now + 1000, Number(epoch[1]) * (epoch[1].length === 10 ? 1000 : 1));
  if (iso && Date.parse(iso[0]) > now) return Date.parse(iso[0]);
  return now + (delay || 900) * 1000;
}

function start(o: Options, repo: Repository, now: number): Night {
  const { base, seeds } = JSON.parse(readFileSync(join(o.root, "runs/overnight-manifest.json"), "utf8")) as {base:string; seeds:Seed[]};
  repo.clean(base);
  if (seeds.length !== 10 || new Set(seeds.map(s => s.sha)).size !== 10) throw new Error("Need eight seeds and two reserves");
  const count = o.rehearsal ? 2 : 8;
  if (o.pool) preflight(o.pool, count);
  const bugs = seeds.slice(0, count).map((seed, i): Bug => ({
    seed, due: now + i * (o.rehearsal ? 20 : 55) * minute, stage: "pending", calls: 0, loops: 0,
    unchanged: 0, diff: "", usage: {}, resets: [], verdict: "not-fixed",
  }));
  return {
    id: `overnight-${runId(new Date(now))}`, target: o.target.root, model: o.model, rehearsal: o.rehearsal,
    start: now, until: now + (o.rehearsal ? 45 : 420) * minute, restarts: 0, bugs, base, head: base,
    checks: [], needsHuman: [], branchNote: sonarBranchNote(o.target),
  };
}

class Runner {
  constructor(readonly o: Options, readonly repo: Repository, readonly s: Night, readonly file: string, readonly dir: string) {}
  now = () => this.o.deps.now().getTime();
  save = () => {
    writeJsonAtomic(this.file, this.s);
    this.o.checkpoint?.(this.s);
  };
  log(message: string) {
    appendFileSync(join(this.dir, "live.log"), `${new Date(this.now()).toISOString()} ${message}\n`);
    this.o.log?.(message);
  }
  /** Runs the tests once and records the result. */
  runCheck(label: string) {
    const head = this.repo.head();
    if (head !== this.s.head) throw new Error("Unexpected target HEAD");
    const result = this.o.deps.runTests(this.s.target);
    const { pass, failing } = summarizeTests(result.output);
    const summary = result.passed ? `${pass ?? "?"} passed` : `exit ${result.exitCode}: ${failing.join("; ") || result.output.slice(-200)}`;
    this.log(`${label} ${head}: ${summary}`);
    this.s.checks.push({ at: this.now(), head, result: `${label}: ${summary}` });
    if (result.passed && pass !== this.s.bugs[0].seed.pass) throw new Error("Incomplete test run");
    return result;
  }
  /** A timed-out run says nothing about the code, so it is rerun and never returned as a failure. */
  check(label: string) {
    for (let attempt = 1; ; attempt++) {
      const result = this.runCheck(label);
      if (result.exitCode !== timedOut) return result;
      if (attempt === checkTries) {
        this.save();
        throw new Error(`${label} test check timed out ${checkTries} times; state saved, run the same command again to resume`);
      }
      this.log(`${label} test check timed out (try ${attempt}/${checkTries}); rerunning`);
    }
  }
  noteGap(before: number, expected: number) {
    const gap = this.now() - before;
    if (gap - expected <= sleepGap) return;
    this.log(`possible sleep: clock jumped ${(gap / minute).toFixed(1)} min during a ${(expected / minute).toFixed(1)} min wait`);
    (this.s.sleeps ??= []).push({ at: before, gap, expected });
  }
  async wait(until: number, label = "idle") {
    while (this.now() < until) {
      const before = this.now();
      const delay = Math.min(5 * minute, until - before);
      await (this.o.sleep ?? sleep)(delay);
      this.noteGap(before, delay);
      if (this.now() >= until) break;
      const result = this.check(label);
      this.save();
      if (label === "idle" && !result.passed) this.recheckIdle();
    }
  }
  recheckIdle() {
    this.log("Idle check failed; rerunning it once");
    const result = this.check("idle rerun");
    this.save();
    if (!result.passed) throw new Error("Unexpected idle failure, confirmed by a rerun; state saved, refusing to stack a seed");
  }
  prepare(b: Bug, stage: "landing" | "commit" | "rollback") {
    const index = join(this.dir, `index-${process.pid}`);
    const action = stage === "landing" ? b.seed : stage === "commit" ? "fix" : { restore: b.parent! };
    const label = { landing: "Update library implementation", commit: "Fix failing tests", rollback: "Restore previous implementation" };
    b.tx = this.repo.prepare(this.s.head, index, `${label[stage]} (${this.s.bugs.indexOf(b) + 1})`, action);
    b.stage = stage;
  }
  async diagnose(b: Bug) {
    const analyze = this.o.deps.analyze;
    const pool = this.o.pool;
    if (analyze && pool) {
      try {
        const result = await budgeted(pool, b.usage, this.save, () =>
          withTimeout(analyze(this.s.target, b.failure!), 6 * minute, "Omega"));
        b.diagnosis = typeof result === "string" ? { analysis: result, model: pool.lastModel } : result;
      } catch (error) {
        b.note = String(error);
        this.log(`Diagnosis unavailable: ${b.note}`);
      }
    } else b.note = "Diagnosis disabled";
    b.stage = "repair";
  }

  async repair(b: Bug) {
    if (b.retryAt) {
      await this.wait(b.retryAt, b.retries?.at(-1) === b.retryAt ? "service wait" : "quota wait");
      delete b.retryAt;
    }
    b.previous = this.repo.diff(this.s.head);
    b.calls++;
    // If killed during editing, inspect and test the worktree before ever asking again.
    b.stage = "verify";
    this.save();
    const prompt = buildRepairPrompt(b.failure!, b.diagnosis?.analysis, this.o.deps.repairRules)
      + "\nStay in this working directory. Do not consult git history, diffs, other repositories or external sources.";
    const file = join(this.dir, `repair-${this.s.bugs.indexOf(b) + 1}-${b.calls}.log`);
    const run = this.o.deps.runTirion;
    let result: TirionRun;
    try {
      result = run === runTirionHeadless
        ? await trackedTirion(this.s.target, prompt, file, pid => { b.child = { pid, file }; this.save(); })
        : run({ root: this.s.target, prompt });
    } catch (error) {
      if (b.child || !temporary.test(String(error))) throw error;
      result = { exitCode: 1, stderr: String(error), answer: "" };
    }
    this.recordRepair(b, result);
  }

  recordRepair(b: Bug, result: TirionRun) {
    delete b.child;
    const text = `${result.stderr}\n${result.answer}`;
    const reset = quotaReset(result, this.now());
    if (reset) {
      b.retryAt = reset;
      b.resets.push(reset);
      this.log(`Tirion quota wait until ${new Date(reset).toISOString()}`);
    } else if (result.exitCode !== 0 && temporary.test(text)) {
      const streak = b.transientStreak ?? 0;
      b.backoffMs = transientDelay(text, b.backoffMs);
      b.retryAt = this.now() + b.backoffMs;
      b.transientStreak = streak + 1;
      (b.retries ??= []).push(b.retryAt);
      this.log(`Temporary Tirion failure; retry ${b.transientStreak} at ${new Date(b.retryAt).toISOString()}`);
    } else {
      b.transientStreak = 0;
      delete b.backoffMs;
      b.repaired = this.now();
      this.log(`Tirion exit ${result.exitCode}`);
    }
  }

  abandon(b: Bug, reason: string) {
    b.reason = reason;
    this.prepare(b, "rollback");
  }

  async verify(b: Bug) {
    if (b.child) {
      this.log(`Recovering Tirion process ${b.child.pid}`);
      while (isProcessAlive(b.child.pid)) await sleep(1000);
      this.recordRepair(b, { exitCode: 1, answer: readFileSync(b.child.file, "utf8"), stderr: "" });
      this.save();
    }
    b.diff = this.repo.diff(this.s.head);
    const result = this.check("verify");
    if (this.repo.diff(this.s.head) !== b.diff) throw new Error("Source changed during verification");
    if (result.passed && b.diff) {
      b.verified = this.now();
      b.repaired ??= b.verified;
      this.prepare(b, "commit");
      return;
    }
    if (!result.passed) b.failure = result;
    b.stage = "repair";
    if (b.retryAt) return;
    b.loops++;
    b.unchanged = b.diff === b.previous ? b.unchanged + 1 : 0;
    if (b.loops >= 3) this.abandon(b, b.unchanged >= 3 ? "stuck: three unchanged attempts" : "repair attempt cap");
  }

  detect(b: Bug) {
    const failure = this.check("detect");
    const { failing } = summarizeTests(failure.output);
    b.detected = this.now();
    if (failure.passed || !b.seed.failing.some(name => failing.includes(name))) {
      return this.abandon(b, "expected failure not reproduced");
    }
    b.failure = failure;
    b.stage = "diagnose";
  }

  async step(b: Bug) {
    switch (b.stage) {
      case "pending":
        await this.wait(b.due);
        b.parent = this.s.head;
        this.prepare(b, "landing");
        break;
      case "landing": case "commit": case "rollback": this.publish(b); break;
      case "detect": this.detect(b); break;
      case "diagnose": await this.diagnose(b); break;
      case "repair": await this.repair(b); break;
      case "verify": await this.verify(b); break;
    }
    this.save();
    this.log(`Bug ${this.s.bugs.indexOf(b) + 1}: ${b.stage} at ${this.s.head}`);
  }

  async run() {
    const s = this.s;
    if (!s.checks.length) {
      if (!this.check("baseline").passed) throw new Error("Baseline failed");
      this.save();
    }
    let streak = 0;
    for (const bug of s.bugs) {
      if (streak === 3) break;
      while (bug.stage !== "fixed" && bug.stage !== "failed") await this.step(bug);
      streak = bug.stage === "failed" ? streak + 1 : 0;
    }
    await this.wait(s.until);
    this.repo.clean(s.head);
    if (!s.sonar) {
      if (!this.check("final").passed) s.needsHuman.push("Final tests failed");
      s.sonar = await this.o.scan().catch((error): SonarSnapshot => ({ status: "failed", reason: String(error) }));
      if (s.sonar.status !== "ok" || s.sonar.qualityGate !== "OK") s.needsHuman.push("Check ky SonarQube result");
      this.save();
    }
    if (streak === 3) s.needsHuman.push("Stopped seeding after three consecutive failures");
    s.commits = this.repo.git("log", "--oneline", `${s.base}..${s.head}`);
    s.finished = this.now();
    writeNightReport(this.dir, s);
    this.save();
    this.log(`Report: ${join(this.dir, "report.md")}`);
    return s;
  }

  publish(b: Bug) {
    this.repo.publish(b.tx!);
    this.s.head = b.tx!.commit;
    delete b.tx;
    if (b.stage === "landing") {
      b.landing = this.s.head;
      b.landed = this.now();
      b.stage = "detect";
    } else if (b.stage === "commit") {
      b.fix = this.s.head;
      b.stage = "fixed";
      b.verdict = this.repo.git("rev-parse", `${b.fix}^{tree}`) === this.repo.git("rev-parse", `${b.parent}^{tree}`) ? "match" : "different-but-passing";
    } else {
      b.stage = "failed";
      this.s.needsHuman.push(`${b.seed.sha}: ${b.reason}`);
    }
  }
}

export async function overnight(o: Options): Promise<Night> {
  const files = paths(o.root);
  const owned: string[] = [];
  try {
    for (const file of [files.sessionLock, files.lock]) {
      const lock = acquireLock(o.root, o.deps.now(), "overnight", file);
      if (!lock.acquired) throw new Error(`Busy: pid ${lock.holder.pid}`);
      owned.push(file);
    }
    if (o.model !== "none" && !o.pool) throw new Error("Overnight requires Groq or --model none");
    const repo = o.repository ?? new Seeder(o.target, o.root);
    const file = join(files.dir, "overnight.json");
    const old: Night | undefined = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    const state = old && !old.finished ? old : start(o, repo, o.deps.now().getTime());
    if (state.target !== o.target.root || state.rehearsal !== o.rehearsal || state.model !== o.model) {
      throw new Error("Resume the unfinished overnight run with its original mode, target and model");
    }
    if (state === old) state.restarts++;
    const dir = join(o.root, "runs", state.id);
    mkdirSync(dir, { recursive: true });
    const runner = new Runner(o, repo, state, file, dir);
    runner.save();
    runner.log(`${state.id}: restart count ${state.restarts}`);
    return await runner.run();
  } finally {
    for (const file of owned) releaseLock(o.root, file);
  }
}
