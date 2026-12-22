import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createProviderFromModel } from "@future-agi/omega-core";
import { ModelPool, fallbackOrder } from "./groq-fallback.js";
import { groqLimits } from "./groq-limiter.js";
import { keepAwake, parseDuration } from "./keep-awake.js";
import { createLogger } from "./logger.js";
import { loadManifest, runCycle } from "./cycle.js";
import { defaultDeps, runNightshift } from "./pipeline.js";
import { overnight } from "./overnight.js";
import { renderReport } from "./report.js";
import { runScheduler } from "./scheduler.js";
import { loadSession, runSession } from "./session.js";
import { readSonarConfig, runSonarAnalysis } from "./sonar.js";
import { STEP_NAMES, isProcessAlive, loadState, paths, readLock, runId } from "./state.js";
import { describeTarget, loadTarget, sonarBranchNote } from "./target.js";
import { toSonarSnapshot } from "./cycle-report.js";
import { targetSonarConfig } from "./sonar.js";

const USAGE = `Usage: node dist/nightshift/cli.js <command> [options]

Commands:
  overnight [--rehearsal] [--model none]  Start or resume the local seeded run
  run                  Run tonight's pass now (resumes an interrupted run first)
  schedule [--at HH:MM] [--once]
                       Run every day at HH:MM (default NIGHTSHIFT_AT or 02:00)
  report               Print the morning report for the latest run
  status               Show the latest run's progress and lock
  sonar [--target]     Run only the SonarQube Cloud analysis (of the target repo with --target)
  groq-status          Each Groq model's last-24h use and when its budget frees up
  diagnose --from <file> [--root <dir>]
                       Only the Omega diagnosis, on saved failing-test output
  session [--duration 6h] [--every 15m] [--no-keep-awake]
                       Autonomous session: a check every interval, a final check with
                       SonarQube at the end, then the morning report. Resumes after a crash.
  cycle [--minutes 30] Live repair cycle against the configured target repo: loops until every
                       test passes, 3 loops change nothing, or the cap; then writes
                       runs/<timestamp>/report.md and report.json, judged against
                       runs/target-manifest.json.

Options:
  --model <vendor:model>  Omega model for the diagnosis (default OMEGA_MODEL, else
                          groq:openai/gpt-oss-120b when GROQ_API_KEY is set; none skips it)

Each Groq model has its own budget, GROQ_RPM/RPD/TPM/TPD (default 8 req/min, 6,400 tokens/min,
90 req/day, 180,000 tokens/day). When one model's daily budget runs out, Omega falls back to the
next of openai/gpt-oss-120b, qwen/qwen3.8-27b, openai/gpt-oss-20b.`;

const [command = "run", ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
};
const root = process.cwd();
const target = loadTarget(root);
/** The target's SonarQube scan; its .scannerwork lives under .nightshift, never in the target repo. */
const targetSonar = () => targetSonarConfig(target.sonar, join(paths(root).dir, "sonar-target"));
const model =
  flag("--model") ??
  process.env.OMEGA_MODEL ??
  (process.env.GROQ_API_KEY ? "groq:openai/gpt-oss-120b" : undefined);
const previousSession = command === "session" ? loadSession(root) : undefined;
// A resumed session keeps appending to its original log.
const logFile =
  previousSession?.status === "running" && previousSession.logFile
    ? previousSession.logFile
    : join(paths(root).logs, `${runId(new Date()).replace(/^run-/, `${command}-`)}.log`);
const log = createLogger(logFile);
// Groq models get their own daily budgets and fall back in order when one runs out.
const pool = model?.startsWith("groq:")
  ? new ModelPool({
      models: fallbackOrder(model),
      limits: groqLimits(),
      makeProvider: (m) => createProviderFromModel(`groq:${m}`),
      usageDir: paths(root).dir,
      legacyUsageFile: paths(root).groqUsage,
      log,
    })
  : undefined;
/** The first model's limiter: the session's Groq figures and the payload log use it. */
const limiter = pool?.limiters[0];

switch (command) {
  case "run": {
    const result = await runNightshift(root, defaultDeps(model, root, { limiter, target, pool }), log);
    if (result.status === "busy") {
      console.error(`Another run is active (pid ${result.holder.pid}); not starting.`);
      process.exitCode = 1;
    } else {
      console.log(`\n${renderReport(result.state)}`);
      console.log(`Report saved to ${result.reportPath}`);
      if (result.state.outcome === "needs_attention") process.exitCode = 1;
    }
    break;
  }
  case "schedule": {
    const controller = new AbortController();
    process.on("SIGINT", () => controller.abort());
    await runScheduler({
      root,
      at: flag("--at") ?? process.env.NIGHTSHIFT_AT ?? "02:00",
      once: rest.includes("--once"),
      deps: defaultDeps(model, root, { limiter, target, pool }),
      signal: controller.signal,
      log,
    });
    break;
  }
  case "report": {
    const state = loadState(root);
    if (state) console.log(renderReport(state));
    else console.log("No runs yet.");
    break;
  }
  case "status": {
    const state = loadState(root);
    const lock = readLock(root);
    if (!state) console.log("No runs yet.");
    else {
      console.log(`Run ${state.id}: ${state.status}${state.outcome ? ` (${state.outcome})` : ""}`);
      for (const name of STEP_NAMES) {
        const step = state.steps[name];
        console.log(`  ${name.padEnd(8)} ${step.status.padEnd(8)} attempts=${step.attempts}`);
      }
      if (state.recoveries > 0) console.log(`  resumed ${state.recoveries} time(s)`);
    }
    if (lock) {
      const alive = isProcessAlive(lock.pid);
      console.log(`Lock: pid ${lock.pid} ${alive ? "(running)" : "(stale: that process is gone)"}`);
    }
    break;
  }
  case "sonar": {
    // --target scans the target repo as its own SonarQube project; otherwise nightshift itself.
    const forTarget = rest.includes("--target");
    const config = forTarget ? targetSonar() : readSonarConfig(root);
    if ("missing" in config) {
      console.error(`SonarQube not configured: ${config.missing}`);
      process.exitCode = 1;
      break;
    }
    const result = await runSonarAnalysis(forTarget ? target.root : root, config);
    console.log(`Quality gate: ${result.qualityGate}`);
    for (const condition of result.conditions) {
      console.log(`  ${condition.status.padEnd(5)} ${condition.metricKey} = ${condition.actualValue ?? "?"}`);
    }
    console.log(`Measures: ${JSON.stringify(result.measures)}`);
    console.log(`Dashboard: ${result.dashboardUrl}`);
    if (result.qualityGate === "ERROR") process.exitCode = 1;
    break;
  }
  case "session": {
    const durationMs = parseDuration(flag("--duration") ?? process.env.NIGHTSHIFT_DURATION ?? "6h");
    const intervalMs = parseDuration(flag("--every") ?? process.env.NIGHTSHIFT_EVERY ?? "15m");
    const controller = new AbortController();
    process.on("SIGINT", () => {
      log("Stopping after the current step (Ctrl+C).");
      controller.abort();
    });
    if (!rest.includes("--no-keep-awake") && keepAwake()) log("Keeping Windows awake for the session.");
    log(`Log file: ${logFile}`);
    log(`Omega model: ${model ?? "none (diagnosis skipped)"}`);
    log(`Target: ${describeTarget(target)}`);
    if (limiter) {
      const l = limiter.limits;
      log(`Groq limits: ${l.rpm} req/min, ${l.rpd} req/day, ${l.tpm} tokens/min, ${l.tpd} tokens/day.`);
    }
    const result = await runSession({
      root,
      durationMs,
      intervalMs,
      // SonarQube runs on the first and the final check, not every 15 minutes.
      depsFor: ({ index, final }) =>
        defaultDeps(model, root, {
          limiter,
          target,
          pool,
          skipSonar: index === 0 || final ? undefined : "SonarQube runs on the first and final checks",
        }),
      signal: controller.signal,
      log,
      logFile,
      model,
      limiter,
    });
    if (result.status === "busy") {
      console.error(`Another session is active (pid ${result.holder.pid}); not starting.`);
      process.exitCode = 1;
    } else if (result.state.stuck || result.state.cycles.some((cycle) => cycle.outcome === "needs_attention" || cycle.outcome === "error")) {
      process.exitCode = 1;
    }
    break;
  }
  case "overnight": {
    if (model !== "none" && (!pool || !process.env.GROQ_API_KEY)) throw new Error("Set GROQ_API_KEY or explicitly use --model none");
    if (keepAwake()) log("Keeping Windows awake");
    const config = targetSonar();
    const state = await overnight({
      root, target, rehearsal: rest.includes("--rehearsal"), model: model!, pool, log,
      deps: defaultDeps(pool ? model : undefined, root, { limiter, pool, target, skipSonar: "Final scan only" }),
      scan: async () => "missing" in config ? { status: "skipped", reason: config.missing }
        : toSonarSnapshot(await runSonarAnalysis(target.root, config)),
    });
    if (state.needsHuman.length) process.exitCode = 1;
    break;
  }
  case "cycle": {
    if (target.sample) {
      console.error("cycle needs a target repo in nightshift.config.json");
      process.exitCode = 2;
      break;
    }
    const minutes = Number(flag("--minutes") ?? 30);
    log(`Log file: ${logFile}`);
    log(`Target: ${describeTarget(target)}; cap ${minutes} min; Omega model: ${model ?? "none"}`);
    const { report, dir } = await runCycle({
      root,
      target,
      manifest: loadManifest(root),
      timeCapMs: minutes * 60_000,
      depsFor: () =>
        defaultDeps(model, root, { limiter, target, pool, skipSonar: "the target is scanned before and after the cycle" }),
      ...(() => {
        const config = targetSonar();
        return "missing" in config
          ? { sonarUnavailable: config.missing }
          : { scanSonar: async () => toSonarSnapshot(await runSonarAnalysis(target.root, config)) };
      })(),
      sonarNote: sonarBranchNote(target),
      groqUsage: () => pool?.usage() ?? [],
      log,
    });
    console.log(`\nReport: ${join(dir, "report.md")}`);
    if (report.needsHuman.length > 0) process.exitCode = 1;
    break;
  }
  case "diagnose": {
    // Only the Omega diagnosis, on saved test output: no tests run, no Tirion, no SonarQube.
    const from = flag("--from");
    if (!from) {
      console.error("diagnose needs --from <file with failing test output> [--root <sources dir>]");
      process.exitCode = 2;
      break;
    }
    const dir = flag("--root") ?? target.root;
    const deps = defaultDeps(model, root, { limiter, target, pool, skipSonar: "not used" });
    if (!deps.analyze) {
      console.error("No Omega model configured (set GROQ_API_KEY or --model).");
      process.exitCode = 1;
      break;
    }
    const output = readFileSync(from, "utf8");
    log(`Diagnosing ${from} with sources from ${dir}`);
    try {
      const result = await deps.analyze(dir, { exitCode: 1, passed: false, files: [], output });
      const answer = typeof result === "string" ? { analysis: result, model: undefined } : result;
      log(`Diagnosis written by ${answer.model ?? "unknown model"}`);
      console.log(`\n${answer.analysis}`);
    } catch (error) {
      log(`Diagnosis failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  }
  case "groq-status": {
    if (!pool) {
      console.log("No Groq model configured (set GROQ_API_KEY or --model groq:...).");
      break;
    }
    const night = rest.includes("--overnight");
    if (night) console.log("Overnight capacity after the 10% reserve:");
    for (const s of pool.status(night)) {
      const when = s.availableNow ? "available now" : `free at ${new Date(s.freeAt).toLocaleString()} (${s.reason})`;
      console.log(
        `${s.model.padEnd(22)} last 24h: ${s.last24h.requests}/${s.limits.rpd} requests, ` +
          `${s.last24h.tokens}/${s.limits.tpd} tokens; ${s.limits.tpm} tokens/min; ${when}`,
      );
    }
    break;
  }
  default:
    console.error(USAGE);
    process.exitCode = 2;
}
