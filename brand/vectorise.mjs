/**
 * Traces mark.png into mark.svg.
 *
 *   node brand/vectorise.mjs
 *
 * Auto-tracing is what broke every previous attempt: a generic tracer follows
 * the ANTI-ALIASED edge, so a clean curve comes back as hundreds of jittering
 * nodes. Three things here avoid that, and they are the whole reason this one
 * is usable:
 *
 *   1. Marching squares runs on the ALPHA FIELD at the half level, not on a
 *      thresholded bitmap, so each crossing is interpolated to a fraction of a
 *      pixel. The soft edge becomes accuracy rather than noise.
 *   2. Ramer-Douglas-Peucker drops every point that is already on the line its
 *      neighbours describe.
 *   3. What survives is emitted as curves, except where the turn is sharp
 *      enough to be a real corner. A blade tip has to stay a tip.
 *
 * Run it by hand when the mark changes. The PNG stays the master: this is a
 * derived file, like everything else here.
 */
import sharp from "sharp";
import { optimize } from "svgo";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync, statSync } from "node:fs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BLUE = "#3987e5";

const EPSILON = 0.6;        // px of allowed deviation when simplifying
const CORNER_DEG = 32;      // sharper than this stays a corner
const MIN_LOOP_PX = 40;     // shorter loops are anti-aliasing crumbs

const { data, info } = await sharp(join(HERE, "mark.png"))
  .ensureAlpha()
  .raw()
  .toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;
const alpha = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : data[(y * W + x) * 4 + 3] / 255);

/* ---- marching squares over the alpha field --------------------------------
 * Each cell contributes 0, 1 or 2 segments. Endpoints are placed by linear
 * interpolation between the two corner values, which is what buys the
 * sub-pixel accuracy. */
const LEVEL = 0.5;
const key = (p) => `${p[0].toFixed(3)},${p[1].toFixed(3)}`;
const segments = new Map(); // start point -> end point, so loops can be chained

const lerp = (x1, y1, v1, x2, y2, v2) => {
  const t = (LEVEL - v1) / (v2 - v1);
  return [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
};

for (let y = -1; y < H; y++) {
  for (let x = -1; x < W; x++) {
    const tl = alpha(x, y), tr = alpha(x + 1, y);
    const br = alpha(x + 1, y + 1), bl = alpha(x, y + 1);
    const idx = (tl > LEVEL ? 8 : 0) | (tr > LEVEL ? 4 : 0) | (br > LEVEL ? 2 : 0) | (bl > LEVEL ? 1 : 0);
    if (idx === 0 || idx === 15) continue;
    const top = () => lerp(x, y, tl, x + 1, y, tr);
    const right = () => lerp(x + 1, y, tr, x + 1, y + 1, br);
    const bottom = () => lerp(x + 1, y + 1, br, x, y + 1, bl);
    const left = () => lerp(x, y + 1, bl, x, y, tl);
    // Segments are wound so the filled side is consistently on one hand, which
    // is what lets the loops chain without ambiguity.
    const put = (a, b) => segments.set(key(a), { from: a, to: b });
    switch (idx) {
      case 1: put(left(), bottom()); break;
      case 2: put(bottom(), right()); break;
      case 3: put(left(), right()); break;
      case 4: put(right(), top()); break;
      case 5: put(left(), top()); put(right(), bottom()); break;
      case 6: put(bottom(), top()); break;
      case 7: put(left(), top()); break;
      case 8: put(top(), left()); break;
      case 9: put(top(), bottom()); break;
      case 10: put(top(), right()); put(bottom(), left()); break;
      case 11: put(top(), right()); break;
      case 12: put(right(), left()); break;
      case 13: put(right(), bottom()); break;
      case 14: put(bottom(), left()); break;
    }
  }
}

// Chain the segments into closed loops.
const loops = [];
const used = new Set();
for (const startKey of segments.keys()) {
  if (used.has(startKey)) continue;
  const loop = [];
  let k = startKey;
  while (!used.has(k)) {
    const seg = segments.get(k);
    if (!seg) break;
    used.add(k);
    loop.push(seg.from);
    k = key(seg.to);
  }
  if (loop.length >= 8) loops.push(loop);
}

/* ---- simplify -------------------------------------------------------------- */
function rdp(points, eps) {
  if (points.length < 3) return points;
  const [ax, ay] = points[0], [bx, by] = points[points.length - 1];
  const dx = bx - ax, dy = by - ay;
  const len = Math.hypot(dx, dy) || 1e-9;
  let far = 0, best = -1;
  for (let i = 1; i < points.length - 1; i++) {
    const d = Math.abs((points[i][0] - ax) * dy - (points[i][1] - ay) * dx) / len;
    if (d > far) { far = d; best = i; }
  }
  if (far <= eps) return [points[0], points[points.length - 1]];
  return [...rdp(points.slice(0, best + 1), eps).slice(0, -1), ...rdp(points.slice(best), eps)];
}

/* ---- emit ------------------------------------------------------------------
 * Catmull-Rom through the surviving points, converted to cubics, with a real
 * corner wherever the direction changes more than CORNER_DEG. Without that
 * test every blade tip would be rounded off and the mark would go soft. */
const n = (v) => Number(v.toFixed(2));
function toPath(pts) {
  const P = pts.length;
  const angleAt = (i) => {
    const [px, py] = pts[(i - 1 + P) % P], [cx, cy] = pts[i], [nx, ny] = pts[(i + 1) % P];
    const a1 = Math.atan2(cy - py, cx - px), a2 = Math.atan2(ny - cy, nx - cx);
    let d = Math.abs(((a2 - a1) * 180) / Math.PI);
    if (d > 180) d = 360 - d;
    return d;
  };
  let d = `M${n(pts[0][0])} ${n(pts[0][1])}`;
  for (let i = 0; i < P; i++) {
    const cur = pts[i], next = pts[(i + 1) % P];
    if (angleAt(i) > CORNER_DEG || angleAt((i + 1) % P) > CORNER_DEG) {
      d += `L${n(next[0])} ${n(next[1])}`;
      continue;
    }
    const prev = pts[(i - 1 + P) % P], after = pts[(i + 2) % P];
    const c1 = [cur[0] + (next[0] - prev[0]) / 6, cur[1] + (next[1] - prev[1]) / 6];
    const c2 = [next[0] - (after[0] - cur[0]) / 6, next[1] - (after[1] - cur[1]) / 6];
    d += `C${n(c1[0])} ${n(c1[1])},${n(c2[0])} ${n(c2[1])},${n(next[0])} ${n(next[1])}`;
  }
  return d + "Z";
}

const perimeter = (p) => p.reduce((s, q, i) => s + Math.hypot(q[0] - p[(i + 1) % p.length][0], q[1] - p[(i + 1) % p.length][1]), 0);

let nodes = 0;
const paths = loops
  .filter((l) => perimeter(l) >= MIN_LOOP_PX)
  .map((l) => {
    const simple = rdp(l, EPSILON);
    nodes += simple.length;
    return toPath(simple);
  });

const raw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}"><path fill="${BLUE}" fill-rule="evenodd" d="${paths.join("")}"/></svg>`;
const out = optimize(raw, { multipass: true, floatPrecision: 2 }).data;
writeFileSync(join(HERE, "mark.svg"), out);

console.log(`contornos: ${loops.length} brutos, ${paths.length} mantidos`);
console.log(`nós: ${nodes}`);
console.log(`mark.svg: ${(statSync(join(HERE, "mark.svg")).size / 1024).toFixed(1)} kB`);
