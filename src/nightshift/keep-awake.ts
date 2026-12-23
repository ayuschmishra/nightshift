import { spawn, type ChildProcess } from "node:child_process";

/**
 * Asks Windows not to go to sleep while this process runs, through a helper PowerShell process that
 * holds SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) and exits
 * when this process does. The display stays on too, because Modern Standby begins when the screen
 * turns off. No setting changes; closing the lid still follows the power plan. Elsewhere does nothing.
 */
export function keepAwake(): ChildProcess | undefined {
  if (process.platform !== "win32") return undefined;
  const script = [
    "Add-Type -Namespace Nightshift -Name Power -MemberDefinition",
    "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
    "| Out-Null;",
    "[Nightshift.Power]::SetThreadExecutionState(0x80000003) | Out-Null;",
    `while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 30 }`,
  ].join(" ");
  // An absolute path, so a writable PATH entry cannot substitute another program.
  const windir = process.env.SystemRoot ?? "C:\\Windows";
  const powershell = `${windir}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
  return child;
}

/** Parses "6h", "15m", "90s" or "1h30m" into milliseconds. */
export function parseDuration(text: string): number {
  const match = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text.trim());
  if (!match || !text.trim() || match.slice(1).every((part) => part === undefined)) {
    throw new Error(`Invalid duration "${text}": use for example 6h, 15m, 90s or 1h30m`);
  }
  const [, h = "0", m = "0", s = "0"] = match;
  const ms = (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000;
  if (ms <= 0) throw new Error(`Duration "${text}" must be positive`);
  return ms;
}
