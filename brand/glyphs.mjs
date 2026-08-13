/**
 * Turns text into SVG path data by reading the outlines straight out of a
 * TrueType file.
 *
 * This exists because of a bug that shipped silently for weeks. `build.mjs`
 * used to compose the wordmark with an SVG <text> element asking for Inter. A
 * renderer does not fail when a font is missing: it substitutes and carries on,
 * so the script reported success and wrote a file set in whatever the host
 * happened to have. Measured, asking for "Inter" produced output byte for byte
 * identical to asking for a font name that does not exist, which is the proof
 * that Inter was never used. What actually shipped was the Windows default,
 * Segoe UI Semibold, and that font's licence does not cover logos.
 *
 * Reading the outlines here fixes both halves of that. The bundled font is the
 * one that gets used, so the build no longer depends on what is installed, and
 * the emitted paths are geometry rather than a request, so nothing downstream
 * can substitute anything.
 *
 * Only what the brand needs is implemented: format 4 Unicode cmaps and
 * quadratic glyf outlines. Anything outside that throws instead of guessing,
 * because a wrong glyph is worse than a stopped build.
 */
import { readFileSync } from "node:fs";

export function loadFont(path) {
  const b = readFileSync(path);
  const tables = {};
  for (let i = 0, n = b.readUInt16BE(4); i < n; i++) {
    const o = 12 + i * 16;
    tables[b.toString("ascii", o, o + 4)] = { off: b.readUInt32BE(o + 8) };
  }
  for (const t of ["head", "maxp", "hhea", "hmtx", "loca", "glyf", "cmap"]) {
    if (!tables[t]) throw new Error(`${path}: missing ${t} table`);
  }

  const unitsPerEm = b.readUInt16BE(tables.head.off + 18);
  const longLoca = b.readInt16BE(tables.head.off + 50) === 1;
  const numGlyphs = b.readUInt16BE(tables.maxp.off + 4);
  const numHMetrics = b.readUInt16BE(tables.hhea.off + 34);

  const loca = [];
  for (let i = 0; i <= numGlyphs; i++) {
    loca.push(longLoca ? b.readUInt32BE(tables.loca.off + i * 4) : b.readUInt16BE(tables.loca.off + i * 2) * 2);
  }

  // cmap: the format 4 Unicode subtable, which is all a Latin wordmark needs.
  const cm = tables.cmap.off;
  let sub = null;
  for (let i = 0, n = b.readUInt16BE(cm + 2); i < n; i++) {
    const rec = cm + 4 + i * 8;
    const plat = b.readUInt16BE(rec), enc = b.readUInt16BE(rec + 2);
    const off = cm + b.readUInt32BE(rec + 4);
    if (b.readUInt16BE(off) === 4 && ((plat === 3 && enc === 1) || plat === 0)) sub = off;
  }
  if (sub === null) throw new Error(`${path}: no format 4 unicode cmap`);

  const segX2 = b.readUInt16BE(sub + 6);
  const endO = sub + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
  const glyphFor = (cp) => {
    for (let s = 0; s < segX2 / 2; s++) {
      if (cp > b.readUInt16BE(endO + s * 2)) continue;
      const start = b.readUInt16BE(startO + s * 2);
      if (cp < start) return 0;
      const delta = b.readInt16BE(deltaO + s * 2);
      const ro = b.readUInt16BE(rangeO + s * 2);
      if (ro === 0) return (cp + delta) & 0xffff;
      const g = b.readUInt16BE(rangeO + s * 2 + ro + (cp - start) * 2);
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  };

  const advance = (gid) => b.readUInt16BE(tables.hmtx.off + Math.min(gid, numHMetrics - 1) * 4);

  /** Contours in font units, y up. Composites are resolved by offset only. */
  function contours(gid, dx = 0, dy = 0) {
    if (loca[gid] === loca[gid + 1]) return []; // empty, e.g. a space
    const g = tables.glyf.off + loca[gid];
    const nc = b.readInt16BE(g);

    if (nc < 0) {
      let p = g + 10, out = [];
      for (;;) {
        const flags = b.readUInt16BE(p), idx = b.readUInt16BE(p + 2);
        p += 4;
        let a1, a2;
        if (flags & 1) { a1 = b.readInt16BE(p); a2 = b.readInt16BE(p + 2); p += 4; }
        else { a1 = b.readInt8(p); a2 = b.readInt8(p + 1); p += 2; }
        p += flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0;
        if (!(flags & 2)) throw new Error("composite glyph uses point matching");
        out = out.concat(contours(idx, dx + a1, dy + a2));
        if (!(flags & 0x20)) break;
      }
      return out;
    }

    const ends = [];
    for (let i = 0; i < nc; i++) ends.push(b.readUInt16BE(g + 10 + i * 2));
    const nPts = ends[nc - 1] + 1;
    let p = g + 10 + nc * 2;
    p += 2 + b.readUInt16BE(p); // hinting instructions, not our problem

    const flags = [];
    while (flags.length < nPts) {
      const f = b.readUInt8(p++);
      flags.push(f);
      if (f & 8) for (let r = b.readUInt8(p++); r > 0; r--) flags.push(f);
    }
    const read = (shortBit, sameBit) => {
      const out = [];
      let v = 0;
      for (let i = 0; i < nPts; i++) {
        const f = flags[i];
        if (f & shortBit) { const d = b.readUInt8(p++); v += f & sameBit ? d : -d; }
        else if (!(f & sameBit)) { v += b.readInt16BE(p); p += 2; }
        out.push(v);
      }
      return out;
    };
    const xs = read(2, 16), ys = read(4, 32);

    const out = [];
    for (let c = 0, s = 0; c < nc; c++) {
      const pts = [];
      for (let i = s; i <= ends[c]; i++) pts.push({ x: xs[i] + dx, y: ys[i] + dy, on: !!(flags[i] & 1) });
      out.push(pts);
      s = ends[c] + 1;
    }
    return out;
  }

  return { unitsPerEm, glyphFor, advance, contours };
}

/**
 * One contour to one subpath. TrueType stores quadratics and leaves the
 * on-curve point BETWEEN two consecutive off-curve points implied, so those get
 * put back as midpoints; skipping that turns every smooth join into a kink.
 */
function subpath(pts, scale, ox, oy) {
  const X = (p) => +(ox + p.x * scale).toFixed(2);
  const Y = (p) => +(oy - p.y * scale).toFixed(2); // font y is up, SVG y is down

  let k = pts.findIndex((p) => p.on);
  if (k === -1) {
    // An all-curve contour, such as a perfect ring: start at an implied point.
    const a = pts[pts.length - 1], c = pts[0];
    pts = [{ x: (a.x + c.x) / 2, y: (a.y + c.y) / 2, on: true }, ...pts];
    k = 0;
  }
  const q = [...pts.slice(k), ...pts.slice(0, k)];

  let d = `M${X(q[0])} ${Y(q[0])}`;
  for (let i = 1; i <= q.length; ) {
    const cur = q[i % q.length];
    if (cur.on) { d += `L${X(cur)} ${Y(cur)}`; i++; continue; }
    const next = q[(i + 1) % q.length];
    const end = next.on ? next : { x: (cur.x + next.x) / 2, y: (cur.y + next.y) / 2 };
    d += `Q${X(cur)} ${Y(cur)},${X(end)} ${Y(end)}`;
    i += next.on ? 2 : 1;
  }
  return d + "Z";
}

/**
 * Lay a string out at sizePx with the baseline at y, returning the path data
 * and the advance width. `tracking` is in px, matching CSS letter-spacing, and
 * it is applied AFTER every glyph including the last, so laying two runs side
 * by side is just adding the widths.
 */
export function textPath(font, text, sizePx, x, y, tracking = 0) {
  const scale = sizePx / font.unitsPerEm;
  let cursor = x, d = "";
  for (const ch of text) {
    const gid = font.glyphFor(ch.codePointAt(0));
    if (gid === 0) throw new Error(`no glyph for ${JSON.stringify(ch)}`);
    for (const c of font.contours(gid)) d += subpath(c, scale, cursor, y);
    cursor += font.advance(gid) * scale + tracking;
  }
  return { d, width: cursor - x };
}
