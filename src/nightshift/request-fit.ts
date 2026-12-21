import type { RateLimits } from "./groq-limiter.js";

/** Tokens kept free for the model's reply inside each model's per-minute token limit. */
export const OUTPUT_RESERVE_TOKENS = 1024;
/** Share of the per-minute token limit one request may use, input and reply together. */
const REQUEST_SHARE = 0.9;
/** A tool result is never cut shorter than this many characters. */
const MIN_TOOL_CHARS = 400;

export const OMITTED_TOOL_RESULT = "[older tool result omitted to fit the token cap]";
const CUT_NOTE = "\n...[cut to fit the token cap]";

/** The most input tokens one request may carry under these limits: 90% of the per-minute cap less the reply. */
export function requestBudget(limits: Pick<RateLimits, "tpm">): number {
  return Math.max(512, Math.floor(limits.tpm * REQUEST_SHARE) - OUTPUT_RESERVE_TOKENS);
}

type Msg = { role: string; content: unknown; toolCalls?: unknown[] } & Record<string, unknown>;
type Req = { messages?: Msg[]; tools?: unknown } & Record<string, unknown>;

/** About four characters per token, over everything sent: messages (system prompt, history, tool results) and tool schemas. */
export function requestTokens(request: Req): number {
  return Math.ceil((JSON.stringify(request.messages ?? []).length + JSON.stringify(request.tools ?? []).length) / 4);
}

export class RequestTooLargeError extends Error {
  override name = "RequestTooLargeError";
}

const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));

export type FitResult<T> = { request: T; tokens: number; before: number; omitted: number; cut: number };

/**
 * Shrinks a whole model request to `maxTokens`: first older turns' tool results are replaced by a
 * note (the newest turn's results stay), then the longest remaining tool results are cut from
 * the end, then the system prompt. The system prompt's start, the first user message and every
 * tool call are always kept, so the conversation stays valid. Throws when nothing more can go.
 */
export function fitRequest<T extends Req>(request: T, maxTokens: number): FitResult<T> {
  const before = requestTokens(request);
  if (before <= maxTokens || !request.messages) {
    return { request, tokens: before, before, omitted: 0, cut: 0 };
  }
  const messages: Msg[] = request.messages.map((message) => ({ ...message }));
  const fitted = { ...request, messages } as T;
  const over = () => requestTokens(fitted) - maxTokens;
  let omitted = 0;
  let cut = 0;

  // 1. Older turns: everything before the newest assistant message that called tools.
  let newestTurn = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant" && (messages[i].toolCalls?.length ?? 0) > 0) {
      newestTurn = i;
      break;
    }
  }
  for (let i = 0; i < newestTurn && over() > 0; i++) {
    if (messages[i].role === "tool" && messages[i].content !== OMITTED_TOOL_RESULT) {
      messages[i].content = OMITTED_TOOL_RESULT;
      omitted++;
    }
  }

  // 2. Cut the longest tool results (newest included) until the request fits.
  for (let guard = 0; guard < 50 && over() > 0; guard++) {
    let longest = -1;
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role !== "tool") continue;
      const length = text(messages[i].content).length;
      if (length > MIN_TOOL_CHARS + CUT_NOTE.length && (longest < 0 || length > text(messages[longest].content).length)) {
        longest = i;
      }
    }
    if (longest < 0) break;
    const body = text(messages[longest].content).replace(CUT_NOTE, "");
    const keep = Math.max(MIN_TOOL_CHARS, body.length - over() * 4 - 200);
    messages[longest].content = `${body.slice(0, keep)}${CUT_NOTE}`;
    cut++;
  }

  // 3. Last resort: the system prompt's tail.
  const system = messages.find((message) => message.role === "system");
  if (over() > 0 && system) {
    const body = text(system.content);
    system.content = `${body.slice(0, Math.max(MIN_TOOL_CHARS, body.length - over() * 4 - 200))}${CUT_NOTE}`;
    cut++;
  }

  const tokens = requestTokens(fitted);
  if (tokens > maxTokens) {
    throw new RequestTooLargeError(
      `model request is ${tokens} tokens after trimming (from ${before}), over the ${maxTokens}-token cap`,
    );
  }
  return { request: fitted, tokens, before, omitted, cut };
}
