# Nightshift morning report

We seeded 2 bugs on purpose from ky's history, undoing real source fixes. These were not wild discoveries. Neither agent was given the manifest or upstream diffs.

M:/ky | 2026-12-22T00:56:06.237Z – 2026-12-22T01:43:03.970Z | 1 restarts

## Needs a human
Nothing.

## 8546080 Fix UTF-8 decoding of JSON error responses

**different-but-passing** (fixed); landing to verified fix: 8.17 min. 
- Landed 2026-12-22T00:56:54.175Z f25062bf2dff27e25961bb0c05305a150ca01d9d; detected 2026-12-22T00:57:40.072Z
- Repaired 2026-12-22T01:04:14.621Z; verified 2026-12-22T01:05:04.284Z e93a83dbde1889416f91acfb26dcb5256c42b820
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: qwen/qwen3.8-27b: 6 requests, 11288 tokens

Omega (none):

Error: Omega per-bug budget exhausted (30,000 tokens or 6 requests)

Tirion's diff:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index 182cf93..21b0e2f 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -181,7 +181,8 @@ const readResponseText = async (response: Response, milliseconds: number, signal
 	}
 
 	const contentType = response.headers.get('content-type') ?? '';
-	const decoder = createTextDecoder(contentType);
+	// JSON is always UTF-8 (RFC 8259), so any `charset` parameter is ignored for it.
+	const decoder = isJsonContentType(contentType) ? new TextDecoder() : createTextDecoder(contentType);
 	const chunks: string[] = [];
 	let totalBytes = 0;
```

Upstream fix:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index 3389ef8..e7396ed 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -875,7 +875,9 @@ export class Ky {
 			return undefined;
 		}
 
-		const decoder = createTextDecoder(response.headers.get('content-type') ?? '');
+		const contentType = response.headers.get('content-type') ?? '';
+		// JSON uses UTF-8 regardless of the charset parameter (RFC 8259).
+		const decoder = this.#isJsonContentType(contentType) ? new TextDecoder() : createTextDecoder(contentType);
 		const chunks: string[] = [];
 		let totalBytes = 0;
```

## 99644d0 Fix progress callbacks for empty request and response bodies (#881)

**different-but-passing** (fixed); landing to verified fix: 6.13 min. 
- Landed 2026-12-22T01:16:45.298Z 91587055655e69d245079898d140ea930fc2345f; detected 2026-12-22T01:17:35.082Z
- Repaired 2026-12-22T01:22:05.284Z; verified 2026-12-22T01:22:53.291Z 9fdab5296461ced5320e5e31fe7417928d66518d
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: qwen/qwen3.8-27b: 4 requests, 20260 tokens

Omega (none):

Error: Omega per-bug budget exhausted (30,000 tokens or 6 requests)

Tirion's diff:
```diff
diff --git a/source/utils/body.ts b/source/utils/body.ts
index 2f3e1d2..6799bfd 100644
--- a/source/utils/body.ts
+++ b/source/utils/body.ts
@@ -108,6 +108,8 @@ const withProgress = (stream: ReadableStream<Uint8Array>, totalBytes: number, on
 			if (previousChunk) {
 				transferredBytes += previousChunk.byteLength;
 				onProgress?.({percent: 1, totalBytes: transferredBytes, transferredBytes}, previousChunk);
+			} else {
+				onProgress?.({percent: 1, totalBytes: 0, transferredBytes: 0}, new Uint8Array());
 			}
 		},
 	}));
```

Upstream fix:
```diff
diff --git a/source/utils/body.ts b/source/utils/body.ts
index c3ba19c..b83d9a7 100644
--- a/source/utils/body.ts
+++ b/source/utils/body.ts
@@ -68,10 +68,9 @@ const withProgress = (stream: ReadableStream<Uint8Array>, totalBytes: number, on
 			previousChunk = currentChunk;
 		},
 		flush() {
-			if (previousChunk) {
-				transferredBytes += previousChunk.byteLength;
-				onProgress?.({percent: 1, totalBytes: Math.max(totalBytes, transferredBytes), transferredBytes}, previousChunk);
-			}
+			const finalChunk = previousChunk ?? new Uint8Array();
+			transferredBytes += finalChunk.byteLength;
+			onProgress?.({percent: 1, totalBytes: Math.max(totalBytes, transferredBytes), transferredBytes}, finalChunk);
 		},
 	}));
 };
```

## Test checks (first to last)
- 2026-12-22T00:56:53.057Z 1feef4d0: baseline: 1562 passed
- 2026-12-22T00:57:40.072Z f25062bf: detect: exit 1: http-error › HTTPError#data decodes application/json as UTF-8 regardless of charset; http-error › HTTPError#data decodes application/problem+json as UTF-8 regardless of charset
- 2026-12-22T01:05:04.067Z f25062bf: verify: 1562 passed
- 2026-12-22T01:10:55.080Z e93a83db: idle: 1562 passed
- 2026-12-22T01:16:44.067Z e93a83db: idle: 1562 passed
- 2026-12-22T01:17:35.082Z 91587055: detect: exit 1: stream › empty response body completes download progress; stream › empty request body completes upload progress
- 2026-12-22T01:22:53.062Z 91587055: verify: 1562 passed
- 2026-12-22T01:28:42.061Z 9fdab529: idle: 1562 passed
- 2026-12-22T01:34:29.058Z 9fdab529: idle: 1562 passed
- 2026-12-22T01:40:16.058Z 9fdab529: idle: 1562 passed
- 2026-12-22T01:41:53.067Z 9fdab529: final: 1562 passed

## SonarQube (ky)
{"status":"ok","qualityGate":"OK","bugs":"1","codeSmells":"1","vulnerabilities":"0","dashboardUrl":"https://sonarcloud.io/dashboard?id=ayuschmishra_ky"}
SonarQube's "main" branch for ayuschmishra_ky holds nightshift-target's code, not the repo's main: the SonarQube Cloud free plan does not return results for other branches.

## Local commits
```
9fdab52 Fix failing tests (2)
9158705 Update library implementation (2)
e93a83d Fix failing tests (1)
f25062b Update library implementation (1)
```
