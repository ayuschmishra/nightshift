import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestRunResult } from "../agent/suite-runner.js";
import type { SonarSnapshot, Verdict } from "./cycle-report.js";
import type { AnalyzeStepResult } from "./outcome.js";
import type { Seed, Transition } from "./seeder.js";
import { writeJsonAtomic } from "./state.js";

export type Bug = {
  seed: Seed;
  due: number;
  stage: "pending" | "landing" | "detect" | "diagnose" | "repair" | "verify" | "commit" | "rollback" | "fixed" | "failed";
  tx?: Transition;
  parent?: string;
  landed?: number;
  landing?: string;
  detected?: number;
  repaired?: number;
  verified?: number;
  fix?: string;
  failure?: TestRunResult;
  diagnosis?: AnalyzeStepResult;
  note?: string;
  reason?: string;
  diff: string;
  verdict: Verdict;
  calls: number;
  loops: number;
  unchanged: number;
  previous?: string;
  retryAt?: number;
  transientStreak?: number;
  backoffMs?: number;
  retries?: number[];
  child?: { pid: number; file: string };
  resets: number[];
  usage: Record<string, { requests: number; tokens: number }>;
};

export type Night = {
  id: string;
  rehearsal: boolean;
  target: string;
  model: string;
  base: string;
  head: string;
  start: number;
  until: number;
  finished?: number;
  restarts: number;
  bugs: Bug[];
  checks: { at: number; head: string; result: string }[];
  /** Waits where the clock jumped far past the requested sleep, likely because the machine slept. */
  sleeps?: { at: number; gap: number; expected: number }[];
  sonar?: SonarSnapshot;
  branchNote?: string;
  commits?: string;
  needsHuman: string[];
};

const stamp = (n?: number) => n === undefined ? "—" : new Date(n).toISOString();
const minutes = (ms: number) => `${(ms / 60000).toFixed(1)} min`;
const usage = (b: Bug) => Object.entries(b.usage).map(([model, u]) => `${model}: ${u.requests} requests, ${u.tokens} tokens`).join("; ") || "none";

function section(b: Bug) {
  const elapsed = b.verified === undefined || b.landed === undefined ? "not fixed" : `${((b.verified - b.landed) / 60000).toFixed(2)} min`;
  return [
    `## ${b.seed.sha.slice(0, 7)} ${b.seed.message}`, "",
    `**${b.verdict}** (${b.stage}); landing to verified fix: ${elapsed}. ${b.reason ?? ""}`,
    `- Landed ${stamp(b.landed)} ${b.landing ?? ""}; detected ${stamp(b.detected)}`,
    `- Repaired ${stamp(b.repaired)}; verified ${stamp(b.verified)} ${b.fix ?? ""}`,
    `- Tirion: ${b.calls} calls, ${b.loops} loops; quota waits until: ${b.resets.map(stamp).join(", ") || "none"}`,
    `- Temporary service failures, retry deadlines: ${b.retries?.map(stamp).join(", ") || "none"}`,
    `- Groq: ${usage(b)}`, "",
    `Omega (${b.diagnosis?.model ?? "none"}):`, "", b.diagnosis?.analysis ?? b.note ?? "Not run", "",
    "Tirion's diff:", "```diff", b.diff || "(none)", "```", "",
    "Upstream fix:", "```diff", b.seed.originalDiff, "```", "",
  ];
}

export function writeNightReport(dir: string, state: Night) {
  const count = state.bugs.filter(b => b.landing).length;
  const lines = [
    "# Nightshift morning report", "",
    `We seeded ${count} bugs on purpose from ky's history, undoing real source fixes. These were not wild discoveries. Neither agent was given the manifest or upstream diffs.`, "",
    `${state.target} | ${stamp(state.start)} – ${stamp(state.finished)} | ${state.restarts} restarts`, "",
    "## Needs a human", ...(state.needsHuman.length ? state.needsHuman : ["Nothing."]), "",
    ...state.bugs.flatMap(section), "## Test checks (first to last)",
    ...state.checks.map(c => `- ${stamp(c.at)} ${c.head.slice(0, 8)}: ${c.result}`), "",
    "## Possible sleep",
    ...(state.sleeps?.length
      ? state.sleeps.map(g => `- ${stamp(g.at)}: clock jumped ${minutes(g.gap)} during a ${minutes(g.expected)} wait`)
      : ["None detected."]), "",
    "## SonarQube (ky)", JSON.stringify(state.sonar), state.branchNote ?? "", "",
    "## Local commits", "```", state.commits, "```", "",
  ];
  writeFileSync(join(dir, "report.md"), lines.join("\n"));
  writeJsonAtomic(join(dir, "report.json"), state);
}
