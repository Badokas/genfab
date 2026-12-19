# genfab

CLI that generates manufacturing files for a KiCad project: gerbers, drill
files, BOM, netlist and pick-and-place. It has no npm dependencies.

## Requirements

- Node.js 18 or newer
- `kicad-cli`, either on `PATH` or at
  `/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli` on macOS
- `git`, for the commit hash in output names
- `zip`, for packaging gerbers
- KiCad's bundled Python, only for `--checklist`

## Install

```sh
npm install -g genfab
```

For development, link your checkout from the repo root:

```sh
npm install
npm run build
npm link        # undo with: npm unlink -g genfab
```

Re-run `npm run build` after changing the source.

## Usage

```sh
genfab <directory_path> [OPTIONS]
```

`<directory_path>` is a KiCad project directory, e.g. `pcb_ui`. It must
contain `<name>.kicad_pcb` and `<name>.kicad_sch`, where `<name>` is the
directory name.

| Option            | Description                                                   |
| ----------------- | ------------------------------------------------------------- |
| `-h`, `--help`    | Show help.                                                    |
| `--no-inspection` | Don't open GerbView after generating gerbers.                 |
| `--allow-dirty`   | Build with uncommitted design files. Adds `-DIRTY` to the hash. |
| `--bom`           | Only write `outputs/bom/<name>_bom.csv`.                      |
| `--netlist`       | Only write `outputs/netlist/<name>.net`.                      |
| `--pos`           | Only write `outputs/pos/<name>_pos.csv`.                      |
| `--panel`         | Build panels with `<board>/scripts/gen_panel.py`, then their gerbers. |
| `--layout <list>` | Panel layouts to build with `--panel`, e.g. `1x5,2x3`.        |
| `--silkscreen`    | Regenerate silkscreen art with `<board>/scripts/gen_silk.py`. |
| `--checklist`     | Run pre-order checks. Warnings only.                          |

### Default mode

With no mode flag, genfab:

1. Checks that the design files (`.kicad_pcb`, `.kicad_sch`, `.kicad_pro`, lib
   tables and so on) have no uncommitted changes. Outputs are named after the
   last commit, so a dirty tree would give them the wrong name. Untracked files
   are ignored. Use `--allow-dirty` to build anyway.
2. Runs ERC, then DRC with zones refilled. The refill happens in memory and
   the board file is not saved.
3. Writes the BOM and pick-and-place files.
4. Exports gerbers (copper, mask, paste, silkscreen, Edge.Cuts) with zones
   refilled, plus drill files.
5. Checks that every expected layer file exists and zips them into
   `outputs/<GIT_HASH>.zip`, replacing any existing zip of that name.
6. Opens GerbView.

### Panel mode

`--panel` does the same uncommitted-changes check as the default mode. It then
runs the board's own `<board>/scripts/gen_panel.py`, passing `--layout`,
`--drc`, `--git-hash` and `--git-tag`. The script builds and checks the panels
in `<board>/outputs/panel/`. Without `--layout`, genfab asks the script for its
layouts with `gen_panel.py --print-layouts`.

For each panel, genfab runs DRC with zones refilled and exports the same
gerbers as for a single board, zipped to
`outputs/panel/<GIT_HASH>_panel_<layout>.zip`. Panel mode skips ERC, BOM and
pick-and-place, and doesn't open GerbView.

### Silkscreen mode

`--silkscreen` runs `<board>/scripts/gen_silk.py` on `<name>.kicad_pcb`. The
script edits the board file in place, so genfab won't run it while KiCad has
the board open (it checks for the lock file). Review and commit the result
before building outputs.

### Checklist mode

`--checklist` looks for problems that DRC doesn't catch but that tend to come
up before an order:

- DNP parts, or parts left out of the pick-and-place file, that still have
  paste
- placed SMD parts with no paste (fine if you hand-solder them)
- paste apertures too small for a 0.12 mm stencil, and whether 0.10 mm would
  work
- vias inside SMD pads that are open on the other side, where solder can wick
  through
- fewer than 2 fiducials on a side with parts, and fiducials with paste or no
  mask opening
- text on silkscreen, mask or copper that still shows a `${...}` variable
- footprints whose pads differ from the library version. Libraries come from
  the project and global `fp-lib-table`.

Everything is a warning, and the exit code is 0 as long as the checks ran.
The checks run on their own and not in the default flow. They take about
10 s on a large board.

The checks use KiCad's `pcbnew` Python module, so genfab runs them with the
Python that ships with KiCad. It looks in the KiCad app on macOS, in
`C:\Program Files\KiCad\<version>\bin` on Windows, and for a `python3` that
can import `pcbnew` elsewhere. Set `GENFAB_KICAD_PYTHON` to use a different
one.

### Examples

```sh
genfab pcb_ui                 # full flow
genfab pcb_ui --no-inspection # full flow without GerbView
genfab pcb_ui --bom           # BOM only
genfab pcb_ui --netlist       # netlist only
genfab pcb_ui --pos           # pick-and-place only
genfab pcb_ui --panel         # panels and their gerbers
genfab pcb_ui --silkscreen    # regenerate silkscreen art
genfab pcb_ui --checklist     # pre-order checks
```

## License

[PolyForm Noncommercial 1.0.0](./LICENSE). You can use it for free for
noncommercial purposes such as personal projects, research, education,
nonprofits and government. Commercial use needs a separate license from the
author.

PolyForm isn't an OSI-approved license, so npm and GitHub list it as
non-standard.
