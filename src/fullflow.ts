import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { runKicadCli } from "./kicad.js";
import { nonExcludedViolations } from "./erc.js";
import { generateBom, generatePos } from "./generators.js";
import { exportGerberSet } from "./gerbers.js";

const GERBVIEW =
  "/Applications/KiCad/KiCad.app/Contents/Applications/gerbview.app/Contents/MacOS/gerbview";

export interface FullFlowArgs {
  cli: string;
  pcbFile: string;
  schFile: string;
  proFile: string;
  outputDir: string;
  boardDir: string;
  boardName: string;
  gitHash: string;
  gitTag: string;
  noInspection: boolean;
}

export async function runFullFlow(a: FullFlowArgs): Promise<void> {
  const gerberDir = join(a.outputDir, "gerbers");
  const defineVars = [
    "--define-var", `GIT_HASH=${a.gitHash}`,
    "--define-var", `GIT_TAG=${a.gitTag}`,
  ];

  // --- ERC ---
  console.log("Running ERC check...");
  const ercJson = join(a.outputDir, "erc_report.json");
  const ercExit = await runKicadCli(a.cli, [
    "sch", "erc", a.schFile,
    ...defineVars,
    "--severity-error",
    "--exit-code-violations",
    "--format", "json",
    "--output", ercJson,
  ]);

  if (ercExit !== 0) {
    const { count, details } = nonExcludedViolations(ercJson, a.proFile);
    if (count > 0) {
      console.error(
        `❌ Error: ERC check failed with ${count} non-excluded violation(s):`,
      );
      for (const d of details) console.error(d);
      cleanup(ercJson);
      process.exit(1);
    } else {
      console.log(
        "⚠️  ERC reported violations but all are excluded in project settings (kicad-cli bug #17004). Continuing.",
      );
    }
  }
  cleanup(ercJson);

  // --- DRC ---
  // Refill zones in memory (the board file is not saved) so DRC checks the
  // same copper that the Gerber export below plots.
  console.log("Running DRC check (zones refilled)...");
  const drcReport = join(a.outputDir, `${a.boardName}-drc.rpt`);
  const drcExit = await runKicadCli(a.cli, [
    "pcb", "drc", a.pcbFile,
    ...defineVars,
    "--severity-error",
    "--exit-code-violations",
    "--refill-zones",
    "--output", drcReport,
  ]);
  if (drcExit !== 0) {
    console.error(
      "❌ Error: DRC check failed. Please fix design rule violations before generating gerber files.",
    );
    console.error(`DRC report written to: ${drcReport}`);
    process.exit(1);
  }
  console.log(`✅ DRC check passed. Generating gerber files for ${a.boardName}...`);

  // --- BOM (best-effort) ---
  const bomCode = await generateBom(a.cli, a.schFile, a.outputDir, a.boardName);
  if (bomCode !== 0) {
    console.log("⚠️  Warning: BOM generation failed, continuing with gerbers...");
  }

  // --- Pick-and-place (best-effort) ---
  const posCode = await generatePos(a.cli, a.pcbFile, a.outputDir, a.boardName);
  if (posCode !== 0) {
    console.log(
      "⚠️  Warning: Pick-and-place generation failed, continuing with gerbers...",
    );
  }

  // --- Gerbers + drill, renamed to the git hash, checked and zipped ---
  const zipFile = join(a.outputDir, `${a.gitHash}.zip`);
  await exportGerberSet({
    cli: a.cli,
    pcbFile: a.pcbFile,
    gerberDir,
    zipFile,
    srcBase: a.boardName,
    destBase: a.gitHash,
    defineVars,
  });

  // Open GerbView unless suppressed.
  if (!a.noInspection) {
    if (existsSync(GERBVIEW)) {
      console.log("Opening gerber files in GerbView for inspection...");
      const child = spawn(GERBVIEW, [resolve(zipFile)], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } else {
      console.log(`GerbView not found at ${GERBVIEW} - skipping automatic opening`);
    }
  }
}

function cleanup(path: string) {
  try {
    rmSync(path, { force: true });
  } catch {
    /* ignore */
  }
}
