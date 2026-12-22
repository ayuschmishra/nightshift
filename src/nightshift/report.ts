import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TestRunResult } from "../agent/suite-runner.js";
import {
  attentionReasons,
  describeCondition,
  sonarResult,
  testResult,
  type AnalyzeStepResult,
  type RepairStepResult,
} from "./outcome.js";
import type { SonarResult } from "./sonar.js";
import { STEP_NAMES, paths, type RunState } from "./state.js";

export type TestSummary = { tests?: number; pass?: number; fail?: number; failing: string[] };

const AVA_FAILURE_SUFFIX =
  / (?:Rejected promise returned by test|Test timeout exceeded|Promise returned by test never resolved|Error thrown in test)$/;

/** Recover AVA markers in Windows transcripts saved after UTF-8 was read as CP1252. */
export function normalizeTestOutput(output: string): string {
  return output.replaceAll("âœ˜", "✘").replaceAll("â€º", "›").replaceAll("â”€", "─");
}

/** Reads the counts and failing test names from node --test or ava output. */
export function summarizeTests(output: string): TestSummary {
  output = normalizeTestOutput(output);
  const count = (label: string) => {
    const match = new RegExp(`ℹ ${label} (\\d+)`).exec(output);
    return match ? Number(match[1]) : undefined;
  };
  const failing = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const node = /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/.exec(line);
    if (node && node[1] !== "failing tests:") failing.add(node[1]);
    const ava = /✘ \[fail\]: (.+)$/.exec(line);
    if (ava) failing.add(ava[1].trim().replace(AVA_FAILURE_SUFFIX, ""));
  }
  let tests = count("tests");
  let pass = count("pass");
  let fail = count("fail");
  if (tests === undefined) {
    // ava: "1562 tests passed", or "6 tests failed" (it prints no pass count then).
    const lines = output.split(/\r?\n/).map((line) => line.trim());
    const avaCount = (word: string) => {
      const re = new RegExp(`^(\\d+) tests? ${word}$`);
      for (const line of lines) {
        const match = re.exec(line);
        if (match) return match;
      }
      return null;
    };
    const avaPassed = avaCount("passed");
    const avaFailed = avaCount("failed");
    if (avaPassed || avaFailed) {
      fail = avaFailed ? Number(avaFailed[1]) : 0;
      pass = avaPassed ? Number(avaPassed[1]) : undefined;
      tests = pass === undefined ? undefined : pass + fail;
    }
  }
  return { tests, pass, fail, failing: [...failing] };
}

export function describeTests(result: TestRunResult): string[] {
  const summary = summarizeTests(result.output);
  const counts =
    summary.tests === undefined
      ? `exit code ${result.exitCode}`
      : `${summary.tests} tests: ${summary.pass ?? 0} passed, ${summary.fail ?? 0} failed`;
  const lines = [`${result.passed ? "Passed" : "Failed"} (${counts}).`];
  if (!result.passed && summary.failing.length > 0) {
    lines.push("", "Failing:", ...summary.failing.map((name) => `- ${name}`));
  }
  if (!result.passed && summary.tests === undefined) {
    lines.push("", "```", result.output.trim().slice(-2000), "```");
  }
  return lines;
}

const GATE_LABELS: Record<string, string> = { OK: "Passed", ERROR: "Failed", WARN: "Warning", NONE: "Not computed" };

const METRIC_LABELS: [metric: string, label: string, suffix: string][] = [
  ["bugs", "Bugs", ""],
  ["vulnerabilities", "Vulnerabilities", ""],
  ["security_hotspots", "Security hotspots", ""],
  ["code_smells", "Code smells", ""],
  ["coverage", "Coverage", "%"],
  ["duplicated_lines_density", "Duplicated lines", "%"],
  ["ncloc", "Lines of code", ""],
];

export function describeSonar(sonar: SonarResult): string[] {
  const lines = [
    `Quality gate: **${GATE_LABELS[sonar.qualityGate] ?? sonar.qualityGate}**`,
    "",
    `Dashboard: ${sonar.dashboardUrl}`,
  ];
  const failed = sonar.conditions.filter((condition) => condition.status === "ERROR");
  if (failed.length > 0) {
    lines.push("", "Failed conditions:", ...failed.map((condition) => `- ${describeCondition(condition)}`));
  }
  const rows = METRIC_LABELS.filter(([metric]) => sonar.measures[metric] !== undefined);
  if (rows.length > 0) {
    lines.push("", "| Measure | Value |", "| --- | --- |");
    for (const [metric, label, suffix] of rows) lines.push(`| ${label} | ${sonar.measures[metric]}${suffix} |`);
  }
  return lines;
}

export function quote(text: string): string[] {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : ">"));
}

function formatTime(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : "not finished";
}

function formatDuration(state: RunState): string {
  if (!state.finishedAt) return "unfinished";
  const seconds = Math.round((Date.parse(state.finishedAt) - Date.parse(state.startedAt)) / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

const HEADLINES = {
  green: "All tests passed. Nothing to repair.",
  repaired: "A failing test was repaired by Tirion, and the fix was verified.",
  needs_attention: "Needs your attention.",
} as const;

export function renderReport(state: RunState): string {
  const headline = state.outcome ? HEADLINES[state.outcome] : "Run in progress or interrupted.";
  const lines = [
    "# Nightshift morning report",
    "",
    `**${headline}**`,
    "",
    `- Run: ${state.id}`,
    `- Started: ${formatTime(state.startedAt)}`,
    `- Finished: ${formatTime(state.finishedAt)} (${formatDuration(state)})`,
  ];
  if (state.recoveries > 0) {
    lines.push(`- Recovered from ${state.recoveries} interruption(s); see the recovery log below.`);
  }

  const reasons = state.status === "completed" ? attentionReasons(state) : [];
  if (reasons.length > 0) {
    lines.push("", "## What needs your attention", "", ...reasons.map((reason) => `- ${reason}`));
  }

  const baseline = testResult(state, "baseline");
  lines.push("", "## Tests before", "", ...(baseline ? describeTests(baseline) : ["Not run."]));

  const analyze = state.steps.analyze;
  lines.push("", "## Diagnosis (Omega)", "");
  if (analyze.status === "done") lines.push(...quote((analyze.result as AnalyzeStepResult).analysis));
  else lines.push(analyze.note ? `Skipped: ${analyze.note}.` : `Not run (${analyze.status}).`);

  const repairStep = state.steps.repair;
  lines.push("", "## Repair (Tirion)", "");
  if (repairStep.status === "done") {
    const repair = repairStep.result as RepairStepResult;
    lines.push(
      `- Tirion exit code: ${repair.tirion.exitCode}`,
      `- Files changed: ${repair.changedFiles.length > 0 ? repair.changedFiles.join(", ") : "none"}`,
    );
    if (repair.protectedChanges.length > 0) {
      lines.push(`- Protected files changed (repair rejected): ${repair.protectedChanges.join(", ")}`);
    }
    if (repair.tirion.answer.trim()) lines.push("", "Tirion's summary:", "", ...quote(repair.tirion.answer));
  } else {
    lines.push(repairStep.note ? `Skipped: ${repairStep.note}.` : `Not run (${repairStep.status}).`);
  }

  const verify = testResult(state, "verify");
  lines.push("", "## Tests after", "");
  if (verify) lines.push(...describeTests(verify));
  else lines.push(state.steps.verify.note ? `Skipped: ${state.steps.verify.note}.` : "Not run.");

  lines.push("", "## Code quality (SonarQube Cloud)", "");
  const sonar = sonarResult(state);
  const sonarStep = state.steps.sonar;
  if (sonar) {
    lines.push(...describeSonar(sonar));
  } else if (sonarStep?.status === "failed") {
    lines.push(`Analysis failed: ${sonarStep.error ?? "unknown error"}`);
  } else {
    lines.push(sonarStep?.note ? `Skipped: ${sonarStep.note}.` : "Not run.");
  }

  if (state.recoveryLog.length > 0) {
    lines.push("", "## Recovery log", "", ...state.recoveryLog.map((entry) => `- ${entry}`));
  }

  lines.push("", "## Steps", "", "| Step | Status | Attempts |", "| --- | --- | --- |");
  for (const name of STEP_NAMES) {
    const step = state.steps[name] ?? { status: "pending", attempts: 0 };
    lines.push(`| ${name} | ${step.status} | ${step.attempts} |`);
  }
  return `${lines.join("\n")}\n`;
}

/** Writes the report as reports/<run id>.md and reports/latest.md; returns the first path. */
export function writeReport(root: string, state: RunState): string {
  const dir = paths(root).reports;
  mkdirSync(dir, { recursive: true });
  const text = renderReport(state);
  const file = join(dir, `${state.id}.md`);
  writeFileSync(file, text);
  writeFileSync(join(dir, "latest.md"), text);
  return file;
}
