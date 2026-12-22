import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertTargetBranch, type Target } from "./target.js";

// Do not resolve an executable from the target working directory or its PATH.
const gitBinary = process.platform === "win32" ? "C:/Program Files/Git/cmd/git.exe" : "/usr/bin/git";

export type Seed = {
  sha: string;
  message: string;
  path: string;
  patch: string;
  patchHash: string;
  failing: string[];
  fixedHash: string;
  originalDiff: string;
  pass: number;
};

export type Transition = {
  parent: string;
  tree: string;
  commit: string;
  files: string[];
  before: string;
};

/** Build commits off-branch. Publish only after the caller journals their exact IDs. */
export class Seeder {
  constructor(private readonly target: Target, private readonly home: string) {
    if (target.branch !== "nightshift-target" || target.sample) throw new Error("Expected nightshift-target");
  }

  private run(index: string | undefined, ...args: string[]) {
    assertTargetBranch(this.target);
    return execFileSync(gitBinary, ["-c", "user.name=nightshift", "-c", "user.email=nightshift@localhost", ...args], {
      cwd: this.target.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env,
    }).trimEnd();
  }

  git(...args: string[]) { return this.run(undefined, ...args); }
  head() { return this.git("rev-parse", "HEAD"); }
  clean(parent: string) {
    if (this.head() !== parent || this.git("status", "--porcelain")) throw new Error("Unexpected target HEAD or dirty tree");
  }

  diff(parent: string) {
    if (this.head() !== parent || this.git("ls-files", "--others", "--exclude-standard")) {
      throw new Error("Unexpected commit or untracked file during repair");
    }
    const names = this.git("diff", "--name-only", "--no-renames", parent);
    if (names && names.split("\n").some(path => !path.startsWith("source/"))) throw new Error("Protected file changed");
    return this.git("diff", "--binary", parent);
  }

  prepare(parent: string, index: string, message: string, change: Seed | "fix" | { restore: string }): Transition {
    const stage = (...args: string[]) => this.run(index, ...args);
    stage("read-tree", parent);
    let before = parent;
    if (change === "fix") {
      this.diff(parent);
      stage("add", "-u", "--", "source");
    } else if ("restore" in change) {
      this.diff(parent);
      stage("add", "-u", "--", "source");
      before = stage("write-tree");
      stage("read-tree", change.restore);
    } else {
      this.clean(parent);
      const patch = resolve(this.home, change.patch);
      if (createHash("sha256").update(readFileSync(patch)).digest("hex") !== change.patchHash) {
        throw new Error("Seed changed since validation");
      }
      this.git("apply", "--check", patch);
      stage("apply", "--cached", patch);
      if (!/^source\/[\w/.-]+\.ts$/.test(change.path) || stage("diff", "--cached", "--name-only", "--no-renames", parent) !== change.path) {
        throw new Error("Seed must touch its single source file");
      }
    }
    const tree = stage("write-tree");
    const files = stage("diff", "--name-only", "--no-renames", parent, tree).split("\n");
    const commit = stage("commit-tree", tree, "-p", parent, "-m", message);
    const edits = stage("diff", "--name-only", "--no-renames", parent, before).split("\n");
    return { parent, tree, commit, before, files: [...new Set([...files, ...edits].filter(Boolean))] };
  }

  publish(tx: Transition) {
    if (this.head() === tx.commit) return this.clean(tx.commit);
    this.diff(tx.parent);
    const changed = this.git("diff", "--name-only", "--no-renames", tx.parent).split("\n").filter(Boolean);
    if (changed.some(name => !tx.files.includes(name))) throw new Error("Unexpected changes while publishing");
    for (const path of changed) {
      if ([tx.tree, tx.before].every(ref => this.git("diff", "--name-only", ref, "--", path))) throw new Error(`Unexpected edit to ${path}`);
    }
    this.git("restore", `--source=${tx.tree}`, "--staged", "--worktree", "--", ...tx.files);
    this.git("update-ref", "refs/heads/nightshift-target", tx.commit, tx.parent);
    this.clean(tx.commit);
  }
}
