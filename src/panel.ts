import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runKicadCli } from "./kicad.js";
import { exportGerberSet } from "./gerbers.js";

export interface PanelFlowArgs {
  cli: string;
  boardDir: string;
  boardName: string;
  gitHash: string;
  gitTag: string;
  /** Layouts to build (e.g. ["1x5", "2x3"]); empty = the script's defaults. */
  layouts: string[];
}

/** The board's own panel generator; genfab only runs it. */
export function panelScript(boardDir: string): string {
  return join(boardDir, "scripts", "gen_panel.py");
}

function python(script: string, args: string[], capture = false) {
  return spawnSync("python3", [script, ...args], {
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
}

/**
 * Panels: run <board>/scripts/gen_panel.py (builds the panels in outputs/panel/ and checks them
 * against the board's DRC), then the same DRC + gerber + drill + zip step as a board, per panel.
 * ERC, BOM and pick-and-place are not made for panels.
 */
export async function runPanelFlow(a: PanelFlowArgs): Promise<void> {
  const script = panelScript(a.boardDir);
  if (!existsSync(script)) {
    console.error(`Error: no panel generator at '${script}'.`);
    process.exit(1);
  }
  let layouts = a.layouts;
  if (layouts.length === 0) {
    const r = python(script, ["--print-layouts"], true);
    layouts = (r.stdout ?? "").trim().split(/\s+/).filter(Boolean);
    if (r.status !== 0 || layouts.length === 0) {
      console.error(`Error: '${script} --print-layouts' gave no layouts.`);
      process.exit(1);
    }
  }
  console.log(`Generating panels ${layouts.join(", ")} for ${a.boardName} (GIT_HASH=${a.gitHash} GIT_TAG=${a.gitTag})...`);
  const gen = python(script, [
    a.boardDir, "--layout", layouts.join(","), "--drc",
    "--git-hash", a.gitHash, "--git-tag", a.gitTag,
  ]);
  if (gen.status !== 0) {
    console.error(`❌ Error: panel generation or its DRC check failed (exit ${gen.status}).`);
    process.exit(1);
  }

  const panelDir = join(a.boardDir, "outputs", "panel");
  const defineVars = [
    "--define-var", `GIT_HASH=${a.gitHash}`,
    "--define-var", `GIT_TAG=${a.gitTag}`,
  ];
  const zips: string[] = [];
  for (const layout of layouts) {
    const base = `${a.boardName}_panel_${layout}`;
    const pcbFile = join(panelDir, `${base}.kicad_pcb`);
    const destBase = `${a.gitHash}_panel_${layout}`;
    console.log(`\n== Panel ${layout}: DRC check (zones refilled)...`);
    const drcReport = join(panelDir, `${base}-drc.rpt`);
    const drcExit = await runKicadCli(a.cli, [
      "pcb", "drc", pcbFile,
      ...defineVars,
      "--severity-error",
      "--exit-code-violations",
      "--refill-zones",
      "--output", drcReport,
    ]);
    if (drcExit !== 0) {
      console.error(`❌ Error: DRC failed for panel ${layout}. Report: ${drcReport}`);
      process.exit(1);
    }
    const zipFile = join(panelDir, `${destBase}.zip`);
    await exportGerberSet({
      cli: a.cli,
      pcbFile,
      gerberDir: join(panelDir, `gerbers_${layout}`),
      zipFile,
      srcBase: base,
      destBase,
      defineVars,
    });
    rmSync(join(panelDir, `${base}.kicad_prl`), { force: true });
    zips.push(zipFile);
  }
  console.log(`\n✅ Panel outputs:\n${zips.map((z) => `  ${z}`).join("\n")}`);
}
