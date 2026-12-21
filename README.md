# nightshift

An unattended maintenance loop for a small TypeScript project. On a schedule it runs the tests; when
one fails, an [Omega](https://docs.futureagi.com/docs/omega/) agent diagnoses the failure on a Groq
model, Tirion repairs the code headlessly, the tests run again, SonarQube Cloud
checks code quality, and everything lands in a morning report.

The sample application (`src/cart.ts`, `src/index.ts`) exists to be broken and repaired.

## Requirements

- Node.js 22.18 or later
- The `tirion` CLI on `PATH`, signed in to a model provider (used for repairs)
- A Groq API key (Omega diagnosis) — optional; without it the diagnosis step is skipped
- A SonarQube Cloud token (quality gate) — optional; without it the SonarQube step is skipped

## Setup

```sh
npm install
```

Secrets are read from environment variables only and are never stored in the repository. On Windows,
save them as user variables from your own PowerShell window, then open a new terminal:

```powershell
[Environment]::SetEnvironmentVariable('GROQ_API_KEY', '<your Groq key>', 'User')
[Environment]::SetEnvironmentVariable('SONAR_TOKEN', '<your SonarQube Cloud token>', 'User')
```

On macOS or Linux, export them from your shell profile instead.

SonarQube Cloud settings (organization `ayuschmishra`, project `ayuschmishra_nightshift`) are in
`sonar-project.properties`. In the SonarQube Cloud project, turn off **Administration → Analysis
Method → Automatic Analysis**; the scanner here cannot run while it is on.

### Target repository (ky)

`nightshift.config.json` points nightshift at a real repository: `M:\ky` (a clone of
https://github.com/ayuschmishra/ky) on branch `nightshift-target`, which carries reverted bug fixes.
The answers live in `runs/target-manifest.json`, outside ky. Delete `nightshift.config.json` to go
back to the sample app. Clone ky to a local disk outside any synced folder (see "Google Drive and
hard links" below); to use another location, change `target.path`.

```sh
git clone -b nightshift-target https://github.com/ayuschmishra/ky M:\ky
cd M:\ky && npm install
```

### Tirion permission rule for ky (required, not committed)

The repair runs Tirion headlessly in `M:\ky`. With no rule, every edit needs a person to approve it,
so a headless run is refused and changes nothing. Add this rule to Tirion's **Local** settings for the
ky workspace, which live on your machine only and are never committed:

```toml
[permissions]
allow = ["Edit(source/**)"]
deny = [
  "Edit(test/**)", "Edit(test-d/**)",
  "Edit(package.json)", "Edit(package-lock.json)",
  "Edit(tsconfig.json)", "Edit(tsconfig.dist.json)", "Edit(tsconfig.test.json)",
]
```

The file is `$TIRION_HOME/workspaces/<ky workspace dir>/config/local-settings.toml`; on Windows that is
usually `%LOCALAPPDATA%\Tirion\workspaces\ky-<hash>\config\local-settings.toml`. Each clone gets its own
workspace folder, so a new clone needs the rule again. Run `tirion -C M:\ky storage paths` to find
the folder (its `workspace root` line). Check the rule from `M:\ky`:

```sh
tirion permissions check edit --target source/utils/normalize.ts   # Allow
tirion permissions check edit --target test/retry.ts               # Deny
```

The rule covers edits only: Tirion's own shell commands in ky still ask, so nightshift's verify step
reruns the tests after each repair.

### SonarQube for ky

The cycle scans ky before and after the repairs as its own SonarQube Cloud project,
`ayuschmishra_ky` (`target.sonar` in `nightshift.config.json`); the scanner's work files go to
`.nightshift/sonar-target`, never into ky. Turn off Automatic Analysis in that project too.

SonarQube's **"main" branch for `ayuschmishra_ky` holds `nightshift-target`'s code**, not ky's
main: the SonarQube Cloud free plan does not return results for any other branch, so the scans are
sent without a branch name. The morning report says the same under its SonarQube section.

### Google Drive and hard links

If ky sits in a folder Google Drive syncs (such as the Desktop), Drive hard-links its files into
`.tmp.driveupload`. Tirion then cannot verify ky's `AGENTS.md` and refuses every edit with
`instruction_scope_unavailable`. Check with `fsutil hardlink list M:\ky\AGENTS.md`: it must print one path. Keep ky outside
synced folders; `M:\ky` is on a local NTFS disk for this reason.

> In Windows PowerShell, if script execution policy blocks `npm`, use `npm.cmd` in every command below.

## Commands

| Command | What it does |
| --- | --- |
| `npm run build` | Compile `src/` to `dist/` |
| `npm test` | Build, then run all tests with Node's test runner |
| `npm run session` | **Six-hour autonomous run**: a check every 15 minutes, a final check, then the morning report |
| `npm run nightshift -- run` | One maintenance pass now |
| `npm run nightshift -- schedule [--at 02:00] [--once]` | A pass every day at the given time (default 02:00) |
| `npm run nightshift -- report` | Print the latest pass's report |
| `npm run nightshift -- status` | Show the latest pass's progress and lock |
| `npm run sonar` | Run only the SonarQube Cloud analysis and print the quality gate |
| `node dist/nightshift/cli.js sonar --target` | Scan the target repo as its own SonarQube project (`target.sonar` in `nightshift.config.json`) |
| `node dist/nightshift/cli.js groq-status` | Each Groq model's last-24h use and when its budget frees up |
| `node dist/nightshift/cli.js diagnose --from <file> [--root <dir>]` | Only the Omega diagnosis, on saved failing-test output (no Tirion, no test run) |
| `node dist/nightshift/cli.js cycle --minutes 30` | Live repair cycle against the target; writes `runs/<timestamp>/report.md`, `report.json` and `live.log` |
| `npm run agent` | Run only the Omega failure analyst |
| `npm run repair` | Run only the Tirion repair agent |

Session options: `node dist/nightshift/cli.js session --duration 6h --every 15m [--model vendor:model] [--no-keep-awake]`.

## The autonomous session

Each check runs the tests. If any fail: Omega diagnoses → Tirion repairs → tests rerun. A repair that
edits a test file or the agent code is rejected and flagged. SonarQube runs on the first and final
checks. A check that overruns skips the slots it missed.

- **Groq limits.** Every Omega call goes through a rate limiter, one per model, each with its own
  budget: 8 requests/min, 6,400 tokens/min, 90 requests/day and 180,000 tokens/day (Groq's free plan
  allows 10/min, 8K/min, 100/day and 200K/day per model). Override with `GROQ_RPM`, `GROQ_RPD`,
  `GROQ_TPM`, `GROQ_TPD`. Per-minute limits wait. When a model reaches its daily limit, Omega falls
  back to the next of `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `openai/gpt-oss-20b`, and the log
  names the model behind each diagnosis; when all three are out, the repair continues without one.
  A 429 is retried after the `retry-after` wait, up to 3 times.
- **Model.** `--model`, else `OMEGA_MODEL`, else `groq:openai/gpt-oss-120b` when `GROQ_API_KEY` is set.
- **Crash recovery.** Progress is saved after every step. If the process dies, run the same command
  again: it resumes the session on its original schedule and redoes the interrupted check.
  Ctrl+C stops cleanly and still writes a report marked as stopped early.
- **Sleep.** On Windows the session asks the system not to sleep while it runs. Closing the lid still
  follows your power plan, so keep the machine open and plugged in.

## Output

Everything is written under `.nightshift/` (git-ignored):

| Path | Contents |
| --- | --- |
| `reports/morning-report.md` | The final report of the latest session |
| `reports/<session or run id>.md` | A dated copy of every report |
| `logs/<command>-<date-time>.log` | Timestamped log lines, e.g. `2026-12-21 06:16:59 +05:30 Check 2 starting.` |
| `session.json`, `state.json` | Saved progress used for crash recovery |
| `groq-usage.json` | Groq calls in the last 24 hours, kept across restarts |

## Layout

```
src/cart.ts, src/index.ts   sample application and its tests
src/agent/                  Omega failure analyst, Tirion repair agent, test runner
src/nightshift/             pipeline, session, scheduler, state, Groq limiter, SonarQube, reports, CLI
sonar-project.properties    SonarQube Cloud project settings
```

## License

Released under the MIT License. See [LICENSE](LICENSE).
