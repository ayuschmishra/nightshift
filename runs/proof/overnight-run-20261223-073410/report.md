# Nightshift morning report

We seeded 8 bugs on purpose from ky's history, undoing real source fixes. These were not wild discoveries. Neither agent was given the manifest or upstream diffs.

M:/ky | 2026-12-23T02:04:10.345Z – 2026-12-23T09:06:11.510Z | 0 restarts

## Needs a human
Check ky SonarQube result

## 8546080 Fix UTF-8 decoding of JSON error responses

**different-but-passing** (fixed); landing to verified fix: 3.97 min. 
- Landed 2026-12-23T02:04:54.958Z f6ca8dbfbdde375ff28257bd2a38d92eaeb36033; detected 2026-12-23T02:05:39.066Z
- Repaired 2026-12-23T02:08:08.957Z; verified 2026-12-23T02:08:53.238Z 4e9efc6c0382870b70d7ba97fa0924d57cd22fea
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 3 requests, 8017 tokens

Omega (openai/gpt-oss-120b):

**Why the tests are failing**

The two failing tests are:

```ts
HTTPError#data decodes application/json as UTF-8 regardless of charset
HTTPError#data decodes application/problem+json as UTF-8 regardless of charset
```

The test builds a response whose body is UTF‑8 JSON:

```ts
const body = {error: 'café 日本語 🌍'};
new Response(JSON.stringify(body), {
    status: 400,
    headers: {'content-type': `${contentType}; charset=iso-8859-1`}
});
```

The expectation (`t.deepEqual(error?.data, body)`) is that **the library must ignore the `charset=iso‑8859‑1` parameter for any JSON‑type `Content‑Type` and always decode the payload as UTF‑8**.  

What actually happens is:

```
error: 'cafÃ© æ—¥æœ¬èªž ðŸŒ'
```

The bytes that represent the UTF‑8 string `café 日本語 🌍` are being interpreted as ISO‑8859‑1, producing the classic “mojibake”. In other words, the library *does* honour the charset parameter and creates a `TextDecoder('iso-8859-1')`.  

The code that makes this decision lives in **`source/core/Ky.ts`** at the `createTextDecoder` function (line ≈ 121):

```ts
const createTextDecoder = (contentType: string): TextDecoder => {
    const match = /;\s*charset\s*=\s*(?:"([^"]+)"|([^;,\s]+))/i.exec(contentType);
    const charset = match?.[1] ?? match?.[2];
    if (charset) {
        try {
            return new TextDecoder(charset);
        } catch {}
    }

    return new TextDecoder();
};
```

Because a charset is found (`iso-8859-1`), the function returns a decoder for that charset, which is exactly why the JSON payload is decoded incorrectly.

**Root cause**

* The library treats JSON the same as any other mime type when it comes to charset handling.
* The HTTP spec (and the behavior expected by the tests) says that *JSON is always UTF‑8* (RFC 8259 § 8.1) and any `charset` parameter must be ignored.  
* By honoring the `charset` header, `createTextDecoder` produces the wrong Unicode string for JSON error bodies.

**Where the bug manifests**

* `createTextDecoder` → called from `readResponseText` (not shown here) → used when constructing `HTTPError.data` in the `#getResponseData` / `#parseJson` flow (around line 641‑660).

**Minimal fix**

1. Detect JSON‑type content‑types (`application/json`, `application/problem+json`, `application/*+json`, etc.) before respecting the charset.  
2. For those types always return a

Tirion's diff:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index 182cf93..73b71b5 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -181,7 +181,8 @@ const readResponseText = async (response: Response, milliseconds: number, signal
 	}
 
 	const contentType = response.headers.get('content-type') ?? '';
-	const decoder = createTextDecoder(contentType);
+	// JSON is always UTF-8 (RFC 8259), so a `charset` parameter on a JSON type is ignored.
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

**different-but-passing** (fixed); landing to verified fix: 4.23 min. 
- Landed 2026-12-23T02:59:11.787Z 7cfd9b65f41fe834c266faadcc252c3381a48c41; detected 2026-12-23T03:00:00.096Z
- Repaired 2026-12-23T03:02:38.377Z; verified 2026-12-23T03:03:25.358Z 3e7450c12e15ebcb396bbefc468d0690afa0f1e5
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 3 requests, 9323 tokens

Omega (openai/gpt-oss-120b):

**Why the tests fail**

Both tests check that a progress event is emitted **even when the request/response body is empty**.  
The expected event is

```ts
{
    progress: {percent: 1, totalBytes: 0, transferredBytes: 0},
    chunk: new Uint8Array()
}
```

The implementation that drives the progress callbacks is the `withProgress` helper in **`source/utils/body.ts`** (lines 81‑113).  

```ts
const withProgress = (stream, totalBytes, onProgress) => {
    let previousChunk: Uint8Array | undefined;
    let transferredBytes = 0;

    return stream.pipeThrough(new TransformStream({
        transform(currentChunk, controller) {
            controller.enqueue(currentChunk);

            if (previousChunk) {
                // …emit progress using previousChunk
            }
            previousChunk = currentChunk;
        },
        flush() {
            if (previousChunk) {
                transferredBytes += previousChunk.byteLength;
                onProgress?.({percent: 1, totalBytes: transferredBytes, transferredBytes},
                             previousChunk);
            }
        },
    }));
};
```

* The callback is only called **after a previous chunk exists** (`if (previousChunk)`).
* When the body is empty the stream never yields a chunk, therefore `previousChunk` stays `undefined`.
* The `flush` handler also guards with `if (previousChunk)`, so it never runs for an empty stream.
* Consequently **no progress event is emitted**, and the test diff shows an empty array (`[]`) instead of the expected object.

The same logic is used for upload streams (`streamRequest`), so the upload‑progress test fails for the same reason.

---

### Minimal fix

Emit a final progress event in `flush` **even when no chunk has been seen**.  
The event must contain an empty `Uint8Array` as the `chunk` and report `percent: 1`, `totalBytes: 0`, `transferredBytes: 0` when the total size is unknown (i.e. `totalBytes === 0`).

```ts
// source

Tirion's diff:
```diff
diff --git a/source/utils/body.ts b/source/utils/body.ts
index 2f3e1d2..3c4ee19 100644
--- a/source/utils/body.ts
+++ b/source/utils/body.ts
@@ -107,8 +107,9 @@ const withProgress = (stream: ReadableStream<Uint8Array>, totalBytes: number, on
 		flush() {
 			if (previousChunk) {
 				transferredBytes += previousChunk.byteLength;
-				onProgress?.({percent: 1, totalBytes: transferredBytes, transferredBytes}, previousChunk);
 			}
+
+			onProgress?.({percent: 1, totalBytes: transferredBytes, transferredBytes}, previousChunk ?? new Uint8Array());
 		},
 	}));
 };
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

## 8cf26e0 Fix stale array entries when merging JSON objects

**different-but-passing** (fixed); landing to verified fix: 4.08 min. 
- Landed 2026-12-23T03:54:11.254Z 60b9abeecb38aa6c306eebf4890476d752c8f921; detected 2026-12-23T03:54:55.078Z
- Repaired 2026-12-23T03:57:32.238Z; verified 2026-12-23T03:58:16.233Z 20eab292fb3ee812bc2153aeb7228b22885d384e
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 3 requests, 7751 tokens

Omega (openai/gpt-oss-120b):

**What the test is checking**

The two failing tests are part of the *json‑merging* suite.  
They create a `Ky` instance with a default `json` payload (`original`) and then
override that payload on a single request with another `json` payload
(`replacement`).  

The expectation is that the request body that the server receives is **exactly**
the `replacement` value – the default payload must be *replaced*, not merged.

```ts
// default payload (set when the Ky instance is created)
json: original          // e.g. ['old']  or {payload: ['old']}

// payload supplied to the request
json: replacement       // e.g. {value: 'new'}  or {payload: {value:'new'}}
```

The assertion

```ts
t.deepEqual(result, nested ? {payload: replacement, preserved: true} : replacement);
```

fails because the actual response still contains the element from the original
array (`0: 'old'`). In other words the deep‑merge implementation turned an
array‑into‑object merge into a *mixed* structure:

```json
// what the server actually received (simplified)
{
  "payload": {
    "0": "old",          // leftover array index
    "value": "new"
  },
  "preserved": true
}
```

So the merge algorithm is **not replacing an array with an object (or vice‑versa)**
as the spec requires – it is trying to merge them element‑by‑element.



--------------------------------------------------------------------

## 1. Where the problem lives

The culprit is the deep‑merge helper in **`source/utils/merge.ts`

Tirion's diff:
```diff
diff --git a/source/utils/merge.ts b/source/utils/merge.ts
index 342e82b..9289ea4 100644
--- a/source/utils/merge.ts
+++ b/source/utils/merge.ts
@@ -358,6 +358,10 @@ const deepMergeInternal = <T>(isRoot: boolean, ...sources: Array<Partial<T> | un
 
 			returnValue = [...returnValue, ...source];
 		} else if (isObject(source)) {
+			if (Array.isArray(returnValue)) {
+				returnValue = {};
+			}
+
 			const entries = isRoot ? getRootOptionEntries(source as Partial<Options>) : Object.entries(source);
 			for (let [key, value] of entries) {
 				const replaceState = getReplaceState(value);
```

Upstream fix:
```diff
diff --git a/source/utils/merge.ts b/source/utils/merge.ts
index 291bbbc..87af0bc 100644
--- a/source/utils/merge.ts
+++ b/source/utils/merge.ts
@@ -347,7 +347,7 @@ const deepMergeInternal = <T>(isRoot: boolean, ...sources: Array<Partial<T> | un
 					}
 				}
 
-				if (!isReplace && isMergeable(returnValue[key]) && isMergeable(value)) {
+				if (!isReplace && isMergeable(returnValue[key]) && isMergeable(value) && Array.isArray(returnValue[key]) === Array.isArray(value)) {
 					value = deepMergeInternal<unknown>(false, returnValue[key], value);
 				}
```

## 015ef95 Fix `parseJson` being ignored by `response.json()` when using `onDownloadProgress`

**different-but-passing** (fixed); landing to verified fix: 5.26 min. 
- Landed 2026-12-23T04:49:11.456Z 2ef22067a2faf37b388b1a3b6ac3ce2991932046; detected 2026-12-23T04:49:58.083Z
- Repaired 2026-12-23T04:53:38.796Z; verified 2026-12-23T04:54:27.283Z 6b7861db83caaddf1456e40ae7fdd4ab078fb66e
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 4 requests, 11453 tokens

Omega (openai/gpt-oss-120b):

**What the tests are checking**

| Test | What it expects | What it actually got |
|------|----------------|----------------------|
| *parseJson option with response.json() and onDownloadProgress* | `response.json()` must run the user‑supplied `parseJson` function, i.e. the resulting object must contain the extra property added by the function. | The extra property is missing – the default `JSON.parse` was used. |
| *parseJson receives the request and the streamed response with onDownloadProgress* | The `parseJson` callback receives a **parseContext** whose `request.url` points at the original request URL. | `parseContext?.request` is `undefined` (the test sees `undefined` instead of the URL). |
| *parseJson option is kept by response.clone()* | Calling `response.clone().json()` must behave exactly like `response.json()` – the custom `parseJson` must survive the clone. | The clone falls back to the built‑in parser, so the extra field is missing. |
| *redirected progress clones retain metadata and use their own parser response context* | When a redirect occurs Ky creates a “progress clone” of the response. The clone must keep the original metadata (`type === 'basic'`) **and** it must have its own parser context, therefore the parser‑related hook (`parserResponses`) must be called twice (once for the original response and once for the clone). | The parser hook is called only once (`parserResponses.length === 0`), meaning the clone never went through the JSON parser. |

All four failures trace back to the same root problem: **the response‑cloning logic discards the information that ties a response to the request and the `parseJson` option**. Because Ky creates a new `ResponsePromise` for every `clone()` (including the internal “progress clone” that is created when a download‑progress hook is present), the newly‑created promise is built **without** the original request reference and without the custom `parseJson` function. Consequently:

* the default `response.json()` implementation (`response.json()`) is used,
* the `parseContext` object passed to `parseJson` is missing its `request` field,
* the custom `parseJson` function is not attached to the clone, and
* any hooks that rely on the parser (e.g. the `parserResponses` array in the *response‑consumption* test) are never invoked for the clone.

**Where the bug lives**

The buggy behaviour is in **`source/core/Ky.ts`**, specifically in the private method that creates a cloned `ResponsePromise`. The relevant fragment (excerpted from the file around line 425) shows the flow for body‑reading:

```ts
425: if (type !== 'json') {
426:     return ky.#raceBodyRead(async () => response[type](), response);
427: }
428:
429: const text = await ky.#raceBodyRead(async () => response.text(), response) as string;
430: const request = ky.#getResponseRequest(response);
431: // … parseJson is called here …
```

When Ky creates a *clone* (either the public `response.clone()` or the internal “progress clone” created when `onDownloadProgress` is supplied), the code that builds the new `ResponsePromise` **does not copy**:

* `ky.#options.parseJson` (the user‑provided parser),
* the original request object that `#getResponseRequest` later extracts.

Because `#getResponseRequest` works by reading the `request` property stored on the original `Response` (or on the internal `ResponsePromise`), the clone ends up with `request === undefined`. The parser therefore never runs, and the `parseContext` that the test inspects is empty.

The exact spot where the clone is created can be found a few lines above the snippet shown in the test output (search for `clone()` inside `Ky.ts`). It looks roughly like:

```ts
private #cloneResponse(response: Response, request: Request): ResponsePromise {
    const clone = response.clone();               // native clone
    // … create a new ResponsePromise that resolves to `clone`
    // but the new promise is built with the **current** Ky options

Tirion's diff:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index b589c12..3ae28dd 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -678,8 +678,7 @@ export class Ky {
 			}
 
 			const progressResponse = streamResponse(response, this.#options.onDownloadProgress);
-			this.#setResponseRequest(progressResponse, this.#getResponseRequest(response));
-			return progressResponse;
+			return this.#decorateResponse(this.#setResponseRequest(progressResponse, this.#getResponseRequest(response)));
 		}
 
 		return response;
```

Upstream fix:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index 0e7f4bd..ee764f1 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -277,9 +277,10 @@ export class Ky {
 					throw new Error('Streams are not supported in your environment. `ReadableStream` is missing.');
 				}
 
-				const progressResponse = response.clone();
+				const progressResponse = streamResponse(response.clone(), ky.#options.onDownloadProgress);
+				ky.#setResponseRequest(progressResponse, ky.#getResponseRequest(response));
 				ky.#cancelResponseBody(response);
-				return streamResponse(progressResponse, ky.#options.onDownloadProgress);
+				return ky.#decorateResponse(progressResponse);
 			}
 
 			return response;
```

## 0f2e281 Fix a stale timeout timer aborting the retried attempt when a custom `fetch` throws synchronously

**different-but-passing** (fixed); landing to verified fix: 4.15 min. 
- Landed 2026-12-23T05:44:11.440Z 7f5a2a3841f4940f78a34f857beaf1f5235b5505; detected 2026-12-23T05:45:02.079Z
- Repaired 2026-12-23T05:47:32.970Z; verified 2026-12-23T05:48:20.264Z 08318b21210e1bc499539df6b0c8d05683eb5da4
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 3 requests, 9158 tokens

Omega (openai/gpt-oss-120b):

**What the tests are checking**

Both tests exercise the same scenario:

1. A first fetch attempt fails **synchronously** (the custom `fetch` implementation throws a `TypeError` before it even returns a Promise).
2. Ky is configured with a `timeout` of *100 ms* and a retry (`limit: 1`).
3. The retry is started **after** the synchronous error is caught.
4. The test then checks that the **AbortSignal of the retried request has *not* been aborted** (`retriedRequestSignalAborted` must be `false`).

The second test adds a tiny extra step – the retry reads its body after a short `delay(80)` – but the essential expectation is identical: the timeout that belongs to the *first* attempt must not abort the *second* attempt.

Both tests fail because the retry’s `request.signal.aborted` is `true`. The abort comes from the `AbortController` that Ky creates for the whole request and passes to the `timeout()` helper. The controller is being aborted **by the timeout that was set for the first attempt**, even though that attempt never actually performed a network request.

---

## Why the abort happens – the root cause

### The timeout helper (`source/utils/timeout.ts`)

```ts
// 21
return await new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => {
        timedOut = true;
        abortController?.abort();          // <‑‑ aborts the shared controller
        reject(new TimeoutError(request));
    }, options.timeout);

    // 31
    const {fetch} = options;
    fetch(request, init).then(response => {
        clearTimeout(timeoutId);
        …
        resolve(response);
    }).catch(error => {
        clearTimeout(timeoutId);
        reject(error);
    });
});
```

The logic works fine **when `fetch` returns a Promise

Tirion's diff:
```diff
diff --git a/source/utils/timeout.ts b/source/utils/timeout.ts
index 371359a..a0d5f75 100644
--- a/source/utils/timeout.ts
+++ b/source/utils/timeout.ts
@@ -44,6 +44,7 @@ export default async function timeout(
 			});
 		});
 	} catch (error) {
+		clearTimeout(timeoutId);
 		throw error;
 	}
 }
```

Upstream fix:
```diff
diff --git a/source/utils/timeout.ts b/source/utils/timeout.ts
index 7b8cd13..b64a10a 100644
--- a/source/utils/timeout.ts
+++ b/source/utils/timeout.ts
@@ -12,21 +12,22 @@ export default async function timeout(
 	abortController: AbortController | undefined,
 	options: TimeoutOptions,
 ): Promise<Response> {
-	return new Promise((resolve, reject) => {
-		const timeoutId = setTimeout(() => {
-			if (abortController) {
-				abortController.abort();
-			}
+	let timeoutId: ReturnType<typeof setTimeout> | undefined;
 
-			reject(new TimeoutError(request));
-		}, options.timeout);
+	try {
+		return await new Promise((resolve, reject) => {
+			timeoutId = setTimeout(() => {
+				if (abortController) {
+					abortController.abort();
+				}
 
-		void options
-			.fetch(request, init)
-			.then(resolve)
-			.catch(reject)
-			.then(() => {
-				clearTimeout(timeoutId);
-			});
-	});
+				reject(new TimeoutError(request));
+			}, options.timeout);
+
+			// A synchronous throw rejects the promise, and `finally` still clears the timer so it cannot abort a later retry attempt.
+			options.fetch(request, init).then(resolve).catch(reject);
+		});
+	} finally {
+		clearTimeout(timeoutId);
+	}
 }
```

## 0f2de47 Fix `json` option keeping the content-type inherited from a `Request` input body

**match** (fixed); landing to verified fix: 5.13 min. 
- Landed 2026-12-23T06:39:11.532Z 9d4c9225c720d82951bd5efe361a2d3b537beee4; detected 2026-12-23T06:39:59.084Z
- Repaired 2026-12-23T06:43:32.049Z; verified 2026-12-23T06:44:19.280Z 36fd89baa4827990e59084815afa839f1cd533c8
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 4 requests, 12780 tokens

Omega (openai/gpt-oss-120b):

**What the test is checking**

```ts
// Input is a Request that already has a body of type text/plain
const headers = await ky(
    new Request(server.url, {method: 'POST', body: 'plain'}), // <-- inherits `content‑type: text/plain;charset=UTF‑8`
    {json: {foo: true}}                                    // <-- we also ask ky to send JSON
).json<IncomingHttpHeaders>();

t.is(headers['content-type'], 'application/json');
```

The expectation is that the **`json` option should always force the request’s
`Content‑Type` header to be `application/json`**, even when the request object we
are wrapping already carries a different `Content‑Type`. The test fails because
the header that finally reaches the server is still `text/plain;charset=UTF-8`.

---

### Where the behaviour comes from

The relevant code lives in **`source/core/Ky.ts`** (around line 553, shown in the
excerpt you posted):

```ts
// 1️⃣  Detect if the user explicitly set a Content‑Type in `options.headers`
const userProvidedContentType =
    options.headers !== undefined && mergeHeaders({}, options.headers).has('content-type');

... // later, after the request has been normalised

// 2️⃣  Apply the `json` option
if (this.#options.json !== undefined) {
    this.#options.body = this.#options.stringifyJson?.(this.#options.json) ??
                         JSON.stringify(this.#options.json);
    // <-- this line is the problem
    this.#options.headers.set(
        'content-type',
        this.#options.headers.get('content-type') ?? 'application/json'
    );
}
```

* **Step 1** only looks at `options.headers`.  
  It **does not consider the headers that came from the input `Request`**.  
  When we pass a `Request` whose `Content‑Type` is *text/plain*, those headers
  are already merged into `this.#options.headers` **before** we reach step 2.

* **Step 2** tries to set a default `Content‑Type` **only if the header is not
  already present** (`this.#options.headers.get('content-type') ?? …`).  
  Because the merged header already contains *text/plain*, the `??` branch is
  never taken and the header stays unchanged.

Consequently the request that reaches the server still carries the original
`text/plain;charset=UTF-8` header, and the test observes the wrong value.

---

### Why the current “user‑provided” detection is insufficient

The intention of `userProvidedContentType` is to *skip* automatic overrides when
the caller explicitly set a custom `Content‑Type` via `options.headers`.  
That logic is correct, but the subsequent `json` handling must *ignore* the
`Content‑Type` that was inherited from an existing `Request`. Otherwise the
`json` shortcut is silently disabled whenever a wrapped request already has a
body (which is exactly the scenario exercised by the failing test).

---

### Minimal fix

1. **Detect the “user‑provided” flag once, before the request headers are
   merged** – that part can stay unchanged (it already checks `options.headers`).

2. **When applying the `json` option, override the header *unless* the user
   explicitly supplied one**.** In other words, treat the inherited header as
   non‑user‑provided and replace it with `application/json`.

A single‑line change does the job:

```ts
// Before (original)
this.#options.headers.set('content-type', this.#options

Tirion's diff:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index 6fc56b1..3ae28dd 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -554,7 +554,9 @@ export class Ky {
 
 		if (this.#options.json !== undefined) {
 			this.#options.body = this.#options.stringifyJson?.(this.#options.json) ?? JSON.stringify(this.#options.json);
-			this.#options.headers.set('content-type', this.#options.headers.get('content-type') ?? 'application/json');
+			if (!userProvidedContentType) {
+				this.#options.headers.set('content-type', 'application/json');
+			}
 		}
 
 		// To provide correct form boundary, Content-Type header should be deleted when creating Request from another Request with FormData/URLSearchParams body
```

Upstream fix:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index 7c32fd2..7c118a0 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -427,14 +427,18 @@ export class Ky {
 			this.#options.duplex = 'half';
 		}
 
+		// A `Request` input's headers are already merged in, so only a content-type from `options.headers` counts as user-provided.
+		const userProvidedContentType = options.headers && new globalThis.Headers(options.headers as HeadersInit).has('content-type');
+
 		if (this.#options.json !== undefined) {
 			this.#options.body = this.#options.stringifyJson?.(this.#options.json) ?? JSON.stringify(this.#options.json);
-			this.#options.headers.set('content-type', this.#options.headers.get('content-type') ?? 'application/json');
+			if (!userProvidedContentType) {
+				this.#options.headers.set('content-type', 'application/json');
+			}
 		}
 
 		// To provide correct form boundary, Content-Type header should be deleted when creating Request from another Request with FormData/URLSearchParams body
 		// Only delete if user didn't explicitly provide a custom content-type
-		const userProvidedContentType = options.headers && new globalThis.Headers(options.headers as HeadersInit).has('content-type');
 		if (
 			this.#input instanceof globalThis.Request
 			&& ((supportsFormData && this.#options.body instanceof globalThis.FormData) || this.#options.body instanceof URLSearchParams)
```

## 91ea8a9 Fix a search parameter removed with `undefined` staying in the input URL when a later layer re-adds it

**match** (fixed); landing to verified fix: 5.25 min. 
- Landed 2026-12-23T07:34:11.427Z 9edc22a48e4210d15982b33f26df0a447c1aa9b7; detected 2026-12-23T07:34:58.079Z
- Repaired 2026-12-23T07:38:39.357Z; verified 2026-12-23T07:39:26.253Z 7f7c378b403773dc367e4da084847a9d5fb90c4b
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 4 requests, 13128 tokens

Omega (openai/gpt-oss-120b):

**What the tests are checking**

All three failing tests exercise the same situation:

1. An *initial* request URL already contains a query string (`?page=5…`).
2. The client is created with a **layer that deletes** the key (`page: undefined` or `extend({searchParams:{page:undefined}})`).
3. A later layer **re‑adds** the same key with a new value (`page: '2'`).

The expected result is that the final request URL contains the *re‑added* value (`page=2`).  
The actual result is that the key is still removed, leaving the original value (`page=5`) or nothing at all. In the test output the array returned by `url.searchParams.getAll('page')` is `['5']` (or empty) while the expectation is `['2']`.

**Where the logic lives**

The behaviour is implemented in two places:

| File / line | Responsibility |
|-------------|-----------------|
| `source/core/Ky.ts` – `applySearch` (around line 289) | Takes the `searchParams` option supplied to a request and merges it with the URL that already contains a query string.  It handles plain objects, strings and `URLSearchParams`. |
| `source/utils/merge.ts` – `appendSearchParameters` (around line 257) | Merges two *layers* of search‑parameter objects when `ky.extend()` is used. It creates a new `URLSearchParams` (`result`) and keeps a `deleted` `Set<string>` that records keys that have been marked for deletion (i.e. an `undefined` value). The comment in the source even admits the bug:  

> “Deleted keys stay marked even when a later layer re‑adds the key, so the key is still removed from the input URL before the re‑added value is appended.”

The comment is exactly the description of the failing behaviour.

**Why the tests fail**

* When the first layer (`page: undefined`) is processed, `appendSearchParameters` adds the key name to `deleted`.
* When the second layer (`page: '2'`) is processed, the code **never removes that key from `deleted`**, it only appends the new value to `result`.
* Afterwards, `applySearch` (or the final `URLSearchParams` handling) loops over `deleted` and calls `deleteSearchParameter(url, key)`, which strips the key from the original request URL **before** the newly‑appended value is ever added.
* Consequently the final URL ends up without the re‑added key, and the tests see the old value (`5`) or nothing.

**Minimal fix**

We need to make `appendSearchParameters` forget a key as soon as a later layer supplies a concrete value for it. The easiest, safest change is to clear the entry from the `deleted` set whenever we append a value for that key.

```ts
// source/utils/merge.ts
const appendSearchParameters = (target: any, source: any): URLSearchParams => {
    const result: MarkedSearchParameters = new URLSearchParams();
    // Deleted keys stay marked even when a later layer re-adds the key,
    // so the key is still removed from the input URL before the re-added value is appended.
    const deleted = new Set<string>();

    for (const input of [target, source]) {
        if (input instanceof URLSearchParams) {
            const inputDeleted = (input as MarkedSearchParameters)[deletedParametersSymbol];
            if (inputDeleted) {
                for (const key of inputDeleted) {
                    result.delete(key);
                    deleted.add(key);
                }
            }

            for (const [key, value] of input.entries()) {
                // *** NEW: if we are about to add a value for a key that was previously deleted,
                // ***      we must forget that deletion.
                if (deleted.has(key)) {
                    deleted.delete(key);
                }
                result.append(key, value);
            }
        } else if (Array.isArray(input)) {
            // (unchanged – array handling already respects deletions)
            …
        } else if (input && typeof input === 'object') {
            // plain‑object handling (undefined → delete, otherwise append)
            for (const [key, value] of Object.entries(input)) {
                if (value === undefined) {
                    result.delete(key);
                    deleted.add(key);
                } else {


Tirion's diff:
```diff
diff --git a/source/utils/merge.ts b/source/utils/merge.ts
index 35b2afc..9289ea4 100644
--- a/source/utils/merge.ts
+++ b/source/utils/merge.ts
@@ -314,7 +314,6 @@ const appendSearchParameters = (target: any, source: any): URLSearchParams => {
 					deleted.add(key);
 				} else {
 					result.append(key, String(entry));
-					deleted.delete(key);
 				}
 			}
 		} else {
```

Upstream fix:
```diff
diff --git a/source/utils/merge.ts b/source/utils/merge.ts
index 401cba8..8aa234f 100644
--- a/source/utils/merge.ts
+++ b/source/utils/merge.ts
@@ -182,6 +182,7 @@ export const deletedParametersSymbol = Symbol('deletedParameters');
 
 const appendSearchParameters = (target: any, source: any): URLSearchParams => {
 	const result = new URLSearchParams() as URLSearchParams & {[deletedParametersSymbol]?: Set<string>};
+	// Deleted keys stay marked even when a later layer re-adds the key, so the key is still removed from the input URL before the re-added value is appended.
 	const deleted = new Set<string>();
 
 	for (const input of [target, source]) {
@@ -190,11 +191,7 @@ const appendSearchParameters = (target: any, source: any): URLSearchParams => {
 		}
 
 		if (input instanceof URLSearchParams) {
-			for (const [key, value] of input.entries()) {
-				result.append(key, value);
-				deleted.delete(key);
-			}
-
+			// A merged `URLSearchParams` already applied its own deletions before any re-added entries, so its deletions only apply to what was merged before it.
 			const inputDeleted = (input as any)[deletedParametersSymbol] as Set<string> | undefined;
 			if (inputDeleted) {
 				for (const key of inputDeleted) {
@@ -202,6 +199,10 @@ const appendSearchParameters = (target: any, source: any): URLSearchParams => {
 					deleted.add(key);
 				}
 			}
+
+			for (const [key, value] of input.entries()) {
+				result.append(key, value);
+			}
 		} else if (Array.isArray(input)) {
 			for (const pair of input) {
 				if (!Array.isArray(pair) || pair.length !== 2) {
@@ -209,7 +210,6 @@ const appendSearchParameters = (target: any, source: any): URLSearchParams => {
 				}
 
 				result.append(String(pair[0]), String(pair[1]));
-				deleted.delete(String(pair[0]));
 			}
 		} else if (isObject(input)) {
 			for (const [key, value] of Object.entries(input)) {
@@ -218,7 +218,6 @@ const appendSearchParameters = (target: any, source: any): URLSearchParams => {
 					deleted.add(key);
 				} else {
 					result.append(key, String(value));
-					deleted.delete(key);
 				}
 			}
 		} else {
@@ -226,7 +225,6 @@ const appendSearchParameters = (target: any, source: any): URLSearchParams => {
 			const parameters = new URLSearchParams(input);
 			for (const [key, value] of parameters.entries()) {
 				result.append(key, value);
-				deleted.delete(key);
 			}
 		}
 	}
```

## fa9f6a7 Fix `context` being `undefined` in `init` hooks

**different-but-passing** (fixed); landing to verified fix: 2.28 min. 
- Landed 2026-12-23T08:29:11.648Z 8de91396eb33b82fdd4f16260799e438f87df5cf; detected 2026-12-23T08:30:05.072Z
- Repaired 2026-12-23T08:30:41.721Z; verified 2026-12-23T08:31:28.253Z 091fe869f55f845a44ee9cba2c8e9b43957d7911
- Tirion: 1 calls, 0 loops; quota waits until: none
- Temporary service failures, retry deadlines: none
- Groq: openai/gpt-oss-120b: 1 requests, 2144 tokens; qwen/qwen3.8-27b: 1 requests, 3170 tokens

Omega (qwen/qwen3.8-27b):

**Root Cause**
The test fails because the `context` option is not initialized as an empty object (`{}`) within the clone of the options passed to `init` hooks. Instead, it remains `undefined`. The test's assertion `options.context!['fromInit'] = true` causes a `TypeError` because JavaScript cannot set properties on `undefined`.

**Source Location**
`source/core/Ky.ts`, inside the `cloneInitHookOptions` function (around line 340).

**Explanation**
In `Ky.create` (around line 361), the code determines which options to pass to `init` hooks:
```typescript
const initHookOptions = initHooks.length > 0 ? cloneInitHookOptions(options) : options;
```
When `init` hooks exist, it calls `cloneInitHookOptions`. The purpose of this function is to create a snapshot of the options so that mutations made inside `init` hooks (especially `context`) do not pollute the shared defaults or leak across subsequent requests.

However, the standard option normalization (which explicitly sets `context: options.context ?? {}`) happens later, inside the `Ky` constructor (around line 497). The `cloneInitHookOptions` function likely performs a shallow clone or specific deep clone of properties like `headers`, `hooks`, `retry`, etc., but it **does not** apply the default `context: {}`. Consequently, if `options.context` was originally `undefined` (as in the test case), the object passed to the `init` hooks has `context: undefined`.

The test `context defaults to empty object in init hooks` relies on the documented behavior that `context` is always an object, allowing hooks to safely add properties. Since the code fails to default it before passing to hooks, the assertion fails.

**Minimal Fix**
Modify `cloneInitHookOptions` in `source/core/Ky.ts` to ensure `context` is initialized to an empty object if it is not already a non-array object.

```typescript
// Inside cloneInitHookOptions in source/core/Ky.ts
function cloneInitHookOptions(options: Options): InitOptions {
	const clonedOptions = {
		// ... existing clone logic ...
	};
	
	// Ensure context is an object for init hooks
	if (!isNonArrayObject(options.context)) {
		clonedOptions.context = {};
	} 
	// else keep existing context (or clone it if deep cloning is required for isolation)
	
	return clonedOptions;
}
```

Alternatively, if `cloneInitHookOptions` returns a standard object where you can comfortably add defaults before returning, simply add:
```typescript
clonedOptions.context = options.context ?? {};
```
(Ensure this doesn't violate any existing deep-cloning logic for the context object itself if context isolation is a concern, but the primary requirement is that it is not `undefined`).

Tirion's diff:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index 37435ed..264be51 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -342,7 +342,7 @@ function cloneInitHookOptions(options: Options): InitOptions {
 		...options,
 		// `headers` starts as a plain object with lowercase names in `init` hooks, so hooks can add headers in place even when none were provided.
 		headers: mergeHeaderContainers({}, options.headers ?? {}),
-		context: options.context && {...options.context},
+		context: options.context === undefined ? {} : options.context && {...options.context},
 		// Deep-clone so init-hook mutations to nested values do not leak across requests, matching the nested `retry` cloning below.
 		json: cloneDeep(options.json),
 		searchParams: cloneSearchParameters(options.searchParams),
```

Upstream fix:
```diff
diff --git a/source/core/Ky.ts b/source/core/Ky.ts
index a918625..d44a146 100644
--- a/source/core/Ky.ts
+++ b/source/core/Ky.ts
@@ -126,7 +126,8 @@ function cloneInitHookOptions(options: Options): Options {
 	const clonedOptions: Options = {
 		...options,
 		json: cloneShallow(options.json),
-		context: cloneShallow(options.context)!,
+		// `context` is documented to always be an object in every hook, including `init`.
+		context: cloneShallow(options.context) ?? {},
 		headers: cloneShallow(options.headers)!,
 		searchParams: cloneSearchParametersForInitHook(options.searchParams),
 	};
```

## Test checks (first to last)
- 2026-12-23T02:04:54.056Z 1feef4d0: baseline: 1562 passed
- 2026-12-23T02:05:39.066Z f6ca8dbf: detect: exit 1: http-error › HTTPError#data decodes application/json as UTF-8 regardless of charset; http-error › HTTPError#data decodes application/problem+json as UTF-8 regardless of charset
- 2026-12-23T02:08:53.064Z f6ca8dbf: verify: 1562 passed
- 2026-12-23T02:14:38.059Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T02:20:22.058Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T02:26:08.053Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T02:31:56.071Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T02:37:44.064Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T02:43:35.072Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T02:49:24.061Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T02:55:14.105Z 4e9efc6c: idle: 1562 passed
- 2026-12-23T03:00:00.096Z 7cfd9b65: detect: exit 1: stream › empty response body completes download progress; stream › empty request body completes upload progress
- 2026-12-23T03:03:25.066Z 7cfd9b65: verify: 1562 passed
- 2026-12-23T03:09:11.067Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:14:55.063Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:20:39.060Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:26:23.058Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:32:07.050Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:37:47.051Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:43:31.048Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:49:15.049Z 3e7450c1: idle: 1562 passed
- 2026-12-23T03:54:55.078Z 60b9abee: detect: exit 1: main › json merging replaces arrays with objects; main › json merging replaces arrays with objects in nested properties
- 2026-12-23T03:58:16.060Z 60b9abee: verify: 1562 passed
- 2026-12-23T04:04:03.067Z 20eab292: idle: 1562 passed
- 2026-12-23T04:09:51.068Z 20eab292: idle: 1562 passed
- 2026-12-23T04:15:40.069Z 20eab292: idle: 1562 passed
- 2026-12-23T04:21:29.064Z 20eab292: idle: 1562 passed
- 2026-12-23T04:27:18.059Z 20eab292: idle: 1562 passed
- 2026-12-23T04:33:07.078Z 20eab292: idle: 1562 passed
- 2026-12-23T04:38:54.069Z 20eab292: idle: 1562 passed
- 2026-12-23T04:44:42.058Z 20eab292: idle: 1562 passed
- 2026-12-23T04:49:58.082Z 2ef22067: detect: exit 1: main › parseJson option with response.json() and onDownloadProgress; main › parseJson receives the request and the streamed response with onDownloadProgress; main › parseJson option is kept by response.clone(); response-consumption › redirected progress clones retain metadata and use their own parser response context
- 2026-12-23T04:54:27.064Z 2ef22067: verify: 1562 passed
- 2026-12-23T05:00:16.055Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:06:04.065Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:11:52.060Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:17:40.071Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:23:28.066Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:29:16.073Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:35:03.064Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:40:49.062Z 6b7861db: idle: 1562 passed
- 2026-12-23T05:45:02.079Z 7f5a2a38: detect: exit 1: fetch › the timeout of a synchronously throwing attempt does not abort a retried attempt that reads its body late; fetch › the timeout of a synchronously throwing attempt does not abort the retried attempt
- 2026-12-23T05:48:20.060Z 7f5a2a38: verify: 1562 passed
- 2026-12-23T05:54:08.082Z 08318b21: idle: 1562 passed
- 2026-12-23T05:59:54.056Z 08318b21: idle: 1562 passed
- 2026-12-23T06:05:40.065Z 08318b21: idle: 1562 passed
- 2026-12-23T06:11:26.058Z 08318b21: idle: 1562 passed
- 2026-12-23T06:17:12.065Z 08318b21: idle: 1562 passed
- 2026-12-23T06:22:58.065Z 08318b21: idle: 1562 passed
- 2026-12-23T06:28:44.061Z 08318b21: idle: 1562 passed
- 2026-12-23T06:34:30.061Z 08318b21: idle: 1562 passed
- 2026-12-23T06:39:59.084Z 9d4c9225: detect: exit 1: headers › json option overrides `content-type` inherited from a Request input body
- 2026-12-23T06:44:19.057Z 9d4c9225: verify: 1562 passed
- 2026-12-23T06:50:07.056Z 36fd89ba: idle: 1562 passed
- 2026-12-23T06:55:53.063Z 36fd89ba: idle: 1562 passed
- 2026-12-23T07:01:39.055Z 36fd89ba: idle: 1562 passed
- 2026-12-23T07:07:25.067Z 36fd89ba: idle: 1562 passed
- 2026-12-23T07:13:11.051Z 36fd89ba: idle: 1562 passed
- 2026-12-23T07:18:57.048Z 36fd89ba: idle: 1562 passed
- 2026-12-23T07:24:43.059Z 36fd89ba: idle: 1562 passed
- 2026-12-23T07:30:29.068Z 36fd89ba: idle: 1562 passed
- 2026-12-23T07:34:58.079Z 9edc22a4: detect: exit 1: main › re-adding a key after an earlier deletion still removes it from the input URL; main › re-adding a key after an earlier deletion through .extend() still removes it from the input URL; main › merging a URLSearchParams layer that deleted and re-added a key keeps the re-added value
- 2026-12-23T07:39:26.053Z 9edc22a4: verify: 1562 passed
- 2026-12-23T07:45:14.065Z 7f7c378b: idle: 1562 passed
- 2026-12-23T07:51:00.064Z 7f7c378b: idle: 1562 passed
- 2026-12-23T07:56:47.064Z 7f7c378b: idle: 1562 passed
- 2026-12-23T08:02:33.062Z 7f7c378b: idle: 1562 passed
- 2026-12-23T08:08:19.067Z 7f7c378b: idle: 1562 passed
- 2026-12-23T08:14:05.064Z 7f7c378b: idle: 1562 passed
- 2026-12-23T08:19:51.061Z 7f7c378b: idle: 1562 passed
- 2026-12-23T08:25:37.057Z 7f7c378b: idle: 1562 passed
- 2026-12-23T08:30:05.072Z 8de91396: detect: exit 1: context › context defaults to empty object in init hooks
- 2026-12-23T08:31:28.053Z 8de91396: verify: 1562 passed
- 2026-12-23T08:37:16.069Z 091fe869: idle: 1562 passed
- 2026-12-23T08:43:02.056Z 091fe869: idle: 1562 passed
- 2026-12-23T08:48:48.066Z 091fe869: idle: 1562 passed
- 2026-12-23T08:54:34.068Z 091fe869: idle: 1562 passed
- 2026-12-23T09:00:20.054Z 091fe869: idle: 1562 passed
- 2026-12-23T09:04:57.057Z 091fe869: final: 1562 passed

## Possible sleep
None detected.

## SonarQube (ky)
{"status":"ok","qualityGate":"ERROR","bugs":"1","codeSmells":"1","vulnerabilities":"0","dashboardUrl":"https://sonarcloud.io/dashboard?id=ayuschmishra_ky"}
SonarQube's "main" branch for ayuschmishra_ky holds nightshift-target's code, not the repo's main: the SonarQube Cloud free plan does not return results for other branches.

## Local commits
```
091fe86 Fix failing tests (8)
8de9139 Update library implementation (8)
7f7c378 Fix failing tests (7)
9edc22a Update library implementation (7)
36fd89b Fix failing tests (6)
9d4c922 Update library implementation (6)
08318b2 Fix failing tests (5)
7f5a2a3 Update library implementation (5)
6b7861d Fix failing tests (4)
2ef2206 Update library implementation (4)
20eab29 Fix failing tests (3)
60b9abe Update library implementation (3)
3e7450c Fix failing tests (2)
7cfd9b6 Update library implementation (2)
4e9efc6 Fix failing tests (1)
f6ca8db Update library implementation (1)
```
