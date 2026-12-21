import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const SONAR_METRICS = [
  "bugs",
  "vulnerabilities",
  "security_hotspots",
  "code_smells",
  "coverage",
  "duplicated_lines_density",
  "ncloc",
] as const;

export type SonarConfig = {
  hostUrl: string;
  organization: string;
  projectKey: string;
  token: string;
};

export type SonarCondition = {
  /** The metric name as the SonarQube Web API returns it. */
  metricKey: string;
  status: string;
  actualValue?: string;
  comparator?: string;
  errorThreshold?: string;
};

export type SonarResult = {
  /** "OK", "ERROR" or "NONE" (no gate computed). */
  qualityGate: string;
  conditions: SonarCondition[];
  measures: Record<string, string>;
  analysisId?: string;
  dashboardUrl: string;
  scannerExitCode: number;
};

export type ScannerRun = { exitCode: number; output: string };

export type SonarDeps = {
  /** Writes coverage/lcov.info for the scanner to read. */
  generateCoverage: (root: string) => void;
  runScanner: (root: string, config: SonarConfig) => ScannerRun;
  fetchJson: (url: string, token: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
};

const MAX_OUTPUT_CHARS = 4000;
const TASK_POLL_MS = 3000;
const TASK_POLL_ATTEMPTS = 100;

function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // A parent node --test sets NODE_TEST_CONTEXT; a child that inherits it misreports its tests.
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  return { ...env, NO_COLOR: "1", FORCE_COLOR: "0", ...extra };
}

/** Parses a Java-style .properties file (key=value lines, # and ! comments). */
export function parseProperties(text: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const separator = line.search(/[=:]/);
    if (separator <= 0) continue;
    props[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return props;
}

/** Reads sonar-project.properties and SONAR_TOKEN; returns why Sonar cannot run when something is missing. */
export function readSonarConfig(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): SonarConfig | { missing: string } {
  const file = join(root, "sonar-project.properties");
  if (!existsSync(file)) return { missing: "no sonar-project.properties" };
  const props = parseProperties(readFileSync(file, "utf8"));
  const organization = props["sonar.organization"];
  const projectKey = props["sonar.projectKey"];
  if (!organization || !projectKey) {
    return { missing: "sonar.organization or sonar.projectKey is not set in sonar-project.properties" };
  }
  const token = env.SONAR_TOKEN;
  if (!token) return { missing: "SONAR_TOKEN is not set" };
  let hostUrl = env.SONAR_HOST_URL ?? props["sonar.host.url"] ?? "https://sonarcloud.io";
  while (hostUrl.endsWith("/")) hostUrl = hostUrl.slice(0, -1);
  return { hostUrl, organization, projectKey, token };
}

export function generateCoverage(root: string): void {
  mkdirSync(join(root, "coverage"), { recursive: true });
  // The exit code is ignored: a failing test still leaves a coverage report worth analyzing.
  spawnSync(
    process.execPath,
    [
      "--test",
      "--enable-source-maps",
      "--experimental-test-coverage",
      "--test-reporter=lcov",
      "--test-reporter-destination=coverage/lcov.info",
      "dist/",
    ],
    { cwd: root, encoding: "utf8", env: childEnv(), maxBuffer: 16 * 1024 * 1024 },
  );
}

export function runScanner(root: string, config: SonarConfig): ScannerRun {
  const bin = join(root, "node_modules", "@sonar", "scan", "bin", "sonar-scanner.js");
  const child = spawnSync(process.execPath, [bin], {
    cwd: root,
    encoding: "utf8",
    env: childEnv({ SONAR_TOKEN: config.token, SONAR_HOST_URL: config.hostUrl }),
    maxBuffer: 32 * 1024 * 1024,
    timeout: 15 * 60 * 1000,
  });
  const output = `${child.stdout ?? ""}${child.stderr ?? ""}${child.error ? `\n${child.error.message}` : ""}`;
  return { exitCode: child.status ?? 1, output: output.slice(-MAX_OUTPUT_CHARS) };
}

export async function fetchJson(url: string, token: string): Promise<unknown> {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    const body = (await response.text()).slice(0, 500);
    throw new Error(`SonarQube API ${response.status} for ${new URL(url).pathname}: ${body}`);
  }
  return response.json();
}

export const defaultSonarDeps: SonarDeps = {
  generateCoverage,
  runScanner,
  fetchJson,
  sleep: (ms) => delay(ms),
};

const AUTOMATIC_ANALYSIS_HINT =
  "turn off Automatic Analysis in SonarQube Cloud (Administration > Analysis Method)";

/** The scanner's [ERROR] lines, or its last lines when it printed none. */
export function scannerErrors(output: string): string {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errors = lines
    .filter((line) => line.startsWith("[ERROR]") || line.startsWith("ERROR:"))
    .map((line) => line.replace(/^\[ERROR\]\s*(?:\w+:\s*)?|^ERROR:\s*/, ""));
  const text = (errors.length > 0 ? errors : lines.slice(-5)).join(" | ");
  return /Automatic Analysis is enabled/i.test(text) ? `${text} (${AUTOMATIC_ANALYSIS_HINT})` : text;
}

function reportTaskPath(root: string): string {
  return join(root, ".scannerwork", "report-task.txt");
}

/**
 * Runs a SonarQube Cloud analysis of the project and reads back the quality gate and key measures.
 * A failed quality gate is a result, not an error; a scanner or API failure throws.
 */
export async function runSonarAnalysis(
  root: string,
  config: SonarConfig,
  deps: SonarDeps = defaultSonarDeps,
): Promise<SonarResult> {
  deps.generateCoverage(root);
  // Remove an old task file so a scanner that fails early cannot be mistaken for a new analysis.
  rmSync(reportTaskPath(root), { force: true });
  const scan = deps.runScanner(root, config);

  // With sonar.qualitygate.wait the scanner exits non-zero on a failed gate, so the task file decides.
  const taskFile = reportTaskPath(root);
  const task = existsSync(taskFile) ? parseProperties(readFileSync(taskFile, "utf8")) : {};
  const ceTaskId = task.ceTaskId;
  if (!ceTaskId) {
    throw new Error(
      `SonarQube scanner did not submit an analysis (exit code ${scan.exitCode}): ${scannerErrors(scan.output)}`,
    );
  }

  const api = (path: string, params: Record<string, string>) =>
    deps.fetchJson(`${config.hostUrl}/api/${path}?${new URLSearchParams(params)}`, config.token);

  let analysisId: string | undefined;
  for (let attempt = 0; attempt < TASK_POLL_ATTEMPTS; attempt++) {
    const { task: ce } = (await api("ce/task", { id: ceTaskId })) as {
      task: { status: string; analysisId?: string; errorMessage?: string };
    };
    if (ce.status === "SUCCESS") {
      analysisId = ce.analysisId;
      break;
    }
    if (ce.status === "FAILED" || ce.status === "CANCELED") {
      throw new Error(`SonarQube analysis ${ce.status.toLowerCase()}: ${ce.errorMessage ?? "no reason given"}`);
    }
    await deps.sleep(TASK_POLL_MS);
  }
  if (!analysisId) throw new Error("SonarQube analysis did not finish in time");

  const { projectStatus } = (await api("qualitygates/project_status", { analysisId })) as {
    projectStatus: { status: string; conditions?: SonarCondition[] };
  };
  const { component } = (await api("measures/component", {
    component: config.projectKey,
    metricKeys: SONAR_METRICS.join(","),
  })) as { component: { measures?: { metric: string; value?: string }[] } };

  const measures: Record<string, string> = {};
  for (const measure of component.measures ?? []) {
    if (measure.value !== undefined) measures[measure.metric] = measure.value;
  }
  return {
    qualityGate: projectStatus.status,
    conditions: projectStatus.conditions ?? [],
    measures,
    analysisId,
    dashboardUrl:
      task.dashboardUrl ?? `${config.hostUrl}/dashboard?id=${encodeURIComponent(config.projectKey)}`,
    scannerExitCode: scan.exitCode,
  };
}
