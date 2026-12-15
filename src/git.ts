import { spawnSync } from "node:child_process";

/** Run git inside `dir` so results don't depend on the caller's cwd. */
function git(dir: string, args: string[]) {
  return spawnSync("git", args, { cwd: dir, encoding: "utf8" });
}

/** Short hash (uppercased) of the last commit that touched the board dir. */
export function gitHash(boardDir: string): string {
  const res = git(boardDir, ["log", "-1", "--format=%h", "--", "."]);
  return (res.stdout ?? "").trim().toUpperCase();
}

/** Exact tag on HEAD, or "NO_TAG" when HEAD is not tagged. */
export function gitTag(boardDir: string): string {
  const res = git(boardDir, ["describe", "--tags", "--exact-match"]);
  if (res.status === 0) {
    const tag = (res.stdout ?? "").trim();
    if (tag) return tag;
  }
  return "NO_TAG";
}

/** Files that define the board. Changes to anything else (outputs, docs) don't make the outputs stale. */
const DESIGN_FILE =
  /(\.kicad_pcb|\.kicad_sch|\.kicad_pro|\.kicad_dru|\.kicad_sym|\.kicad_mod|fp-lib-table|sym-lib-table)$/;

/**
 * Design files in the board dir that differ from the last commit
 * (modified, staged or deleted; untracked files are ignored). Paths are relative to the
 * board dir. Returns null when the dir is not in a git work tree.
 */
export function dirtyDesignFiles(boardDir: string): string[] | null {
  // Porcelain paths are relative to the repo root; strip the board dir prefix.
  const pre = git(boardDir, ["rev-parse", "--show-prefix"]);
  if (pre.status !== 0) return null;
  const prefix = (pre.stdout ?? "").trim();
  const res = git(boardDir, [
    "status", "--porcelain=v1", "-z", "--untracked-files=no", "--", ".",
  ]);
  if (res.status !== 0) return null;
  const files: string[] = [];
  const entries = (res.stdout ?? "").split("\0");
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    const code = e.slice(0, 2);
    const full = e.slice(3);
    const path = full.startsWith(prefix) ? full.slice(prefix.length) : full;
    // Renames/copies carry the original path as the next NUL-separated entry.
    if (code.includes("R") || code.includes("C")) i++;
    if (path.startsWith("outputs/")) continue;
    if (DESIGN_FILE.test(path)) files.push(path);
  }
  return files;
}
