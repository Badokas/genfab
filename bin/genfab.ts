#!/usr/bin/env node

import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "../src/cli.js";
import { findKicadCli } from "../src/kicad.js";
import { dirtyDesignFiles, gitHash, gitTag } from "../src/git.js";
import {
  generateBom,
  generateNetlist,
  generatePos,
  requireSchematic,
} from "../src/generators.js";
import { runFullFlow } from "../src/fullflow.js";
import { runPanelFlow } from "../src/panel.js";
import { runSilkscreen } from "../src/silkscreen.js";
import { runChecklist } from "../src/checklist.js";

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  const boardName = basename(opts.boardDir);
  const pcbFile = join(opts.boardDir, `${boardName}.kicad_pcb`);
  const schFile = join(opts.boardDir, `${boardName}.kicad_sch`);
  const proFile = join(opts.boardDir, `${boardName}.kicad_pro`);

  if (!existsSync(pcbFile)) {
    console.error(`Error: PCB file '${pcbFile}' does not exist`);
    process.exit(1);
  }

  const cli = findKicadCli();

  const outputDir = join(opts.boardDir, "outputs");
  mkdirSync(outputDir, { recursive: true });

  // --- Single-shot modes ---
  if (opts.genBom) {
    requireSchematic(schFile);
    const code = await generateBom(cli, schFile, outputDir, boardName);
    process.exit(code === 0 ? 0 : 1);
  }
  if (opts.genNetlist) {
    requireSchematic(schFile);
    const code = await generateNetlist(cli, schFile, outputDir, boardName);
    process.exit(code === 0 ? 0 : 1);
  }
  if (opts.genPos) {
    const code = await generatePos(cli, pcbFile, outputDir, boardName);
    process.exit(code === 0 ? 0 : 1);
  }
  if (opts.silkscreen) {
    process.exit(runSilkscreen(opts.boardDir, boardName, pcbFile));
  }
  if (opts.checklist) {
    // The hash and tag only resolve ${GIT_HASH}/${GIT_TAG}; a dirty tree is fine here.
    process.exit(runChecklist(pcbFile, gitHash(opts.boardDir) || "NO_HASH", gitTag(opts.boardDir)));
  }

  // --- Default full flow ---
  // Outputs are named after the last commit that touched the board dir, so
  // uncommitted design changes would ship under a stale hash.
  let hash = gitHash(opts.boardDir);
  if (!hash) {
    console.error(`Error: no git commit found for '${opts.boardDir}'.`);
    process.exit(1);
  }
  const dirty = dirtyDesignFiles(opts.boardDir);
  if (dirty === null) {
    console.error(`Error: '${opts.boardDir}' is not in a git work tree.`);
    process.exit(1);
  }
  if (dirty.length > 0) {
    const list = dirty.map((f) => `  ${f}`).join("\n");
    if (!opts.allowDirty) {
      console.error(
        `❌ Error: uncommitted changes in design files; outputs would be labelled ${hash} but not match it:\n${list}\n` +
          "Commit them first, or pass --allow-dirty for a test build.",
      );
      process.exit(1);
    }
    hash = `${hash}-DIRTY`;
    console.log(`⚠️  Uncommitted design changes, building as ${hash}:\n${list}`);
  }

  const tag = gitTag(opts.boardDir);
  if (opts.panel) {
    await runPanelFlow({
      cli,
      boardDir: opts.boardDir,
      boardName,
      gitHash: hash,
      gitTag: tag,
      layouts: opts.layouts,
    });
    return;
  }

  await runFullFlow({
    cli,
    pcbFile,
    schFile,
    proFile,
    outputDir,
    boardDir: opts.boardDir,
    boardName,
    gitHash: hash,
    gitTag: tag,
    noInspection: opts.noInspection,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
