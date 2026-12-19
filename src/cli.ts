export interface Options {
  noInspection: boolean;
  allowDirty: boolean;
  genBom: boolean;
  genNetlist: boolean;
  genPos: boolean;
  panel: boolean;
  silkscreen: boolean;
  checklist: boolean;
  /** --layout for --panel; empty = the panel script's defaults. */
  layouts: string[];
  boardDir: string;
}

const PROG = "genfab";

export function showHelp(): never {
  console.log(`Usage: ${PROG} <directory_path> [OPTIONS]

Generate manufacturing outputs for a KiCad project.

Arguments:
  <directory_path>       Path to the KiCad project directory (e.g. pcb_ui).
                         The directory must contain <name>.kicad_pcb and
                         <name>.kicad_sch files matching the directory name.

Options:
  -h, --help             Show this help message and exit.
  --no-inspection        Skip opening GerbView after gerber generation.
  --allow-dirty          Generate even if the board's design files have
                         uncommitted changes. The hash used for file names,
                         the zip and \${GIT_HASH} gets a -DIRTY suffix.
  --bom                  Generate a BOM (Bill of Materials) CSV from the
                         schematic and exit. The BOM is written to
                         <directory_path>/outputs/bom/<name>_bom.csv.
                         Columns: Refs, Value, Footprint, MPN, Qty, DNP.
  --netlist              Generate a netlist from the schematic and exit.
                         The netlist is written to
                         <directory_path>/outputs/netlist/<name>.net.
  --pos                  Generate a pick-and-place (position) CSV from the
                         PCB and exit. The file is written to
                         <directory_path>/outputs/pos/<name>_pos.csv.
                         Columns: Ref, Val, Package, PosX, PosY, Rot, Side.
  --panel                Generate production panels with the board's own
                         <directory_path>/scripts/gen_panel.py, then DRC,
                         gerbers + drill and a zip per panel, in
                         <directory_path>/outputs/panel/. No ERC/BOM/pos.
  --layout <list>        With --panel: layouts to build, comma-separated
                         (e.g. 1x5,2x3). Default: the script's own list.
  --silkscreen           Regenerate generated silkscreen art with the
                         board's own <directory_path>/scripts/gen_silk.py.
                         Edits <name>.kicad_pcb in place; refuses while the
                         board is open in KiCad. Commit the result.
  --checklist            Run pre-order checks on the board and exit:
                         paste on DNP parts, placed parts without paste,
                         small stencil apertures, open vias in pads,
                         fiducials, unresolved text variables, footprints
                         that differ from the library. Warnings only.
                         Needs KiCad's Python (set GENFAB_KICAD_PYTHON if
                         it is not found).

Modes:
  Default (no --bom)     Refuses to run if the board's design files have
                         uncommitted changes (see --allow-dirty). Runs ERC,
                         DRC (on refilled zones), generates gerbers (copper,
                         mask, paste, silkscreen, edge, zones refilled if
                         stale) + drill files, BOM and pick-and-place files,
                         packages the gerbers into a fresh zip named by the
                         git hash, and optionally opens GerbView.

  BOM (--bom)            Exports the BOM only. No ERC/DRC/gerber steps
                         are performed.

  Netlist (--netlist)    Exports the netlist only. No ERC/DRC/gerber steps
                         are performed.

  Pos (--pos)            Exports the pick-and-place file only. No
                         ERC/DRC/gerber steps are performed.

  Panel (--panel)        Same uncommitted-changes check and git hash/tag as
                         the default mode. Runs gen_panel.py (which builds
                         and DRC-checks the panels), then per panel: DRC
                         (zones refilled) and the same gerber set as a
                         board, zipped as <GIT_HASH>_panel_<layout>.zip.

  In the default mode the BOM and pick-and-place files are written to
  <directory_path>/outputs/bom/ and <directory_path>/outputs/pos/
  respectively and are NOT included in the gerber zip.

Examples:
  ${PROG} pcb_ui                     # Full gerber generation flow
  ${PROG} pcb_ui --no-inspection     # Gerbers without opening GerbView
  ${PROG} pcb_ui --bom               # Generate BOM CSV only
  ${PROG} pcb_ui --netlist           # Generate netlist only
  ${PROG} pcb_ui --pos               # Generate pick-and-place CSV only
  ${PROG} pcb_ui --panel             # Panels (script defaults) + their gerbers
  ${PROG} pcb_ui --panel --layout 1x5,2x3
  ${PROG} pcb_ui --silkscreen        # Regenerate silkscreen art
  ${PROG} pcb_ui --checklist         # Pre-order checks (warnings only)

Requires:
  kicad-cli   Found via PATH or /Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli
  git         Used to embed the latest commit hash in outputs
  zip         Used to package gerber files
  python      KiCad's bundled Python, only for --checklist`);
  process.exit(0);
}

export function parseArgs(argv: string[]): Options {
  const opts: Options = {
    noInspection: false,
    allowDirty: false,
    genBom: false,
    genNetlist: false,
    genPos: false,
    panel: false,
    silkscreen: false,
    checklist: false,
    layouts: [],
    boardDir: "",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    switch (arg) {
      case "-h":
      case "--help":
        showHelp();
        break;
      case "--no-inspection":
        opts.noInspection = true;
        break;
      case "--allow-dirty":
        opts.allowDirty = true;
        break;
      case "--bom":
        opts.genBom = true;
        break;
      case "--netlist":
        opts.genNetlist = true;
        break;
      case "--pos":
        opts.genPos = true;
        break;
      case "--panel":
        opts.panel = true;
        break;
      case "--silkscreen":
        opts.silkscreen = true;
        break;
      case "--checklist":
        opts.checklist = true;
        break;
      case "--layout": {
        const v = argv[++i];
        if (v === undefined || v.startsWith("-")) {
          console.error("Error: --layout needs a value, e.g. --layout 1x5,2x3");
          process.exit(1);
        }
        opts.layouts.push(...v.split(",").map((s) => s.trim()).filter(Boolean));
        break;
      }
      default:
        if (arg.startsWith("--layout=")) {
          opts.layouts.push(...arg.slice("--layout=".length).split(",").map((s) => s.trim()).filter(Boolean));
          break;
        }
        if (arg.startsWith("-")) {
          console.error(`Unknown option: ${arg}`);
          console.error(`Run '${PROG} --help' for usage information.`);
          process.exit(1);
        }
        if (opts.boardDir === "") {
          opts.boardDir = arg;
        } else {
          console.error("Error: Multiple directory arguments provided");
          console.error(`Run '${PROG} --help' for usage information.`);
          process.exit(1);
        }
    }
  }

  if (opts.layouts.length > 0 && !opts.panel) {
    console.error("Error: --layout only works with --panel");
    process.exit(1);
  }
  if (opts.panel && opts.silkscreen) {
    console.error("Error: --panel and --silkscreen are separate steps; run --silkscreen, commit, then --panel");
    process.exit(1);
  }
  if (opts.boardDir === "") {
    console.error("Error: No directory specified.");
    console.error(`Run '${PROG} --help' for usage information.`);
    process.exit(1);
  }

  // Strip trailing slash so basename() matches the original `basename` output.
  opts.boardDir = opts.boardDir.replace(/\/+$/, "");
  return opts;
}
