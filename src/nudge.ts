import { existsSync, readFileSync, writeFileSync } from "node:fs";

/**
 * Post-processing for the pick-and-place (pos) CSV.
 *
 * KiCad's pos exporter writes each component's position from the footprint
 * anchor and ignores any `(point ...)` snap markers embedded in a footprint.
 * There is no kicad-cli flag or project setting to change that, so this module
 * rewrites the affected rows in the already-generated pos CSV so they report
 * the place-point coordinate instead of the anchor.
 *
 * The pos CSV is produced with `--use-drill-file-origin --units mm`, so its
 * coordinates are relative to the board's aux/drill origin. For a footprint
 * whose place point is at absolute board coordinates (px, py):
 *
 *   PosX = px - AUX_X
 *   PosY = AUX_Y - py      (Y is flipped: board Y grows downward)
 *
 * This project does NOT export with `--bottom-negate-x`, so no X negation is
 * applied for bottom-side parts.
 */

/**
 * The KiCad layer that engineers draw place-point markers on. Only
 * `(point ...)` markers on this layer are treated as place points; markers on
 * any other layer are ignored so unrelated graphics don't move pos rows.
 */
export const PLACE_POINT_LAYER = "F.SilkS";

export interface PlacePoint {
  ref: string;
  /** Absolute board X (mm). */
  px: number;
  /** Absolute board Y (mm). */
  py: number;
}

export interface AuxOrigin {
  x: number;
  y: number;
}

/**
 * Find the index just past the matching close paren for the `(` at
 * `openIndex` in `text`. String literals (with escaped quotes) are skipped so
 * that parens inside strings don't unbalance the count.
 */
function matchParen(text: string, openIndex: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        i++; // skip escaped char
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** Read the aux/drill origin from `(aux_axis_origin X Y)`. Returns null if absent. */
export function parseAuxOrigin(pcb: string): AuxOrigin | null {
  const m = pcb.match(
    /\(aux_axis_origin\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\)/,
  );
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]) };
}

/**
 * Extract the place point (if any) for every top-level footprint that has one.
 * A footprint may contain zero or one `(point (at px py) ...)` marker.
 */
export function parsePlacePoints(pcb: string): PlacePoint[] {
  const results: PlacePoint[] = [];
  const fpRe = /\(footprint\b/g;
  let m: RegExpExecArray | null;
  while ((m = fpRe.exec(pcb)) !== null) {
    const start = m.index;
    const end = matchParen(pcb, start);
    const block = pcb.slice(start, end);

    // Advance the regex past this footprint so nested footprints (there are
    // none in practice, but be safe) aren't matched again from inside.
    fpRe.lastIndex = end;

    const refMatch = block.match(
      /\(property\s+"Reference"\s+"([^"]*)"/,
    );
    if (!refMatch || refMatch[1] === undefined) continue;
    const ref = refMatch[1];

    // Look for a `(point (at X Y) ...)` marker within this footprint. Matching
    // the `(at ...)` that immediately follows `(point` avoids the footprint's
    // own `(at ...)` placement line. Only markers on PLACE_POINT_LAYER are
    // treated as place points; scan every `(point ...)` block and require its
    // `(layer "...")` to match.
    let placePoint: PlacePoint | null = null;
    const pointRe = /\(point\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = pointRe.exec(block)) !== null) {
      const pStart = pm.index;
      const pEnd = matchParen(block, pStart);
      pointRe.lastIndex = pEnd;
      const pointBlock = block.slice(pStart, pEnd);

      const atMatch = pointBlock.match(
        /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)/,
      );
      if (!atMatch) continue;

      const layerMatch = pointBlock.match(/\(layer\s+"([^"]*)"/);
      if (!layerMatch || layerMatch[1] !== PLACE_POINT_LAYER) continue;

      placePoint = {
        ref,
        px: Number(atMatch[1]),
        py: Number(atMatch[2]),
      };
      break;
    }
    if (!placePoint) continue;

    results.push(placePoint);
  }
  return results;
}

/** Format a coordinate the same way the KiCad pos exporter does (6 decimals). */
function fmt(n: number): string {
  return n.toFixed(6);
}

export interface NudgeResult {
  /** Refs whose rows were rewritten. */
  updated: string[];
  /** Refs that had a place point but were not present in the CSV. */
  missing: string[];
}

/**
 * Rewrite the pos CSV in place so that every footprint with a place point
 * reports the transformed place-point coordinate. Rows are matched on the
 * `Ref` column (first quoted field). Only PosX/PosY are changed; every other
 * field, the header, row count, and quoting/formatting are preserved.
 */
export function nudgePosCsv(
  pcbFile: string,
  posFile: string,
): NudgeResult {
  const pcb = readFileSync(pcbFile, "utf8");

  const aux = parseAuxOrigin(pcb);
  if (!aux) {
    throw new Error(
      `Could not find (aux_axis_origin ...) in ${pcbFile}; ` +
        "the pos file is exported with --use-drill-file-origin, so the aux " +
        "origin is required to transform place points.",
    );
  }

  const points = parsePlacePoints(pcb);
  const byRef = new Map<string, PlacePoint>();
  for (const p of points) byRef.set(p.ref, p);

  const raw = readFileSync(posFile, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);

  const updated: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    if (i === 0 || line.trim() === "") continue; // header / trailing blank

    // Columns: Ref,Val,Package,PosX,PosY,Rot,Side
    // Ref/Val/Package are quoted; the trailing numeric/side fields are not.
    const m = line.match(
      /^("(?:[^"\\]|\\.)*"),("(?:[^"\\]|\\.)*"),("(?:[^"\\]|\\.)*"),([^,]+),([^,]+),([^,]+),(.*)$/,
    );
    if (!m) continue;

    const refField = m[1];
    if (refField === undefined) continue;
    const ref = refField.slice(1, -1); // strip quotes
    const pt = byRef.get(ref);
    if (!pt) continue;

    seen.add(ref);
    const posX = pt.px - aux.x;
    const posY = aux.y - pt.py; // Y flip

    lines[i] =
      `${m[1]},${m[2]},${m[3]},${fmt(posX)},${fmt(posY)},${m[6]},${m[7]}`;
    updated.push(ref);
  }

  const missing = points.map((p) => p.ref).filter((r) => !seen.has(r));

  writeFileSync(posFile, lines.join(eol), "utf8");

  return { updated, missing };
}

/** CLI entry point: `node nudge.js <pcbFile> <posFile>`. */
function mainCli(): void {
  const [pcbFile, posFile] = process.argv.slice(2);
  if (!pcbFile || !posFile) {
    console.error("Usage: nudge <board.kicad_pcb> <board_pos.csv>");
    process.exit(2);
  }
  if (!existsSync(pcbFile)) {
    console.error(`Error: PCB file '${pcbFile}' does not exist`);
    process.exit(1);
  }
  if (!existsSync(posFile)) {
    console.error(`Error: pos CSV '${posFile}' does not exist`);
    process.exit(1);
  }

  const { updated, missing } = nudgePosCsv(pcbFile, posFile);
  console.log(
    `Nudged ${updated.length} pos row(s) to place points: ${updated.join(", ") || "(none)"}`,
  );
  if (missing.length > 0) {
    console.log(
      `⚠️  ${missing.length} footprint(s) with a place point not found in pos CSV (likely DNP/excluded): ${missing.join(", ")}`,
    );
  }
}

// Run as a script when invoked directly (not when imported).
import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mainCli();
}
