import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * Runs `body` as an ES module in a fresh Node process whose only pending work is what the body
 * starts. An in-process test cannot catch an unreferenced timer: the test runner keeps Node alive.
 */
function runAlone(body: string) {
  const url = (name: string) => pathToFileURL(new URL(`./${name}.js`, import.meta.url).pathname.replace(/^\/(\w:)/, "$1")).href;
  const source = body.replaceAll(/"\.\/(\w[\w-]*)\.js"/g, (_, name: string) => JSON.stringify(url(name)));
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8", env, timeout: 90_000 });
}

test("a limiter wait in a process with nothing else alive finishes and exits 0", () => {
  const child = runAlone(`
    import { RateLimiter, limitProvider } from "./groq-limiter.js";
    const limiter = new RateLimiter({ rpm: 100, rpd: 100, tpm: 1000000, tpd: 1000000 });
    let calls = 0;
    const provider = {
      id: "groq:m",
      supports: ["text"],
      async generate() {
        if (++calls === 1) throw Object.assign(new Error("rate limited"), { status: 429, retryAfterMs: 700 });
        return { content: "ok", usage: { totalTokens: 1 } };
      },
    };
    const started = Date.now();
    const response = await limitProvider(provider, limiter).generate({ messages: [] });
    console.log("done", response.content, Date.now() - started >= 1000);
  `);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /done ok true/);
  assert.doesNotMatch(child.stderr, /unsettled top-level await/);
});

test("a step timeout fires even when the step's work keeps nothing alive", () => {
  const child = runAlone(`
    import { withTimeout } from "./pipeline.js";
    try {
      await withTimeout(new Promise(() => {}), 300, "Omega diagnosis");
      console.log("no timeout");
    } catch (error) {
      console.log("timed out:", error.message);
    }
  `);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /timed out: Omega diagnosis timed out after 0s/);
});
