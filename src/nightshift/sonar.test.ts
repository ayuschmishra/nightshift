import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeFixtureRoot } from "../agent/fixtures.js";
import type { TestRunResult } from "../agent/suite-runner.js";
import { runNightshift } from "./pipeline.js";
import {
  parseProperties,
  readSonarConfig,
  runSonarAnalysis,
  scannerErrors,
  type SonarConfig,
  type SonarDeps,
  type SonarResult,
} from "./sonar.js";

const PROPERTIES = [
  "# comment",
  "sonar.host.url=https://sonarcloud.io/",
  "sonar.organization=ayuschmishra",
  "sonar.projectKey=ayuschmishra_nightshift",
].join("\n");

const CONFIG: SonarConfig = {
  hostUrl: "https://sonarcloud.io",
  organization: "ayuschmishra",
  projectKey: "ayuschmishra_nightshift",
  token: "test-token",
};

const PASSING: TestRunResult = { exitCode: 0, passed: true, files: [], output: "ℹ tests 3\nℹ pass 3\nℹ fail 0" };

/** A fake scanner and API: the scanner writes a task file, the API answers from `responses`. */
function fakeSonar(gate: string, conditions: unknown[] = [], taskStatuses = ["SUCCESS"]) {
  const urls: string[] = [];
  const calls = { coverage: 0, sleeps: 0 };
  const deps: SonarDeps = {
    generateCoverage: () => {
      calls.coverage++;
    },
    runScanner: (root) => {
      mkdirSync(join(root, ".scannerwork"), { recursive: true });
      writeFileSync(
        join(root, ".scannerwork", "report-task.txt"),
        "ceTaskId=TASK1\ndashboardUrl=https://sonarcloud.io/dashboard?id=ayuschmishra_nightshift\n",
      );
      return { exitCode: gate === "ERROR" ? 1 : 0, output: "EXECUTION SUCCESS" };
    },
    fetchJson: async (url, token) => {
      assert.equal(token, "test-token");
      urls.push(url);
      const path = new URL(url).pathname;
      if (path === "/api/ce/task") {
        const status = taskStatuses.shift() ?? "SUCCESS";
        return { task: { status, analysisId: status === "SUCCESS" ? "AN1" : undefined } };
      }
      if (path === "/api/qualitygates/project_status") return { projectStatus: { status: gate, conditions } };
      if (path === "/api/measures/component") {
        return {
          component: {
            measures: [
              { metric: "bugs", value: "0" },
              { metric: "coverage", value: "87.5" },
              { metric: "code_smells", value: "4" },
            ],
          },
        };
      }
      throw new Error(`unexpected ${url}`);
    },
    sleep: async () => {
      calls.sleeps++;
    },
  };
  return { deps, urls, calls };
}

test("sonar config comes from sonar-project.properties and SONAR_TOKEN", () => {
  const root = makeFixtureRoot({ "sonar-project.properties": PROPERTIES });
  assert.deepEqual(readSonarConfig(root, { SONAR_TOKEN: "t" }), { ...CONFIG, token: "t" });
  assert.deepEqual(readSonarConfig(root, {}), { missing: "SONAR_TOKEN is not set" });
  assert.deepEqual(readSonarConfig(makeFixtureRoot({}), { SONAR_TOKEN: "t" }), {
    missing: "no sonar-project.properties",
  });
  assert.deepEqual(parseProperties("a = 1\n! x\nb:2"), { a: "1", b: "2" });
});

test("an analysis waits for the background task, then reads the gate for that analysis", async () => {
  const root = makeFixtureRoot({});
  const { deps, urls, calls } = fakeSonar("OK", [], ["PENDING", "IN_PROGRESS", "SUCCESS"]);

  const result = await runSonarAnalysis(root, CONFIG, deps);

  assert.equal(calls.coverage, 1, "coverage is generated before the scan");
  assert.equal(calls.sleeps, 2);
  assert.equal(result.qualityGate, "OK");
  assert.equal(result.analysisId, "AN1");
  assert.deepEqual(result.measures, { bugs: "0", coverage: "87.5", code_smells: "4" });
  assert.ok(urls.some((url) => url.includes("project_status?analysisId=AN1")));
});

test("a scanner that submits nothing is an error carrying its output", async () => {
  const root = makeFixtureRoot({ ".scannerwork/report-task.txt": "ceTaskId=OLD\n" });
  const { deps } = fakeSonar("OK");
  deps.runScanner = () => ({ exitCode: 2, output: "ERROR: Not authorized" });

  await assert.rejects(runSonarAnalysis(root, CONFIG, deps), /exit code 2\): Not authorized$/);
});

test("scanner errors are reduced to the error lines, with a hint for Automatic Analysis", () => {
  const output = [
    "[INFO]  ScannerEngine: Load active rules",
    "[ERROR] ScannerEngine: You are running manual analysis while Automatic Analysis is enabled. Please consider disabling one or the other.",
    "[ERROR] Bootstrapper: An error occurred: Error: Scanner engine failed with code 1",
  ].join("\n");
  const message = scannerErrors(output);
  assert.doesNotMatch(message, /Load active rules/);
  assert.match(message, /^You are running manual analysis .* \| An error occurred: Error: Scanner engine failed with code 1 \(turn off Automatic Analysis/);
  assert.equal(scannerErrors("a\nb\n"), "a | b");
});

test("a failed background task is an error", async () => {
  const { deps } = fakeSonar("OK", [], ["FAILED"]);
  await assert.rejects(runSonarAnalysis(makeFixtureRoot({}), CONFIG, deps), /analysis failed/);
});

function nightDeps(sonar?: () => Promise<SonarResult>) {
  return {
    runTests: () => PASSING,
    runTirion: () => assert.fail("Tirion is not needed for a green suite"),
    sonar,
    sonarUnavailable: sonar ? undefined : "SonarQube not configured: SONAR_TOKEN is not set",
    now: () => new Date(2026, 11, 22, 2, 0, 0),
  };
}

test("a passing quality gate is recorded in the morning report", async () => {
  const root = makeFixtureRoot({ "src/app.ts": "export {};\n" });
  const { deps: sonarDeps } = fakeSonar("OK");

  const result = await runNightshift(root, nightDeps(() => runSonarAnalysis(root, CONFIG, sonarDeps)));

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "green");
  const report = readFileSync(result.reportPath, "utf8");
  assert.match(report, /## Code quality \(SonarQube Cloud\)\n\nQuality gate: \*\*Passed\*\*/);
  assert.match(report, /Dashboard: https:\/\/sonarcloud\.io\/dashboard\?id=ayuschmishra_nightshift/);
  assert.match(report, /\| Coverage \| 87\.5% \|/);
  assert.match(report, /\| sonar \| done \| 1 \|/);
});

test("a failing quality gate makes the run need attention and lists the failed conditions", async () => {
  const root = makeFixtureRoot({ "src/app.ts": "export {};\n" });
  const { deps: sonarDeps } = fakeSonar("ERROR", [
    { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "40.0" },
    { status: "OK", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "0" },
  ]);

  const result = await runNightshift(root, nightDeps(() => runSonarAnalysis(root, CONFIG, sonarDeps)));

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "needs_attention");
  const report = readFileSync(result.reportPath, "utf8");
  assert.match(report, /SonarQube quality gate failed: new_coverage is 40\.0 \(fails when < 80\)/);
  assert.match(report, /Quality gate: \*\*Failed\*\*/);
  assert.doesNotMatch(report, /new_bugs/);
});

test("an unreachable SonarQube is reported as a failed step", async () => {
  const root = makeFixtureRoot({ "src/app.ts": "export {};\n" });
  const result = await runNightshift(
    root,
    nightDeps(async () => {
      throw new Error("getaddrinfo ENOTFOUND sonarcloud.io");
    }),
  );

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "needs_attention");
  assert.match(readFileSync(result.reportPath, "utf8"), /Analysis failed: getaddrinfo ENOTFOUND/);
});

test("without SonarQube configured the step is skipped and says why", async () => {
  const root = makeFixtureRoot({ "src/app.ts": "export {};\n" });
  const result = await runNightshift(root, nightDeps());

  assert.equal(result.status, "done");
  assert.equal(result.state.outcome, "green");
  assert.match(readFileSync(result.reportPath, "utf8"), /Skipped: SonarQube not configured: SONAR_TOKEN is not set\./);
});
