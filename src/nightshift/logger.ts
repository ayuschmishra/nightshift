import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** "2026-12-21 06:00:20 +05:30": local time with its UTC offset, so a log reads unambiguously. */
export function localTimestamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ` +
    `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())} ` +
    `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  );
}

export type Logger = (message: string) => void;

/** Appends every line, timestamped, to `file`, and echoes it to stdout unless `echo` is false. */
export function createLogger(file: string, options: { now?: () => Date; echo?: boolean } = {}): Logger {
  mkdirSync(dirname(file), { recursive: true });
  const now = options.now ?? (() => new Date());
  return (message) => {
    const stamp = localTimestamp(now());
    const text = `${message.split(/\r?\n/).map((line) => `${stamp} ${line}`).join("\n")}\n`;
    appendFileSync(file, text);
    if (options.echo !== false) process.stdout.write(text);
  };
}
