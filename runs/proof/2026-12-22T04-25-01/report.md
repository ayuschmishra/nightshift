# Nightshift morning report

**2 of 2 bugs fixed; run done: every test passes.**

- Target: M:/ky (branch nightshift-target)
- Started: 2026-12-22 04:25:01 +05:30
- Finished: 2026-12-22 04:26:39 +05:30 (1.6 min)
- Loops: 1
- Ended: done: every test passes

## Needs a human

Nothing.

## Bugs

| Bug | Fixed | Loops taken | Verdict |
| --- | --- | --- | --- |
| 8950864 Fix mixed-case standard `method` values not being uppercased | yes | 1 | match |
| ee3dec1 Fix extending an object `retry` with a number dropping the other retry options | yes | 1 | different-but-passing |

### 8950864 Fix mixed-case standard `method` values not being uppercased

Verdict: **match**

Tirion's diff:

```diff
--- a/source/utils/normalize.ts
+++ b/source/utils/normalize.ts
@@ -4,7 +4,7 @@
 import {isNonArrayObject, isNonNegativeNumber} from './is.js';
 
 export const normalizeRequestMethod = (input: string): string =>
-	requestMethods.includes(input as RequestHttpMethod) ? input.toUpperCase() : input;
+	requestMethods.includes(input.toLowerCase() as RequestHttpMethod) ? input.toUpperCase() : input;
 
 const caseInsensitiveMethods = new Set<string>([...requestMethods, 'options', 'trace']);
```

Original fix:

```diff
diff --git a/source/utils/normalize.ts b/source/utils/normalize.ts
index e05cbe4..c335dbb 100644
--- a/source/utils/normalize.ts
+++ b/source/utils/normalize.ts
@@ -3,7 +3,7 @@ import type {RetryOptions} from '../types/retry.js';
 import type {HttpMethod, InternalOptions, RequestHttpMethod} from '../types/options.js';
 
 export const normalizeRequestMethod = (input: string): string =>
-	requestMethods.includes(input as RequestHttpMethod) ? input.toUpperCase() : input;
+	requestMethods.includes(input.toLowerCase() as RequestHttpMethod) ? input.toUpperCase() : input;
 
 const retryMethods: HttpMethod[] = ['get', 'put', 'head', 'delete', 'options', 'trace', 'query'];
```

### ee3dec1 Fix extending an object `retry` with a number dropping the other retry options

Verdict: **different-but-passing**

Tirion's diff:

```diff
--- a/source/utils/merge.ts
+++ b/source/utils/merge.ts
@@ -447,6 +447,8 @@
 				// happens to contain a `retry` key (e.g. a `json` request body).
 				if (isRoot && key === 'retry' && isObject(value) && !isReplace && typeof returnValue[key] === 'number') {
 					returnValue = {...returnValue, [key]: {limit: returnValue[key]}};
+				} else if (isRoot && key === 'retry' && typeof value === 'number' && !isReplace && isNonArrayObject(returnValue[key])) {
+					value = {limit: value};
 				}
 
 				if (isRoot && key === 'retry' && isPlainObject(value) && (isReplace || !isMergeable(returnValue[key]))) {
```

Original fix:

```diff
diff --git a/source/utils/merge.ts b/source/utils/merge.ts
index 3ae37b2..401cba8 100644
--- a/source/utils/merge.ts
+++ b/source/utils/merge.ts
@@ -310,11 +310,17 @@ const deepMergeInternal = <T>(isRoot: boolean, ...sources: Array<Partial<T> | un
 
 				// `retry` accepts a number as shorthand for `{limit: number}`. Expand it before
 				// merging so extending a numeric `retry` with an object keeps the limit instead
-				// of dropping it (e.g. `ky.create({retry: 3}).extend({retry: {methods: ['get']}})`).
+				// of dropping it (e.g. `ky.create({retry: 3}).extend({retry: {methods: ['get']}})`),
+				// and extending an object `retry` with a number keeps the other options
+				// (e.g. `ky.create({retry: {methods: ['post']}}).extend({retry: 3})`).
 				// Scoped to the root options level so it never rewrites nested user data that
 				// happens to contain a `retry` key (e.g. a `json` request body).
-				if (isRoot && key === 'retry' && isObject(value) && !isReplace && typeof returnValue[key] === 'number') {
-					returnValue = {...returnValue, [key]: {limit: returnValue[key]}};
+				if (isRoot && key === 'retry' && !isReplace) {
+					if (isObject(value) && typeof returnValue[key] === 'number') {
+						returnValue = {...returnValue, [key]: {limit: returnValue[key]}};
+					} else if (typeof value === 'number' && isObject(returnValue[key])) {
+						value = {limit: value};
+					}
 				}
 
 				if (!isReplace && isMergeable(returnValue[key]) && isMergeable(value)) {
```

## Tests

- Before: failed (exit 1), 7 failed
- After: passed, 1562 tests, 1562 passed, 0 failed

## SonarQube (ky)

| When | Gate | Bugs | Code smells |
| --- | --- | --- | --- |
| Before | skipped: SONAR_TOKEN is not set | | |
| After | skipped: SONAR_TOKEN is not set | | |

Note: SonarQube's "main" branch for ayuschmishra_ky holds nightshift-target's code, not the repo's main: the SonarQube Cloud free plan does not return results for other branches.

## Models and calls

- Groq: 1 requests, 415 tokens
  - openai/gpt-oss-120b: 1 requests, 415 tokens
  - qwen/qwen3.8-27b: 0 requests, 0 tokens
  - openai/gpt-oss-20b: 0 requests, 0 tokens
- Tirion: 1 call(s), 0 failed, 0 changed nothing

## Loops

| # | Started | Outcome | Omega model | Tirion | Changed | Failing after |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 2026-12-22 04:25:01 +05:30 | repaired | none (Omega analysis failed: Model provider groq:openai/gpt-oss-120b failed: 400 {"error":{"message":"Parsing failed. The model generated output that could not be parsed. Please adjust your prompt. See 'failed_generation' for more details.","type":"invalid_request_error","code":"output_parse_failed","failed_generation":"Many failing tests related to retry logic. Need to inspect source for retry handling."}}
) | exit 0 | source/utils/merge.ts, source/utils/normalize.ts | 0 |
