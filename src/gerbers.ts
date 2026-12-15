import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { runKicadCli } from "./kicad.js";

/**
 * Layers plotted to Gerber. Inner layers the board doesn't have are skipped by
 * kicad-cli. Paste layers are needed by the assembler to cut the stencils.
 */
const GERBER_LAYERS =
  "F.Cu,B.Cu,In1.Cu,In2.Cu,In3.Cu,In4.Cu,In5.Cu,In6.Cu," +
  "F.Silkscreen,B.Silkscreen,F.Mask,B.Mask,F.Paste,B.Paste,Edge.Cuts";

/**
 * Extensions every finished set must contain (Protel names as kicad-cli writes
 * them). Checked before zipping so a partial export never gets packaged.
 */
const REQUIRED_OUTPUTS: [string, string][] = [
  [".gtl", "F.Cu"], [".gbl", "B.Cu"],
  [".gts", "F.Mask"], [".gbs", "B.Mask"],
  [".gtp", "F.Paste"], [".gbp", "B.Paste"],
  [".gto", "F.Silkscreen"], [".gbo", "B.Silkscreen"],
  [".gm1", "Edge.Cuts"], [".drl", "drill"],
];

export interface GerberSetArgs {
  cli: string;
  pcbFile: string;
  /** Emptied first, then filled with the gerber and drill files. */
  gerberDir: string;
  /** Replaced if it exists. */
  zipFile: string;
  /** File-name base kicad-cli uses (the .kicad_pcb name without extension). */
  srcBase: string;
  /** File-name base after renaming, e.g. the git hash. */
  destBase: string;
  /** --define-var arguments (GIT_HASH / GIT_TAG). */
  defineVars: string[];
}

/** Gerbers + drill for one board file, renamed, checked for completeness and zipped. Exits on failure. */
export async function exportGerberSet(a: GerberSetArgs): Promise<void> {
  mkdirSync(a.gerberDir, { recursive: true });
  console.log("Cleaning gerber directory...");
  for (const f of readdirSync(a.gerberDir)) {
    rmSync(join(a.gerberDir, f), { recursive: true, force: true });
  }

  const gerberExit = await runKicadCli(a.cli, [
    "pcb", "export", "gerbers", a.pcbFile,
    "--output", a.gerberDir,
    ...a.defineVars,
    "--no-netlist",
    "--layers", GERBER_LAYERS,
    "--exclude-refdes",
    "--exclude-value",
    "--subtract-soldermask",
    // Refill zones whose fill is stale, so unsaved refills never ship.
    "--check-zones",
  ]);
  if (gerberExit !== 0) {
    console.error(`Error: Gerber export failed (exit ${gerberExit})`);
    process.exit(1);
  }
  const drillExit = await runKicadCli(a.cli, [
    "pcb", "export", "drill", a.pcbFile,
    "--output", a.gerberDir,
  ]);
  if (drillExit !== 0) {
    console.error(`Error: Drill export failed (exit ${drillExit})`);
    process.exit(1);
  }
  console.log(`Gerber files generated successfully in ${a.gerberDir}`);

  // Remove .gbrjob files (not needed for manufacturing)
  console.log("Removing .gbrjob files...");
  for (const f of readdirSync(a.gerberDir)) {
    if (f.endsWith(".gbrjob")) unlinkSync(join(a.gerberDir, f));
  }

  console.log(`Renaming gerber files to use ${a.destBase}...`);
  renameGerbers(a.gerberDir, a.srcBase, a.destBase);

  // Refuse to package an incomplete set.
  const files = readdirSync(a.gerberDir);
  const missing = REQUIRED_OUTPUTS.filter(
    ([ext]) => !files.some((f) => f.endsWith(ext)),
  ).map(([, layer]) => layer);
  if (missing.length > 0) {
    console.error(`Error: missing outputs for: ${missing.join(", ")}`);
    process.exit(1);
  }

  // `zip` adds to an existing archive, so remove any old one first; otherwise
  // files from an earlier run at the same name stay inside.
  const zipFile = resolve(a.zipFile);
  rmSync(zipFile, { force: true });
  console.log(`Creating zip file: ${a.zipFile}`);
  const zip = spawnSync("zip", ["-r", zipFile, "."], {
    cwd: a.gerberDir,
    stdio: "inherit",
  });
  if (zip.status !== 0) {
    console.error("Error: Failed to create zip file");
    process.exit(1);
  }
  console.log(`Zip file created successfully: ${a.zipFile}`);
}

function renameGerbers(gerberDir: string, srcBase: string, destBase: string) {
  for (const file of readdirSync(gerberDir)) {
    let newName: string | undefined;
    if (file.startsWith(`${srcBase}-`)) {
      // e.g. board-name-In1_Cu.g1
      newName = `${destBase}.${file.slice(`${srcBase}-`.length)}`;
    } else if (file.startsWith(`${srcBase}.`)) {
      // e.g. board-name.drl
      newName = `${destBase}.${file.slice(`${srcBase}.`.length)}`;
    } else {
      continue;
    }
    renameSync(join(gerberDir, file), join(gerberDir, newName));
    console.log(`Renamed ${file} to ${newName}`);
  }
}
