import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { makeFixtureRoot } from "../agent/fixtures.js";
import { ModelPool } from "./groq-fallback.js";
import { overnight, quotaReset, type Options } from "./overnight.js";
import { writeJsonAtomic } from "./state.js";

const min = 60_000;

test("rollback isolates stuck seeds and stops seeding after three", async () => {
  const { options, commits } = fake();
  options.deps.runTirion = () => success;
  const s = await overnight(options);
  assert.equal(commits.length, 6);
  assert.equal(s.bugs[2].unchanged, 3);
  assert.equal(s.bugs[3].stage, "pending");
  assert.ok(s.needsHuman.some(reason => reason.includes("stuck")));
  assert.ok(s.finished! - s.start >= 360 * min);
});

test("resume after an orphaned Tirion quota response waits without spending another loop", async () => {
  const { options } = fake(undefined, true);
  const file = join(options.root, "quota.log");
  const original = options.deps.runTirion;
  options.deps.runTirion = () => { throw new Error("watcher killed"); };
  await assert.rejects(overnight(options), /watcher killed/);
  const path = join(options.root, ".nightshift/overnight.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.bugs[0].child = { pid: -1, file };
  writeJsonAtomic(path, state);
  writeJsonAtomic(file, {error:"usage limit, try again in 10m"});
  options.deps.runTirion = original;
  const resumed = await overnight(options);
  assert.equal(resumed.bugs[0].loops, 0);
  assert.equal(resumed.bugs[0].verified, resumed.start + 11 * min);
  assert.ok(resumed.checks.some(c => c.result.startsWith("quota wait")));
});

test("quota handles reset epochs, timestamps and ordinary errors", () => {
  const reset = (stderr: string) => quotaReset({ ...success, stderr }, 0);
  assert.equal(reset("usage limit resets_at: 1800000000"), 1800000000000);
  assert.equal(reset("quota exceeded 2027-01-01T00:00:00Z"), Date.UTC(2027, 0));
  assert.equal(reset("failed"), undefined);
});

test("kill a separate process after editing, verify on restart without a second call", async () => {
  const root = makeFixtureRoot({ "bug.patch": "--- a/source/a.ts\n+++ b/source/a.ts\n@@ -1 +1 @@\n-good\n+bad\n" });
  const target = makeFixtureRoot({ "source/a.ts": "good\n" });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {cwd:target, encoding:"utf8"}).trim();
  git("init", "-q", "-b", "nightshift-target");
  git("add", ".");
  git("commit", "-qm", "base");
  const patchHash = createHash("sha256").update(readFileSync(join(root,"bug.patch"))).digest("hex");
  const seeds = Array.from({length:10}, (_, i) => ({sha:String(i), patchHash, patch:"bug.patch", path:"source/a.ts", failing:["sample"], pass:1}));
  writeJsonAtomic(join(root,"runs/overnight-manifest.json"), {base:git("rev-parse", "HEAD"), seeds});
  const entry = new URL("./overnight.js", import.meta.url).href;
  const input = `
    import { overnight } from ${JSON.stringify(entry)};
    import { readFileSync, writeFileSync } from 'node:fs';
    const root = ${JSON.stringify(root)};
    const dir = ${JSON.stringify(target)};
    const path = dir + '/source/a.ts';
    let now = Date.UTC(2026,0);
    await overnight({root, target:{root:dir,branch:'nightshift-target'}, model:'none', rehearsal:true,
      sleep:async ms=>{ now+=ms; }, scan:async()=>({status:'ok',qualityGate:'OK'}), deps:{
        now:()=>new Date(now), runTests:()=>{
          const passed = readFileSync(path,'utf8').trim()==='good';
          return {passed,exitCode:Number(!passed),files:[],output:passed?'1 test passed':'✘ [fail]: sample'};
        },
        runTirion:()=>{
          writeFileSync(path,'good\\n');
          if (process.env.KILL_REPAIR) process.kill(process.pid,'SIGKILL');
          return {exitCode:0,answer:'',stderr:''};
        }
      }});
  `;
  const child = (kill: string) => spawnSync(process.execPath, ["--input-type=module", "-"], {input, encoding:"utf8", env:{...process.env,KILL_REPAIR:kill}});
  assert.notEqual(child("1").status, 0);
  assert.equal(git("rev-list", "--count", "HEAD"), "2");
  const resumed = child("");
  assert.equal(resumed.status, 0, resumed.stderr);
  const state = JSON.parse(readFileSync(join(root,".nightshift/overnight.json"),"utf8"));
  assert.equal(state.restarts, 1);
  assert.equal(state.bugs[0].calls, 1);
  assert.equal(state.bugs[0].stage, "fixed");
  assert.equal(git("rev-list", "--count", "HEAD"), "5");
});
const fail = "✘ [fail]: methods › mixed-case\n1 test failed";
const success = { exitCode: 0, answer: "done", stderr: "" };
function fake(root = makeFixtureRoot({}), rehearsal = false) {
  let now = Date.UTC(2026, 11, 22);
  let head = "base";
  let broken = false;
  let diff = "";
  const seeds = Array.from({ length: 10 }, (_, i) => ({
    sha: `secret-${i}`, message: "secret", originalDiff: "secret diff", failing: ["methods › mixed-case"], pass: 1562,
  }));
  writeJsonAtomic(join(root, "runs/overnight-manifest.json"), { base: head, seeds });
  const commits: string[] = [];
  const pool = new ModelPool({ models: ["fake"], limits: { rpm: 100, rpd: 200, tpm: 6400, tpd: 500000 },
    now: () => now, makeProvider: () => ({ id: "fake", async generate() { return { content: "hint", usage: { totalTokens: 1200 } }; } }) as never });
  const options: Options = {
    root, rehearsal, model: "fake", pool,
    target: { root, branch: "nightshift-target", sourceDirs: ["source"], protectedPaths: [], sample: false },
    sleep: async ms => { now += ms; },
    scan: async () => ({ status: "ok", qualityGate: "OK" }),
    repository: {
      git: () => "tree", head: () => head,
      clean: parent => { assert.equal(parent, head); assert.equal(diff, ""); },
      diff: () => diff,
      prepare(parent, _index, message) {
        assert.equal(parent, head);
        assert.doesNotMatch(message, /secret/);
        if (message.startsWith("Update")) assert.equal(broken, false);
        return { parent, tree: "tree", commit: message, files: [], before: parent };
      },
      publish(tx) {
        if (head === tx.commit) return;
        head = tx.commit;
        commits.push(head);
        broken = head.startsWith("Update");
        diff = "";
      },
    },
    deps: {
      now: () => new Date(now),
      runTests: () => ({ exitCode: Number(broken), passed: !broken, files: [], output: broken ? fail : "1562 tests passed" }),
      analyze: async (_, failure) => {
        assert.equal(failure.output, fail);
        await pool.provider().generate({ messages: [] } as never);
        return { analysis: "inspect casing", model: pool.lastModel };
      },
      runTirion: ({ prompt }) => {
        assert.match(prompt, /inspect casing/);
        assert.doesNotMatch(prompt, /secret|manifest/);
        now += min;
        broken = false;
        diff = "+fix";
        return success;
      },
    },
  };
  return { options, commits };
}

test("eight isolated landings, checks through hour seven, diagnosis and diff in report", async () => {
  const { options, commits } = fake();
  const s = await overnight(options);
  assert.equal(s.bugs.length, 8);
  assert.equal(commits.length, 16);
  for (const [i, b] of s.bugs.entries()) {
    assert.equal(b.landed, s.start + 55 * i * min);
    assert.equal(b.verified, b.landed! + min);
    assert.equal(b.verdict, "match");
    assert.equal(b.usage.fake.tokens, 1200);
  }
  assert.ok(s.finished! >= s.start + 420 * min);
  assert.ok(s.checks.filter(c => c.result === "idle: 1562 passed").length > 60);
  const report = readFileSync(join(options.root, "runs", s.id, "report.md"), "utf8");
  for (const text of ["Omega (fake)", "inspect casing", "+fix", "secret diff", "1.00 min"]) assert.equal(report.split(text).length, 9);
});

test("capacity, overload and network failures back off across a restart without spending attempts", async () => {
  const { options } = fake(undefined, true);
  const repair = options.deps.runTirion;
  const times: number[] = [];
  options.deps.runTirion = input => {
    times.push(options.deps.now().getTime());
    switch (times.length) {
      case 1: return { ...success, exitCode: 1, answer: "ChatGPT is at capacity" };
      case 2: return { ...success, exitCode: 1, stderr: "server_is_overloaded; retry after 330000ms" };
      case 3: throw new Error("network error: ECONNRESET");
      case 4: return { ...success, exitCode: 1, stderr: "503 Service Unavailable" };
      default: return repair(input);
    }
  };
  options.checkpoint = s => {
    if (s.bugs[0].transientStreak === 2) throw new Error("interrupted");
  };
  await assert.rejects(overnight(options), /interrupted/);
  delete options.checkpoint;
  const s = await overnight(options);
  assert.deepEqual(times.slice(0, 5).map(t => (t - s.start) / min), [0, 1, 6.5, 17.5, 32.5]);
  assert.equal(s.bugs[0].stage, "fixed");
  assert.equal(s.bugs[0].loops, 0);
  assert.equal(s.bugs[0].unchanged, 0);
  assert.equal(s.bugs[0].retries?.length, 4);
  assert.equal(s.bugs[0].transientStreak, 0);
});

const timeout = { exitCode: 124, passed: false, files: [], output: "Test run timed out after 20 min and was stopped." };

test("a timed-out check is rerun at every stage and never counts as a failure", async () => {
  const { options } = fake(undefined, true);
  const tests = options.deps.runTests;
  let calls = 0;
  options.deps.runTests = target => ++calls % 2 ? timeout : tests(target);
  const s = await overnight(options);
  for (const label of ["baseline", "idle", "detect", "verify", "final"]) {
    assert.ok(s.checks.some(c => c.result.startsWith(`${label}: exit 124`)), label);
  }
  for (const b of s.bugs) {
    assert.equal(b.stage, "fixed");
    assert.equal(b.loops, 0);
  }
  assert.deepEqual(s.needsHuman, []);
  assert.match(readFileSync(join(options.root, "runs", s.id, "live.log"), "utf8"), /detect test check timed out \(try 1\/3\); rerunning/);
});

test("three timeouts in a row save state and stop", async () => {
  const { options } = fake(undefined, true);
  options.deps.runTests = () => timeout;
  await assert.rejects(overnight(options), /baseline test check timed out 3 times; state saved/);
  const state = JSON.parse(readFileSync(join(options.root, ".nightshift/overnight.json"), "utf8"));
  assert.equal(state.checks.length, 3);
});

test("an idle failure is rerun once, and stops the run only when the rerun fails too", async () => {
  for (const failures of [[4], [4, 5]]) {
    const { options } = fake(undefined, true);
    const tests = options.deps.runTests;
    let calls = 0;
    // Calls 1-3 are baseline, detect and verify of the first seed; call 4 is the first idle check.
    options.deps.runTests = target => failures.includes(++calls) ? { ...timeout, exitCode: 1, output: fail } : tests(target);
    if (failures.length === 1) {
      const s = await overnight(options);
      assert.ok(s.checks.some(c => c.result === "idle rerun: 1562 passed"));
      assert.ok(s.bugs.every(b => b.stage === "fixed"));
      continue;
    }
    await assert.rejects(overnight(options), /Unexpected idle failure, confirmed by a rerun; state saved/);
    const state = JSON.parse(readFileSync(join(options.root, ".nightshift/overnight.json"), "utf8"));
    assert.match(state.checks.at(-1).result, /^idle rerun: exit 1/);
  }
});

test("a clock jump far past the wait is logged and reported as possible sleep", async () => {
  const { options } = fake(undefined, true);
  const advance = options.sleep!;
  let slept = false;
  options.sleep = async ms => {
    await advance(ms);
    if (!slept) await advance(30 * min);
    slept = true;
  };
  const s = await overnight(options);
  assert.deepEqual(s.sleeps?.map(g => [g.gap / min, g.expected / min]), [[35, 5]]);
  assert.ok(s.bugs.every(b => b.stage === "fixed"));
  const dir = join(options.root, "runs", s.id);
  assert.match(readFileSync(join(dir, "live.log"), "utf8"), /possible sleep: clock jumped 35\.0 min during a 5\.0 min wait/);
  assert.match(readFileSync(join(dir, "report.md"), "utf8"), /## Possible sleep\n- \S+: clock jumped 35\.0 min during a 5\.0 min wait/);
});

test("resume every phase including quota wait and verified commit without duplicating a seed", async () => {
  const { options, commits } = fake(undefined, true);
  const repair = options.deps.runTirion;
  let quota = 3;
  options.deps.runTirion = input => quota-- > 0 ? { ...success, exitCode: 1, stderr: "429 try again in 2m" } : repair(input);
  const interrupted = new Set<string>();
  options.checkpoint = state => {
    const b = state.bugs[0];
    const stage = b.retryAt ? "quota" : b.stage;
    if (!interrupted.has(stage) && stage !== "verify") {
      interrupted.add(stage);
      throw new Error("kill");
    }
  };
  for (;;) {
    try {
      const s = await overnight(options);
      assert.equal(s.bugs.length, 2);
      assert.equal(s.bugs[0].resets.length, 3);
      assert.equal(s.bugs[0].loops, 0);
      assert.equal(s.bugs[0].verified, s.start + 7 * min);
      assert.equal(s.bugs[1].landed, s.start + 20 * min);
      assert.equal(s.finished, s.start + 45 * min);
      assert.equal(commits.length, 4);
      assert.ok(interrupted.has("commit"));
      break;
    } catch (error) {
      assert.match(String(error), /Error: kill$/);
    }
  }
});
