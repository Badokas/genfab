"""Pre-order checklist for a KiCad board.

Run with KiCad's own Python (it needs the pcbnew module):

    checklist.py <board.kicad_pcb> <git_hash> <git_tag>

Prints one JSON object to stdout:

    {"checks": [{"title": str, "hint": str, "items": [str, ...]}, ...],
     "notes": [str, ...]}

Every check is a warning; the caller decides how to show them. The checks use
pad sizes and margins directly (no polygon operations) so they stay fast on
big boards.
"""
import json
import os
import re
import sys

import pcbnew

MM = 1e6
# Ref prefixes that normally have no paste: test points, fiducials, holes,
# logos, net ties, jumpers.
NO_PASTE_PREFIXES = ("TP", "FID", "H", "MH", "LOGO", "G", "REF", "NT", "JP")
STENCIL_MM = (0.12, 0.10)
MIN_AREA_RATIO = 0.66
# Plated holes this small inside an SMD pad are thermal vias, not real pins.
THERMAL_VIA_MAX_DRILL_MM = 0.6
GRID_MM = 2.0


def prefix(ref):
    return re.match(r"[A-Za-z_#]*", ref).group(0).upper()


def ref_key(ref):
    m = re.match(r"([A-Za-z_#]*)(\d*)", ref)
    return (m.group(1), int(m.group(2) or 0), ref)


def mm(v):
    return v / MM


def side_layers(fp):
    if fp.IsFlipped():
        return dict(side="B", cu=pcbnew.B_Cu, paste=pcbnew.B_Paste,
                    oth_mask=pcbnew.F_Mask, oth_side="F")
    return dict(side="F", cu=pcbnew.F_Cu, paste=pcbnew.F_Paste,
                oth_mask=pcbnew.B_Mask, oth_side="B")


def is_smd(pad):
    return pad.GetAttribute() in (pcbnew.PAD_ATTRIB_SMD, pcbnew.PAD_ATTRIB_CONN)


def aperture(pad, cu, paste):
    """Paste aperture (w, h) in mm, or None if the pad has no paste."""
    if not pad.IsOnLayer(paste):
        return None
    size = pad.GetSize(cu)
    m = pad.GetSolderPasteMargin(paste)
    w, h = mm(size.x + 2 * m.x), mm(size.y + 2 * m.y)
    if w <= 0 or h <= 0:
        return None
    return w, h


def area_ratio(w, h, t):
    return (w * h) / (2 * (w + h) * t)


def short_list(items, limit=8):
    if len(items) <= limit:
        return ", ".join(items)
    return ", ".join(items[:limit]) + ", and %d more" % (len(items) - limit)


# --- library resolution -----------------------------------------------------

def kicad_config_dir():
    try:
        return pcbnew.SETTINGS_MANAGER.GetUserSettingsPath()
    except Exception:
        ver = ".".join(pcbnew.GetMajorMinorVersion().split(".")[:2])
        if sys.platform == "darwin":
            return os.path.expanduser("~/Library/Preferences/kicad/" + ver)
        return os.path.expanduser("~/.config/kicad/" + ver)


def default_footprint_dir():
    for d in ("/Applications/KiCad/KiCad.app/Contents/SharedSupport/footprints",
              "/usr/share/kicad/footprints", "/usr/local/share/kicad/footprints"):
        if os.path.isdir(d):
            return d
    return None


def env_vars(board_dir, config_dir):
    env = {}
    try:
        with open(os.path.join(config_dir, "kicad_common.json")) as f:
            env.update(((json.load(f).get("environment") or {}).get("vars")) or {})
    except Exception:
        pass
    env.update(os.environ)
    env["KIPRJMOD"] = board_dir
    return env


def expand(uri, env, fp_dir):
    def sub(m):
        name = m.group(1)
        if name in env:
            return env[name]
        if re.match(r"KICAD\d*_FOOTPRINT_DIR$", name) and fp_dir:
            return fp_dir
        return m.group(0)
    return re.sub(r"\$\{([^}]+)\}", sub, uri)


LIB_RE = re.compile(
    r'\(lib\s+\(name\s+"?([^")]+)"?\)\s*\(type\s+"?([^")]+)"?\)\s*\(uri\s+"?([^")]+)"?\)')


def library_paths(board_dir):
    config_dir = kicad_config_dir()
    env = env_vars(board_dir, config_dir)
    fp_dir = default_footprint_dir()
    libs = {}
    # Project table wins over the global one.
    for table in (os.path.join(config_dir, "fp-lib-table"),
                  os.path.join(board_dir, "fp-lib-table")):
        try:
            text = open(table).read()
        except OSError:
            continue
        for name, typ, uri in LIB_RE.findall(text):
            if typ.lower() == "kicad":
                libs[name] = expand(uri, env, fp_dir)
    return libs


def pad_signature(fp):
    """Pads in footprint-local coordinates, keyed by pad number."""
    flip = -1 if fp.IsFlipped() else 1
    cu = pcbnew.B_Cu if fp.IsFlipped() else pcbnew.F_Cu
    sig = {}
    for p in fp.Pads():
        rp = p.GetFPRelativePosition()
        size = p.GetSize(cu)
        sig.setdefault(p.GetNumber(), []).append((
            round(mm(rp.x), 3), round(flip * mm(rp.y), 3) + 0.0,
            round(mm(size.x), 3), round(mm(size.y), 3),
            int(p.GetShape(cu)), int(p.GetAttribute()),
            round(mm(p.GetDrillSize().x), 3),
        ))
    for v in sig.values():
        v.sort()
    return sig


def describe_pad_diff(board_sig, lib_sig):
    diffs = []
    for num in sorted(set(board_sig) | set(lib_sig)):
        a, b = board_sig.get(num), lib_sig.get(num)
        label = "pad %s" % (num or "(unnamed)")
        if a is None:
            diffs.append(label + " missing on board")
        elif b is None:
            diffs.append(label + " not in library")
        elif len(a) != len(b):
            diffs.append(label + " count differs")
        elif a != b:
            what = []
            for x, y in zip(a, b):
                if x[:2] != y[:2]:
                    what.append("position")
                if x[2:4] != y[2:4]:
                    what.append("size")
                if x[4] != y[4]:
                    what.append("shape")
                if x[5:] != y[5:]:
                    what.append("type/drill")
            diffs.append("%s %s" % (label, "/".join(sorted(set(what)))))
    return diffs


# --- checks -----------------------------------------------------------------

def main():
    pcb_file, git_hash, git_tag = sys.argv[1], sys.argv[2], sys.argv[3]
    board_dir = os.path.dirname(os.path.abspath(pcb_file))
    board = pcbnew.LoadBoard(pcb_file)

    not_assembled_pasted = []
    assembled_no_paste = []
    stencil = []
    thermal = {}
    fiducials = {"F": [], "B": []}
    fiducial_issues = []
    sides_with_parts = set()
    unresolved = []
    lib_mismatch = []
    lib_missing = {}
    lib_not_found = []

    smd_grid = {}  # (gx, gy) -> [(pad, side info)]

    def cells(bb):
        x0, y0 = int(mm(bb.GetX()) // GRID_MM), int(mm(bb.GetY()) // GRID_MM)
        x1 = int(mm(bb.GetX() + bb.GetWidth()) // GRID_MM)
        y1 = int(mm(bb.GetY() + bb.GetHeight()) // GRID_MM)
        for gx in range(x0, x1 + 1):
            for gy in range(y0, y1 + 1):
                yield gx, gy

    libs = library_paths(board_dir)
    io = pcbnew.PCB_IO_KICAD_SEXPR()
    lib_cache = {}

    for fp in board.GetFootprints():
        ref = fp.GetReference()
        pre = prefix(ref)
        L = side_layers(fp)
        dnp = fp.IsDNP()
        no_pos = fp.IsExcludedFromPosFiles()
        assembled = not dnp and not no_pos
        pads = list(fp.Pads())
        smd = [p for p in pads if is_smd(p) and p.IsOnLayer(L["cu"])]
        gfx_paste = any(g.GetLayer() == L["paste"] for g in fp.GraphicalItems())
        # Only SMD pads get stencil apertures; holes on the paste layer don't.
        apertures = [(p, aperture(p, L["cu"], L["paste"])) for p in smd]
        has_paste = gfx_paste or any(a for _, a in apertures)

        is_fid = pre.startswith("FID") or "fiducial" in fp.GetFPIDAsString().lower()
        if is_fid:
            fiducials[L["side"]].append(ref)
            if has_paste:
                fiducial_issues.append("%s has paste" % ref)
            mask = pcbnew.F_Mask if L["side"] == "F" else pcbnew.B_Mask
            if pads and not any(p.IsOnLayer(mask) for p in pads):
                fiducial_issues.append("%s has no mask opening" % ref)

        no_paste_ok = is_fid or pre.startswith("TP") or pre in NO_PASTE_PREFIXES

        if assembled and smd and not no_paste_ok:
            sides_with_parts.add(L["side"])

        # Only DNP: footprints left out of the pos file on purpose (holes,
        # logos) often carry paste by design.
        if dnp and has_paste:
            not_assembled_pasted.append(ref)

        if assembled and smd and not has_paste and not no_paste_ok:
            assembled_no_paste.append("%s %s" % (ref, fp.GetValue()))

        if assembled and not gfx_paste:
            worst = None
            for p, a in apertures:
                if not a:
                    continue
                ar = area_ratio(a[0], a[1], STENCIL_MM[0])
                if ar < MIN_AREA_RATIO and (worst is None or ar < worst[0]):
                    worst = (ar, a)
            if worst:
                ar, (w, h) = worst
                ar10 = area_ratio(w, h, STENCIL_MM[1])
                need = "needs a 0.10 mm stencil" if ar10 >= MIN_AREA_RATIO else \
                    "too small even for 0.10 mm (%.2f)" % ar10
                stencil.append("%s %s: %.2f x %.2f mm aperture, ratio %.2f at 0.12 mm, %s"
                               % (ref, fp.GetValue(), w, h, ar, need))

        # Vias only matter under pads that get solder: pads with a paste
        # aperture (or every SMD pad when the paste is drawn as graphics).
        pasted = smd if gfx_paste else [p for p, a in apertures if a]

        # Thermal vias that are footprint pads: small plated holes inside an SMD pad.
        if assembled and pasted:
            for p in pads:
                if p.GetAttribute() != pcbnew.PAD_ATTRIB_PTH:
                    continue
                if mm(p.GetDrillSize().x) > THERMAL_VIA_MAX_DRILL_MM:
                    continue
                pos = p.GetPosition()
                if any(s.HitTest(pos, 0) for s in pasted) and p.IsOnLayer(L["oth_mask"]):
                    thermal.setdefault(ref, [L["oth_side"], 0])[1] += 1
            for p in pasted:
                for c in cells(p.GetBoundingBox()):
                    smd_grid.setdefault(c, []).append((p, ref, L))

        # Library comparison.
        fpid = fp.GetFPID()
        nick, name = str(fpid.GetLibNickname()), str(fpid.GetLibItemName())
        if nick:
            path = libs.get(nick)
            if path is None or not os.path.isdir(path):
                lib_missing[nick] = lib_missing.get(nick, 0) + 1
            else:
                key = (nick, name)
                if key not in lib_cache:
                    try:
                        lf = io.FootprintLoad(path, name)
                    except Exception:
                        lf = None
                    lib_cache[key] = pad_signature(lf) if lf else None
                lib_sig = lib_cache[key]
                if lib_sig is None:
                    lib_not_found.append("%s (%s:%s)" % (ref, nick, name))
                else:
                    diffs = describe_pad_diff(pad_signature(fp), lib_sig)
                    if diffs:
                        lib_mismatch.append("%s (%s:%s): %s" % (ref, nick, name, short_list(diffs, 3)))

    # Board vias inside SMD pads with the other side's mask open.
    for t in board.GetTracks():
        if t.GetClass() != "PCB_VIA":
            continue
        pos = t.GetPosition()
        c = (int(mm(pos.x) // GRID_MM), int(mm(pos.y) // GRID_MM))
        for p, ref, L in smd_grid.get(c, ()):
            if p.HitTest(pos, 0):
                if not t.IsTented(L["oth_mask"]):
                    thermal.setdefault(ref, [L["oth_side"], 0])[1] += 1
                break

    # Text variables that would still print as ${...}.
    props = board.GetProperties()
    props["GIT_HASH"] = git_hash
    props["GIT_TAG"] = git_tag
    board.SetProperties(props)
    plotted = set([pcbnew.F_SilkS, pcbnew.B_SilkS, pcbnew.F_Mask, pcbnew.B_Mask])
    texts = [(None, d) for d in board.GetDrawings()]
    for fp in board.GetFootprints():
        texts += [(fp.GetReference(), g) for g in fp.GraphicalItems()]
        texts += [(fp.GetReference(), f) for f in fp.GetFields()]
    for owner, t in texts:
        if not isinstance(t, (pcbnew.PCB_TEXT, pcbnew.PCB_TEXTBOX)):
            continue
        if "${" not in t.GetText():
            continue
        layer = t.GetLayer()
        if layer not in plotted and not pcbnew.IsCopperLayer(layer):
            continue
        if hasattr(t, "IsVisible") and not t.IsVisible():
            continue
        shown = t.GetShownText(True, 0)
        if "${" in shown:
            where = ("in %s " % owner) if owner else ""
            unresolved.append("%s %son %s" % (shown.strip()[:40], where, board.GetLayerName(layer)))

    checks = []

    def add(title, hint, items, refs=False):
        if items:
            checks.append(dict(title=title, hint=hint, items=items, refs=refs))

    add("DNP parts with paste",
        "Paste with no part means solder blobs on bare pads.",
        sorted(not_assembled_pasted, key=ref_key), refs=True)
    add("Placed parts with no paste",
        "Fine if they are hand-soldered after reflow.",
        assembled_no_paste)
    add("Small paste apertures",
        "Area ratio below %.2f; paste may not release from the stencil." % MIN_AREA_RATIO,
        stencil)
    add("Vias in SMD pads open on the other side",
        "Solder can wick through untented vias.",
        ["%s: %d via(s) open on %s.Mask" % (r, n, s) for r, (s, n) in sorted(thermal.items())])
    for side in ("F", "B"):
        if side in sides_with_parts and len(fiducials[side]) < 2:
            fiducial_issues.insert(0, "%s side has %d fiducial(s)%s; pick-and-place needs 2 or more "
                                   "unless the panel rails have them"
                                   % (side, len(fiducials[side]),
                                      " (%s)" % ", ".join(fiducials[side]) if fiducials[side] else ""))
    add("Fiducials", "", fiducial_issues)
    add("Unresolved text variables",
        "These would print literally on the board.",
        unresolved)
    add("Footprints that differ from the library",
        "Pads only; graphics and text are not compared.",
        lib_mismatch)
    add("Footprints missing from their library", "", lib_not_found)

    notes = []
    if lib_missing:
        notes.append("Library check skipped for %d footprint(s) from libraries not found: %s"
                     % (sum(lib_missing.values()), ", ".join(sorted(lib_missing))))

    json.dump(dict(checks=checks, notes=notes), sys.stdout)


if __name__ == "__main__":
    main()
