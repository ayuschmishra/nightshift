import type { TirionRun } from "../agent/repair-agent.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import type { SonarCondition, SonarResult } from "./sonar.js";
import { STEP_NAMES, type RunOutcome, type RunState } from "./state.js";

export type AnalyzeStepResult = { analysis: string; /** The model that wrote it, when known. */ model?: string };

export type RepairStepResult = {
  tirion: TirionRun;
  /** Source files under src/ whose content changed during the repair. */
  changedFiles: string[];
  /** Changed files the repair must not touch: tests, agents and nightshift itself. */
  protectedChanges: string[];
};

export function isProtectedPath(rel: string): boolean {
  return (
    rel.endsWith(".test.ts") || rel.startsWith("src/agent/") || rel.startsWith("src/nightshift/")
  );
}

const COMPARATORS: Record<string, string> = { GT: ">", LT: "<", EQ: "=", NE: "!=" };

/** "new_coverage is 40.0 (fails when < 80)" */
export function describeCondition(condition: SonarCondition): string {
  const comparator = COMPARATORS[condition.comparator ?? ""] ?? condition.comparator ?? "";
  const threshold = condition.errorThreshold ? ` (fails when ${comparator} ${condition.errorThreshold})` : "";
  return `${condition.metricKey} is ${condition.actualValue ?? "unknown"}${threshold}`;
}

export function sonarResult(state: RunState): SonarResult | undefined {
  const record = state.steps.sonar;
  return record?.status === "done" ? (record.result as SonarResult) : undefined;
}

export function testResult(state: RunState, step: "baseline" | "verify"): TestRunResult | undefined {
  const record = state.steps[step];
  return record.status === "done" ? (record.result as TestRunResult) : undefined;
}

/** Everything about a run that a person should look at; empty when the run went as hoped. */
export function attentionReasons(state: RunState): string[] {
  const reasons: string[] = [];
  for (const name of STEP_NAMES) {
    const step = state.steps[name];
    if (step.status === "failed") reasons.push(`step ${name} failed: ${step.error ?? "unknown error"}`);
  }
  const sonar = sonarResult(state);
  if (sonar?.qualityGate === "ERROR") {
    const failed = sonar.conditions.filter((condition) => condition.status === "ERROR");
    reasons.push(
      `SonarQube quality gate failed${failed.length > 0 ? `: ${failed.map(describeCondition).join("; ")}` : ""}`,
    );
  }
  const baseline = testResult(state, "baseline");
  if (!baseline) {
    if (reasons.length === 0) reasons.push("the baseline test run did not finish");
    return reasons;
  }
  if (baseline.passed) return reasons;

  const repairStep = state.steps.repair;
  const repair = repairStep.result as RepairStepResult | undefined;
  if (repairStep.status === "done" && repair) {
    if (repair.tirion.exitCode !== 0) reasons.push(`Tirion exited with code ${repair.tirion.exitCode}`);
    if (repair.protectedChanges.length > 0) {
      reasons.push(`Tirion changed protected files: ${repair.protectedChanges.join(", ")}`);
    }
    if (repair.changedFiles.length === 0) reasons.push("Tirion changed no source file");
  }
  const verify = testResult(state, "verify");
  if (verify && !verify.passed) {
    reasons.push(`tests still fail after the repair (exit code ${verify.exitCode})`);
  } else if (!verify && reasons.length === 0) {
    reasons.push("the verification test run did not finish");
  }
  return reasons;
}

export function decideOutcome(state: RunState): RunOutcome {
  if (attentionReasons(state).length > 0) return "needs_attention";
  return testResult(state, "baseline")?.passed ? "green" : "repaired";
}
