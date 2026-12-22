import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Target } from "./target.js";
import { extractFailures, pinnedEvidence } from "./trim.js";

function clip(text: string, bytes: number): string {
  const data = Buffer.from(text);
  if (data.length <= bytes) return text;
  while (bytes > 0 && (data[bytes] & 0xc0) === 0x80) bytes--;
  return data.toString("utf8", 0, bytes);
}

// Never open a path supplied by a stack trace. Match it against regular files
// discovered under the same directories available to the analyst instead.
function* files(root: string, dirs: string[]): Generator<string> {
  let remaining = 5000;
  function* walk(path: string): Generator<string> {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      if (--remaining < 0) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const file = path ? `${path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) yield* walk(file);
      if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(file)) yield file;
    }
  }
  for (const dir of dirs) {
    try {
      const path = relative(root, resolve(root, dir));
      const parts = path.split(sep);
      if (isAbsolute(path) || parts[0] === "..") continue;
      if (parts.some((_, i) => lstatSync(join(root, ...parts.slice(0, i + 1))).isSymbolicLink())) continue;
      yield* walk(parts.join("/"));
    } catch { /* A missing directory should not prevent diagnosis. */ }
  }
}

function linesOf(root: string, path: string): string[] {
  try {
    const file = join(root, path);
    if (lstatSync(file).size <= 256_000) return readFileSync(file, "utf8").split(/\r?\n/);
  } catch { /* File disappeared or isn't readable. */ }
  return [];
}

function words(text: string): string[] {
  const split = text.replace(/([a-z])([A-Z])/g, "$1 $2");
  return [...new Set(`${text} ${split}`.toLowerCase().match(/[a-z][a-z0-9]{2,}/g))];
}

type Snippet = { path: string; start: number; text: string };

function testBody(path: string, lines: string[], line: number): Snippet {
  const test = /^\s*(?:it|test)(?:\.\w+)*\s*\(/;
  let start = line;
  while (start > Math.max(0, line - 35) && !test.test(lines[start])) start--;
  let end = line + 1;
  while (end < Math.min(lines.length, line + 9) && !test.test(lines[end])) end++;
  return { path, start, text: lines.slice(start, end).join("\n").trimEnd() };
}

/** Rank overlapping code windows by distinctive terms shared with the failures. */
function ranked(root: string, dirs: string[], weights: Map<string, number>, frames: Set<string>) {
  const windows: (Snippet & { hits: Map<string, number>; score: number })[] = [];
  const frequency = new Map<string, number>();
  let budget = 4_000_000;
  for (const path of files(root, dirs)) {
    const lines = linesOf(root, path);
    budget -= lines.reduce((n, line) => n + line.length + 1, 0);
    if (budget < 0 || windows.length >= 10_000) break;
    // Documentation often repeats the exact test wording without showing the implementation.
    let comment = false;
    const tokens = lines.map(line => {
      if (/^\s*\/\*/.test(line)) comment = true;
      if (comment) {
        if (line.includes("*/")) comment = false;
        return [];
      }
      return /^\s*\/\//.test(line) ? [] : words(line).filter(w => weights.has(w));
    });
    for (let start = 0; start < lines.length; start += 8) {
      const hits = new Map<string, number>();
      for (const word of tokens.slice(start, start + 28).flat()) hits.set(word, (hits.get(word) ?? 0) + 1);
      const frame = lines.slice(start, start + 28).some((_, i) => frames.has(`${path}:${start + i + 1}`));
      if (!hits.size && !frame) continue;
      for (const word of hits.keys()) frequency.set(word, (frequency.get(word) ?? 0) + 1);
      // Include a little trailing context when a match starts near the end of the window.
      windows.push({ path, start, text: lines.slice(start, start + 34).join("\n"), hits, score: frame ? 1000 : 0 });
    }
  }
  for (const window of windows) {
    for (const [word, count] of window.hits) {
      window.score += weights.get(word)! * Math.log(1 + windows.length / frequency.get(word)!) * Math.min(3, count);
    }
  }
  return windows.sort((a, b) => b.score - a.score);
}

export function initialEvidence(root: string, target: Pick<Target, "sourceDirs" | "protectedPaths">, output: string): string {
  let result = clip(pinnedEvidence(output), 4000);
  const failures = extractFailures(output);
  if (!failures.length) return result;
  const weights = new Map<string, number>();
  const frames = new Set<string>();
  for (const { name, message, stack } of failures) {
    for (const word of words(name)) weights.set(word, 4);
    for (const word of words(message.join("\n"))) if (!weights.has(word)) weights.set(word, 2);
    for (const line of [...stack, ...message]) {
      const match = /([^\s(]+\.[cm]?[jt]sx?):(\d+)/.exec(line.replaceAll("\\", "/"));
      if (!match) continue;
      const file = match[1].replace(/^file:\/\/(?=\/)/, "").replace(/^\/(?=[a-z]:\/)/i, "");
      const path = isAbsolute(file) ? relative(root, file).split(sep).join("/") : file.replace(/^\.\//, "");
      frames.add(`${path}:${match[2]}`);
    }
  }
  const tests = target.protectedPaths.filter(p => p.endsWith("/"));
  const snippets: Snippet[] = [];
  for (const path of files(root, tests)) {
    for (const frame of frames) {
      const [file, number] = frame.split(/:(?=\d+$)/);
      if (file !== path) continue;
      const lines = linesOf(root, path);
      const line = Number(number) - 1;
      if (line < 0 || line >= lines.length) continue;
      const body = testBody(path, lines, line);
      snippets.push(body);
      for (const word of words(body.text)) if (!weights.has(word)) weights.set(word, 1);
      if (snippets.length === 3) break;
    }
    if (snippets.length === 3) break;
  }
  function append({ path, start, text }: Snippet, limit: number) {
    result += clip(`\n\n${path}:${start + 1}\n${text}`, Math.min(limit, 6500 - Buffer.byteLength(result)));
  }
  for (const test of snippets) append(test, Math.min(900, Math.floor(1600 / snippets.length)));
  for (const source of ranked(root, target.sourceDirs, weights, frames)) {
    if (Buffer.byteLength(result) > 6200) break;
    if (snippets.some(s => s.path === source.path && Math.abs(s.start - source.start) < 24)) continue;
    snippets.push(source);
    append(source, 1500);
  }
  return result;
}
