# Omega-only diagnosis (live Groq), 2026-12-22 05:12–05:19 +05:30

Command: `node dist/nightshift/cli.js diagnose --from runs/proof/2026-12-22T04-25-01/failing-tests.txt --root .nightshift/diagnose-ky`
(sources: `git archive` of `nightshift-target` at `29bcac9`, i.e. the buggy code; no Tirion, no tests run)

- Written by: **qwen/qwen3.8-27b** (openai/gpt-oss-120b was out of its daily budget after one call)
- Groq: 8 qwen calls, ~40,200 tokens; 1 gpt-oss-120b call, 415 tokens
- Call 8 first failed with `tool_use_failed` (a tool call on the no-tools final turn); the retry with
  the plain-answer note succeeded.
- Against the manifest: correct root cause and fix for `ee3dec1` (retry merging in
  `source/utils/merge.ts`), matching the upstream fix. It did **not** mention `8950864` (method
  uppercasing), and its test count ("2 failures out of 9434") is wrong: 7 tests failed out of 1562.

---

## Tests: 2 failures out of 9434, 1 skipped

Both failures are in the same logical area of `test/retry.ts` and share one root cause in `source/utils/merge.ts`.

### Failing test 1
- **Name:** `retry - extending an object retry with a number keeps custom status codes` (test/retry.ts:1516)
- **Expected:** `requestCount = 3` (a 418 that is in `statusCodes` should be retried 2 times → 1 + 2 = 3 requests), then throw "I'm a Teapot".
- **Actual:** `AssertionError — Expected 1 to be 3` at line 1530. The request was attempted only once; the 418 was **not** retried.
- **Cause:** `ky.create({retry: {statusCodes: [418], delay}}).extend({retry: 2})`. The numeric `retry: 2` at the child **replaced** the parent object instead of being merged into it (the `{limit: 2}` shape), so the parent's `statusCodes: [418]` was dropped. The merged retry became a plain `{limit: 2}` with no `statusCodes`, and since 418 is not retriable by default, no retry happened.
- **Fix:** when the incoming root-level `retry` is a **number** and `returnValue[key]` is the retry object, convert the number to `{limit: <number>}` and deep-merge it into the parent object (preserving `statusCodes`, `delay`, etc.), rather than letting the generic `isNumber ? []` / non-mergeable path win.

### Failing test 2
- **Name:** `retry - extending an object retry with a number keeps shouldRetry` (test/retry.ts:1533)
- **Expected:** `requestCount = 1` and `shouldRetryCalls = 1` (the parent `shouldRetry` returning `false` is honored even after a numeric extension).
- **Actual:** `AssertionError — Expected 3 to be 1` at line 1556. Three requests were made, so the parent `shouldRetry` was **lost** (default retry ran for a 500).
- **Cause:** identical — `ky.create({retry: {delay, shouldRetry}}).extend({retry: 3}`: the number clobbered the parent object and discarded `shouldRetry`, so the default `shouldRetry` (which retries 500s) took over.
- **Fix:** same as test 1.

### Root cause (single line-level)
In `source/utils/merge.ts`, the root `retry` merge handling (the block around lines 439–457). The existing special-case at **line 448** only handles the reverse scenario —

```ts
if (isRoot && key === 'retry' && isObject(value) && ...) {
    returnValue = {...returnValue, [key]: {limit: returnValue[key]}};
}
```

i.e. *object* incoming merged onto a *number* parent. There is **no symmetrical case** for a *number* incoming merged onto an *object* parent (the tests' direction). A number is a primitive, so it never enters the `isMergeable(returnValue[key]) && isMergeable(value)` deep-merge branch at line 455, and the value is assigned as-is, replacing the whole parent retry object.

**Minimal fix:** add a mirrored branch — when `isRoot && key === 'retry' && typeof value === 'number' && isObject(returnValue[key])`, set `value = {limit: value}` so it falls through to the deep-merge at line 455, preserving the parent's `statusCodes`, `delay`, `shouldRetry`, etc. (Also note `replaceOption(3)` must keep working, so still gate on `!isReplace`.)

No files were modified; I have not written any code.
