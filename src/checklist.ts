import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Pre-order checklist: runs python/checklist.py with KiCad's own Python (it
 * needs the pcbnew module) and prints what it finds. Everything is a
 * warning; the exit code is 0 whenever the checks ran.
 */

const KICAD_PYTHON_CANDIDATES = [
  "/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3",
  "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe",
  "C:\\Program Files\\KiCad\\9.0\\bin\\python.exe",
];

const MAX_ITEMS = 15;

interface Check {
  title: string;
  hint: string;
  items: string[];
  /** Items are bare refs: print them as one wrapped list. */
  refs?: boolean;
}

interface Report {
  checks: Check[];
  notes: string[];
}

function canImportPcbnew(python: string): boolean {
  const r = spawnSync(python, ["-c", "import pcbnew"], { stdio: "ignore" });
  return !r.error && r.status === 0;
}

/** KiCad's Python: $GENFAB_KICAD_PYTHON, the KiCad install, or a python3 that has pcbnew. */
export function findKicadPython(): string | null {
  const fromEnv = process.env["GENFAB_KICAD_PYTHON"];
  if (fromEnv) return fromEnv;
  for (const p of KICAD_PYTHON_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return canImportPcbnew("python3") ? "python3" : null;
}

function scriptPath(): string {
  // dist/src/checklist.js -> <package>/python/checklist.py
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [join(here, "..", "..", "python"), join(here, "..", "python")]) {
    const f = join(p, "checklist.py");
    if (existsSync(f)) return f;
  }
  return join(here, "..", "..", "python", "checklist.py");
}

export function runChecklist(pcbFile: string, gitHash: string, gitTag: string): number {
  const python = findKicadPython();
  if (!python) {
    console.error(
      "Error: KiCad's Python (with the pcbnew module) was not found. " +
        "Set GENFAB_KICAD_PYTHON to its path.",
    );
    return 1;
  }

  console.log("Running pre-order checklist...");
  const started = Date.now();
  const r = spawnSync(python, [scriptPath(), pcbFile, gitHash, gitTag], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);

  let report: Report;
  try {
    report = JSON.parse(r.stdout) as Report;
  } catch {
    const err = (r.stderr ?? "")
      .split("\n")
      .filter((l) => l && !l.startsWith("Fontconfig") && !l.includes("create wxApp"))
      .slice(-10)
      .join("\n");
    console.error(`Error: the checklist script failed (${r.error?.message ?? `exit ${r.status}`}).`);
    if (err) console.error(err);
    return 1;
  }

  for (const c of report.checks) {
    console.log(`\n⚠  ${c.title} (${c.items.length})${c.hint ? `\n   ${c.hint}` : ""}`);
    if (c.refs) {
      for (const line of wrap(c.items.join(", "), 76)) console.log(`   ${line}`);
      continue;
    }
    for (const item of c.items.slice(0, MAX_ITEMS)) console.log(`   - ${item}`);
    if (c.items.length > MAX_ITEMS) console.log(`   ... and ${c.items.length - MAX_ITEMS} more`);
  }
  for (const n of report.notes) console.log(`\nNote: ${n}`);

  const total = report.checks.reduce((n, c) => n + c.items.length, 0);
  console.log(
    total === 0
      ? `\n✅ Checklist: nothing to review (${secs} s).`
      : `\nChecklist: ${total} warning(s) in ${report.checks.length} group(s) (${secs} s). None of them block the build.`,
  );
  return 0;
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}
