import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestRunResult } from "../agent/suite-runner.js";
import { localTimestamp } from "./logger.js";
import { summarizeTests } from "./report.js";

/** One reverted fix, as recorded in runs/target-manifest.json. */
export type ManifestBug = {
  sha: string;
  message: string;
  filesChanged: string[];
  filesReverted: string[];
  failingTests: { file: string; title: string }[];
  /** `git show` of the original fix, limited to filesReverted. */
  originalDiff?: string;
  /** SHA-256 of each reverted file as fixed upstream (LF line endings). */
  fixedContentSha256?: Record<string, string>;
};

export type Manifest = { repo: string; branch: string; base: { sha: string }; reverted: ManifestBug[] };

export type LoopRecord = {
  /** 1-based. */
  index: number;
  runId?: string;
  startedAt: string;
  finishedAt: string;
  outcome: string;
  /** Failing test names when the loop started. */
  failingBefore: string[];
  /** Failing test names after the loop's repair (or at its start when no repair ran). */
  failingAfter: string[];
  tirionRan: boolean;
  tirionExitCode?: number;
  changedFiles: string[];
  omegaModel?: string;
  /** Why the diagnosis was skipped, when it was. */
  omegaNote?: string;
  error?: string;
};

export type SonarSnapshot =
  | { status: "ok"; qualityGate: string; bugs?: string; codeSmells?: string; vulnerabilities?: string; dashboardUrl?: string }
  | { status: "skipped" | "failed"; reason: string };

/** The report's view of a SonarQube analysis. */
export function toSonarSnapshot(result: {
  qualityGate: string;
  measures: Record<string, string>;
  dashboardUrl: string;
}): SonarSnapshot {
  return {
    status: "ok",
    qualityGate: result.qualityGate,
    bugs: result.measures.bugs,
    codeSmells: result.measures.code_smells,
    vulnerabilities: result.measures.vulnerabilities,
    dashboardUrl: result.dashboardUrl,
  };
}

export type GroqModelUsage = { model: string; requests: number; tokens: number; refused: number };

export type CycleEnd = "done" | "stuck" | "time_cap" | "error";

/** Everything the run collected; the report is built from this alone. */
export type CycleRecord = {
  startedAt: string;
  finishedAt: string;
  endedBy: CycleEnd;
  timeCapMinutes: number;
  target: { root: string; branch?: string };
  manifest: Manifest;
  loops: LoopRecord[];
  testsBefore?: TestRunResult;
  testsAfter?: TestRunResult;
  sonarBefore?: SonarSnapshot;
  sonarAfter?: SonarSnapshot;
  /** A caveat shown under the SonarQube results, e.g. which SonarQube branch holds the target's code. */
  sonarNote?: string;
  groq: GroqModelUsage[];
  /** Content of each reverted file before the first loop and after the last, by path. */
  filesBefore: Record<string, string | undefined>;
  filesAfter: Record<string, string | undefined>;
};

export type Verdict = "match" | "different-but-passing" | "not-fixed";

export type BugResult = {
  sha: string;
  message: string;
  fixed: boolean;
  /** The loop after which none of its tests failed any more. */
  fixedInLoop?: number;
  verdict: Verdict;
  stillFailing: string[];
  tirionDiff: string;
  originalDiff: string;
};

export type CycleReport = {
  startedAt: string;
  finishedAt: string;
  durationMinutes: number;
  endedBy: CycleEnd;
  totalLoops: number;
  target: { root: string; branch?: string };
  bugs: BugResult[];
  tests: { before?: TestCounts; after?: TestCounts };
  sonar: { before?: SonarSnapshot; after?: SonarSnapshot; note?: string };
  groq: { models: GroqModelUsage[]; totalRequests: number; totalTokens: number; diagnosedBy: string[] };
  tirion: { calls: number; failedCalls: number; loopsWithNoChange: number };
  loops: LoopRecord[];
  needsHuman: string[];
};

export type TestCounts = { passed: boolean; exitCode: number; tests?: number; pass?: number; fail?: number; failing: string[] };

const lf = (text: string) => text.replace(/\r\n/g, "\n");
const sha256 = (text: string) => createHash("sha256").update(lf(text)).digest("hex");

/** True when an output test name is the manifest's title: ava prefixes "<file> › " in a full run. */
export function sameTest(name: string, title: string): boolean {
  return name === title || name.endsWith(` › ${title}`);
}

/** A unified diff of two texts, three lines of context, with no git involved. */
export function unifiedDiff(path: string, before: string | undefined, after: string | undefined): string {
  const toLines = (text?: string) => {
    if (text === undefined) return [];
    const lines = lf(text).split("\n");
    if (lines.at(-1) === "") lines.pop(); // the final newline ends a line; it is not one
    return lines;
  };
  const a = toLines(before);
  const b = toLines(after);
  if (a.join("\n") === b.join("\n")) return "";
  // Longest common subsequence, filled from the end so the walk below goes forward.
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  type Op = { kind: " " | "-" | "+"; text: string; aLine: number; bLine: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ kind: " ", text: a[i], aLine: i++, bLine: j++ });
    } else if (i < a.length && (j === b.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      // Deletions before additions, as git prints them.
      ops.push({ kind: "-", text: a[i], aLine: i++, bLine: j });
    } else {
      ops.push({ kind: "+", text: b[j], aLine: i, bLine: j++ });
    }
  }
  const context = 3;
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].kind === " ") {
      k++;
      continue;
    }
    let start = Math.max(0, k - context);
    let end = k;
    // Extend the hunk while the next change is within 2 * context lines.
    for (;;) {
      while (end < ops.length && ops[end].kind !== " ") end++;
      let next = end;
      while (next < ops.length && ops[next].kind === " " && next - end < 2 * context) next++;
      if (next < ops.length && ops[next].kind !== " ") end = next;
      else break;
    }
    const stop = Math.min(ops.length, end + context);
    const hunk = ops.slice(start, stop);
    const aCount = hunk.filter((op) => op.kind !== "+").length;
    const bCount = hunk.filter((op) => op.kind !== "-").length;
    lines.push(`@@ -${hunk[0].aLine + 1},${aCount} +${hunk[0].bLine + 1},${bCount} @@`);
    for (const op of hunk) lines.push(`${op.kind}${op.text}`);
    k = stop;
    start = stop;
  }
  return `${lines.join("\n")}\n`;
}

function counts(result?: TestRunResult): TestCounts | undefined {
  if (!result) return undefined;
  const summary = summarizeTests(result.output);
  return { passed: result.passed, exitCode: result.exitCode, ...summary };
}

function judgeBug(bug: ManifestBug, record: CycleRecord, finalFailing: string[] | undefined): BugResult {
  const testsOf = (names: string[]) => names.filter((name) => bug.failingTests.some((t) => sameTest(name, t.title)));
  const stillFailing = finalFailing === undefined ? bug.failingTests.map((t) => t.title) : testsOf(finalFailing);
  const fixed = finalFailing !== undefined && stillFailing.length === 0;
  const fixedInLoop = fixed
    ? record.loops.find((loop) => loop.tirionRan && testsOf(loop.failingAfter).length === 0)?.index
    : undefined;
  const tirionDiff = bug.filesReverted
    .map((file) => unifiedDiff(file, record.filesBefore[file], record.filesAfter[file]))
    .join("");
  const matches =
    bug.fixedContentSha256 !== undefined &&
    bug.filesReverted.every((file) => {
      const after = record.filesAfter[file];
      return after !== undefined && sha256(after) === bug.fixedContentSha256?.[file];
    });
  return {
    sha: bug.sha,
    message: bug.message,
    fixed,
    fixedInLoop,
    verdict: !fixed ? "not-fixed" : matches ? "match" : "different-but-passing",
    stillFailing,
    tirionDiff,
    originalDiff: bug.originalDiff ?? "",
  };
}

/** Turns a finished run into the morning report's data. */
export function buildCycleReport(record: CycleRecord): CycleReport {
  const after = record.testsAfter;
  const finalFailing = after ? (after.passed ? [] : summarizeTests(after.output).failing) : undefined;
  const bugs = record.manifest.reverted.map((bug) => judgeBug(bug, record, finalFailing));
  const tirionLoops = record.loops.filter((loop) => loop.tirionRan);
  const groqTotal = (key: "requests" | "tokens") => record.groq.reduce((sum, model) => sum + model[key], 0);

  const needsHuman: string[] = [];
  for (const bug of bugs.filter((b) => !b.fixed)) {
    needsHuman.push(
      `${bug.sha.slice(0, 7)} "${bug.message}" is not fixed` +
        (bug.stillFailing.length > 0 ? `; still failing: ${bug.stillFailing.join("; ")}` : ""),
    );
  }
  const unexpected = (finalFailing ?? []).filter(
    (name) => !record.manifest.reverted.some((bug) => bug.failingTests.some((t) => sameTest(name, t.title))),
  );
  if (unexpected.length > 0) needsHuman.push(`tests failing that the manifest does not list: ${unexpected.join("; ")}`);
  if (!after) needsHuman.push("no test run finished, so nothing could be confirmed");
  if (record.endedBy === "stuck") needsHuman.push("the run stopped as stuck: Tirion changed no files in 3 loops in a row");
  if (record.endedBy === "time_cap") needsHuman.push(`the run hit its ${record.timeCapMinutes}-minute cap before every bug was fixed`);
  if (record.endedBy === "error") needsHuman.push("the run stopped on an error; see the loops below");
  for (const loop of record.loops) {
    if (loop.error) needsHuman.push(`loop ${loop.index} failed: ${loop.error}`);
    if (loop.tirionRan && loop.tirionExitCode !== 0) needsHuman.push(`loop ${loop.index}: Tirion exited with code ${loop.tirionExitCode}`);
  }
  if (record.sonarAfter?.status === "ok" && record.sonarAfter.qualityGate === "ERROR") {
    needsHuman.push("SonarQube quality gate for ky failed after the run");
  } else if (record.sonarAfter?.status === "failed") {
    needsHuman.push(`SonarQube scan of ky after the run failed: ${record.sonarAfter.reason}`);
  }

  return {
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMinutes: Math.round((Date.parse(record.finishedAt) - Date.parse(record.startedAt)) / 6000) / 10,
    endedBy: record.endedBy,
    totalLoops: record.loops.length,
    target: record.target,
    bugs,
    tests: { before: counts(record.testsBefore), after: counts(after) },
    sonar: { before: record.sonarBefore, after: record.sonarAfter, note: record.sonarNote },
    groq: {
      models: record.groq,
      totalRequests: groqTotal("requests"),
      totalTokens: groqTotal("tokens"),
      diagnosedBy: record.loops.map((loop) => loop.omegaModel ?? `none (${loop.omegaNote ?? "not run"})`),
    },
    tirion: {
      calls: tirionLoops.length,
      failedCalls: tirionLoops.filter((loop) => loop.tirionExitCode !== 0).length,
      loopsWithNoChange: tirionLoops.filter((loop) => loop.changedFiles.length === 0).length,
    },
    loops: record.loops,
    needsHuman,
  };
}

const END_LABELS: Record<CycleEnd, string> = {
  done: "done: every test passes",
  stuck: "stuck: Tirion changed nothing in 3 loops in a row",
  time_cap: "hit the time cap",
  error: "stopped on an error",
};

function describeCounts(label: string, c?: TestCounts): string {
  if (!c) return `- ${label}: not run`;
  const parts = [c.passed ? "passed" : `failed (exit ${c.exitCode})`];
  if (c.tests !== undefined) parts.push(`${c.tests} tests`);
  if (c.pass !== undefined) parts.push(`${c.pass} passed`);
  if (c.fail !== undefined) parts.push(`${c.fail} failed`);
  return `- ${label}: ${parts.join(", ")}`;
}

function describeSonar(label: string, s?: SonarSnapshot): string {
  if (!s) return `| ${label} | not run | | |`;
  if (s.status !== "ok") return `| ${label} | ${s.status}: ${s.reason.replaceAll("|", "\\|")} | | |`;
  return `| ${label} | ${s.qualityGate} | ${s.bugs ?? "?"} | ${s.codeSmells ?? "?"} |`;
}

const fence = (text: string) => ["```diff", text.trimEnd() || "(no change)", "```"];

export function renderCycleReport(report: CycleReport): string {
  const time = (iso: string) => localTimestamp(new Date(iso));
  const fixedCount = report.bugs.filter((bug) => bug.fixed).length;
  const lines = [
    "# Nightshift morning report",
    "",
    `**${fixedCount} of ${report.bugs.length} bugs fixed; run ${END_LABELS[report.endedBy]}.**`,
    "",
    `- Target: ${report.target.root}${report.target.branch ? ` (branch ${report.target.branch})` : ""}`,
    `- Started: ${time(report.startedAt)}`,
    `- Finished: ${time(report.finishedAt)} (${report.durationMinutes} min)`,
    `- Loops: ${report.totalLoops}`,
    `- Ended: ${END_LABELS[report.endedBy]}`,
    "",
    "## Needs a human",
    "",
    ...(report.needsHuman.length > 0 ? report.needsHuman.map((item) => `- ${item}`) : ["Nothing."]),
    "",
    "## Bugs",
    "",
    "| Bug | Fixed | Loops taken | Verdict |",
    "| --- | --- | --- | --- |",
    ...report.bugs.map(
      (bug) =>
        `| ${bug.sha.slice(0, 7)} ${bug.message.replaceAll("|", "\\|")} | ${bug.fixed ? "yes" : "no"} | ${bug.fixedInLoop ?? "-"} | ${bug.verdict} |`,
    ),
  ];
  for (const bug of report.bugs) {
    lines.push("", `### ${bug.sha.slice(0, 7)} ${bug.message}`, "", `Verdict: **${bug.verdict}**`);
    if (bug.stillFailing.length > 0) lines.push("", "Still failing:", ...bug.stillFailing.map((t) => `- ${t}`));
    lines.push("", "Tirion's diff:", "", ...fence(bug.tirionDiff), "", "Original fix:", "", ...fence(bug.originalDiff));
  }
  lines.push(
    "",
    "## Tests",
    "",
    describeCounts("Before", report.tests.before),
    describeCounts("After", report.tests.after),
    "",
    "## SonarQube (ky)",
    "",
    "| When | Gate | Bugs | Code smells |",
    "| --- | --- | --- | --- |",
    describeSonar("Before", report.sonar.before),
    describeSonar("After", report.sonar.after),
    ...(report.sonar.note ? ["", `Note: ${report.sonar.note}`] : []),
    "",
    "## Models and calls",
    "",
    `- Groq: ${report.groq.totalRequests} requests, ${report.groq.totalTokens} tokens`,
    ...report.groq.models.map(
      (m) => `  - ${m.model}: ${m.requests} requests, ${m.tokens} tokens${m.refused > 0 ? `, refused ${m.refused} time(s) for its daily budget` : ""}`,
    ),
    `- Tirion: ${report.tirion.calls} call(s), ${report.tirion.failedCalls} failed, ${report.tirion.loopsWithNoChange} changed nothing`,
    "",
    "## Loops",
    "",
    "| # | Started | Outcome | Omega model | Tirion | Changed | Failing after |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...report.loops.map((loop, n) => {
      const tirion = loop.tirionRan ? `exit ${loop.tirionExitCode}` : "not run";
      const cells = [
        loop.index,
        time(loop.startedAt),
        loop.error ? `error: ${loop.error}` : loop.outcome,
        report.groq.diagnosedBy[n],
        tirion,
        loop.changedFiles.join(", ") || "-",
        loop.failingAfter.length,
      ];
      return `| ${cells.map((cell) => String(cell).replaceAll("|", "\\|")).join(" | ")} |`;
    }),
  );
  return `${lines.join("\n")}\n`;
}

/** "2026-12-22T01-15-30" from a local time, safe as a folder name. */
export function runFolderName(date: Date): string {
  return localTimestamp(date).slice(0, 19).replace(" ", "T").replaceAll(":", "-");
}

/** Writes runs/<timestamp>/report.md and report.json; returns the folder. */
export function writeCycleReport(nightshiftRoot: string, report: CycleReport): string {
  const dir = join(nightshiftRoot, "runs", runFolderName(new Date(report.startedAt)));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "report.md"), renderCycleReport(report));
  writeFileSync(join(dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  return dir;
}
