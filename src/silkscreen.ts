import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** The board's own silkscreen-art generator; genfab only runs it. */
export function silkScript(boardDir: string): string {
  return join(boardDir, "scripts", "gen_silk.py");
}

/**
 * Regenerate generated silkscreen art: run <board>/scripts/gen_silk.py on the board file (in place).
 * Refuses while KiCad has the board open, because its next save would overwrite the result.
 * Returns the exit code.
 */
export function runSilkscreen(boardDir: string, boardName: string, pcbFile: string): number {
  const script = silkScript(boardDir);
  if (!existsSync(script)) {
    console.error(`Error: no silkscreen generator at '${script}'.`);
    return 1;
  }
  const lock = join(dirname(pcbFile), `~${boardName}.kicad_pcb.lck`);
  if (existsSync(lock)) {
    console.error(
      `❌ Error: ${pcbFile} is open in KiCad (${lock}). Save and close it first; ` +
        "KiCad's next save would overwrite the regenerated silkscreen.",
    );
    return 1;
  }
  console.log(`Regenerating silkscreen art on ${pcbFile} with ${script}...`);
  const r = spawnSync("python3", [script, pcbFile], { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`❌ Error: silkscreen generation failed (exit ${r.status}).`);
    return 1;
  }
  console.log(`✅ Silkscreen regenerated. Review and commit ${pcbFile}.`);
  return 0;
}
