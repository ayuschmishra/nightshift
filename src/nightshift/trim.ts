import { normalizeTestOutput, summarizeTests } from "./report.js";

/** Hard cap on the test output sent to Omega. */
export const MAX_FAILURE_TOKENS = 2000;
/** Stack lines kept per failing test. */
export const MAX_STACK_LINES = 15;
/** Message lines (assertion text, diff, error dump) kept per failing test. */
const MAX_MESSAGE_LINES = 25;

/** The same rough rate the Groq limiter estimates with: about four characters per token. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const STACK_LINE = /^\s*(?:at\s|›\s)/;
/** Lines that end one failing test's details in node --test or ava output. */
const BLOCK_END = /^\s*(?:─+|ℹ \w+ \d+|test at |✖ |✘ |## |\d+ tests? (?:passed|failed)|\.\.\.\[truncated\])/;

export type FailureDetail = { name: string; message: string[]; stack: string[] };

/** The details printed under each failing test: its name, its message lines and its stack. */
export function extractFailures(output: string): FailureDetail[] {
  output = normalizeTestOutput(output);
  const lines = output.split(/\r?\n/);
  const failures: FailureDetail[] = [];
  const names = new Set(summarizeTests(output).failing);
  for (const name of names) {
    // The details follow the last line that names the test (the first is the one-line summary).
    let start = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      const named =
        line === name ||
        line === `## ${name}` ||
        line.startsWith(`✖ ${name}`) ||
        line.endsWith(`› ${name}`);
      if (named) {
        start = i;
        break;
      }
    }
    const message: string[] = [];
    const important: string[] = [];
    const stack: string[] = [];
    for (let i = start + 1; start >= 0 && i < lines.length; i++) {
      const line = lines[i];
      if (BLOCK_END.test(line) || names.has(line.trim())) break;
      if (!line.trim()) continue;
      if (STACK_LINE.test(line)) {
        if (stack.length < MAX_STACK_LINES) stack.push(line.trim());
      } else if (IMPORTANT.test(line) && important.length < MAX_MESSAGE_LINES) {
        important.push(line.trimEnd());
      } else if (message.length < MAX_MESSAGE_LINES) {
        message.push(line.trimEnd());
      }
    }
    failures.push({ name, message: [...important, ...message].slice(0, MAX_MESSAGE_LINES), stack });
  }
  return failures;
}

const IMPORTANT = /(?:^\s*(?:[-+] |Difference |(?:actual|expected|message|method|code|error):))|\b\w*Error\b|!==|Request failed with status/i;

/** Keep all names ahead of detail so a large dump cannot crowd out a second failure. */
export function pinnedEvidence(output: string): string {
  output = normalizeTestOutput(output);
  const failures = extractFailures(output);
  const cap = 4000;
  if (!failures.length) return trimFailureOutput(output, cap / 4);
  const names = failures.map(({ name }) => `- ${name}`).join("\n");
  // A saved, condensed run can have an orphaned error in its raw tail after [truncated].
  const tail = output.split("...[truncated]").slice(1).join("\n");
  const errors = tail.split(/\r?\n/).filter((line) => /message:|Request failed with status|\b\w*Error:/i.test(line));
  const header = [names, ...new Set(errors.map((line) => line.trim()))].join("\n");
  const room = Math.max(0, Math.floor((cap - header.length) / failures.length) - 1);
  const details = failures.map(({ name, message, stack }) => {
    const frame = stack.find((line) => /[\\/]test[\\/]/.test(line));
    return [`## ${name}`, frame, ...message].filter(Boolean).join("\n").slice(0, room);
  });
  return [header, ...details].join("\n").slice(0, cap);
}

function lastLines(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `...[truncated]\n${text.slice(-maxChars)}`;
}

/**
 * Cuts test output down to its failing tests: each one's name, message and first
 * MAX_STACK_LINES stack lines, within `maxTokens`. Tests that do not fit are counted, not sent.
 * Output with no recognizable failing test (a build error, say) keeps its last lines.
 */
export function trimFailureOutput(output: string, maxTokens: number = MAX_FAILURE_TOKENS): string {
  const maxChars = maxTokens * 4;
  const failures = extractFailures(output);
  if (failures.length === 0) return lastLines(output.trim(), maxChars - 20);

  const summary = summarizeTests(output);
  const header =
    `${failures.length} failing test(s)` +
    (summary.tests === undefined ? "" : ` out of ${summary.tests}`) +
    ":";
  const parts = [header];
  let used = header.length;
  let omitted = 0;
  const reserve = 60; // room for the "omitted" note
  for (const failure of failures) {
    const entry = [`\n## ${failure.name}`, ...failure.message, ...failure.stack].join("\n");
    const room = maxChars - reserve - used;
    if (entry.length <= room) {
      parts.push(entry);
      used += entry.length + 1;
    } else if (room > 200 && parts.length === 1) {
      // The first test alone is too long: send what fits of it rather than nothing.
      parts.push(`${entry.slice(0, room - 20)}\n...[truncated]`);
      used = maxChars - reserve;
    } else {
      omitted++;
    }
  }
  if (omitted > 0) parts.push(`\n...and ${omitted} more failing test(s) omitted to fit the token cap.`);
  return parts.join("\n").slice(0, maxChars);
}
