/**
 * Every brand asset, from one file.
 *
 *   node brand/build.mjs
 *
 * `mark.png` is the master and the ONLY thing in this repository that is
 * artwork rather than output. Everything else here and in
 * `apps/landing/public/` is generated, so a change to the mark is one command
 * away from being everywhere, and nothing can drift by being edited alone.
 *
 * The master was itself derived from a generated image, and the two defects
 * that always come with one are already fixed in it: the colour is exactly
 * `--accent`, and the alpha is solved rather than cut, so edges are smooth and
 * there is no white halo. See the git history for that commit.
 *
 * sharp comes in through the workspace's own dependencies; there is no package
 * manifest here on purpose, because this runs by hand a few times a year.
 */
import sharp from "sharp";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { statSync, readFileSync, writeFileSync } from "node:fs";
import { loadFont, textPath } from "./glyphs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, "..", "apps", "landing", "public");
const WEB = join(HERE, "..", "apps", "web", "public");

const MASTER = join(HERE, "mark.png");
const BLUE = "#3987e5";
const INK = "#0d0d0d";
const WHITE = "#ffffff";

/**
 * Every letter below is drawn from the font files in `fonts/`, never requested
 * by name. Asking by name is what broke this before: the renderer substitutes
 * silently when a font is missing, so the wordmark shipped in Segoe UI for
 * weeks while the site around it was in Inter. See glyphs.mjs for the proof and
 * for why the licence made that worse than a cosmetic bug.
 */
const SEMIBOLD = loadFont(join(HERE, "fonts", "Inter-SemiBold.ttf"));
const BOLD = loadFont(join(HERE, "fonts", "Inter-Bold.ttf"));
const REGULAR = loadFont(join(HERE, "fonts", "Inter-Regular.ttf"));

/**
 * The mark is 68 of a 76-unit box, not 88 of 100. The taller box made the
 * symbol 21px and the letters 11px at a 24px display height, next to 14px
 * navigation: the brand read as a caption for its own icon.
 */
const KOST = textPath(SEMIBOLD, "Kost", 58, 82, 57, -1.5);
const LENS = textPath(SEMIBOLD, "Lens", 58, 82 + KOST.width, 57, -1.5);
const LOCKUP_W = Math.round(82 + KOST.width + LENS.width);

const lockup = (kostColour, uri) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${LOCKUP_W} 76">
  <image href="${uri}" x="0" y="4" width="68" height="68"/>
  <path fill="${kostColour}" d="${KOST.d}"/>
  <path fill="${BLUE}" d="${LENS.d}"/>
</svg>`;

/**
 * The same lockup with the mark as geometry instead of an embedded bitmap, so
 * it can be printed at any size. It reads the traced mark rather than tracing
 * again, which is why `vectorise.mjs` has to have run first; the geometry above
 * is defined once here so the printed lockup and the on-screen one cannot
 * drift apart.
 */
const vectorLockup = (kostColour) => {
  const traced = readFileSync(join(HERE, "mark.svg"), "utf8");
  const path = traced.match(/\sd="([^"]+)"/);
  if (!path) throw new Error("mark.svg has no path: run `node brand/vectorise.mjs` first");
  const box = traced.match(/viewBox="0 0 (\d+)/);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${LOCKUP_W} 76" width="${LOCKUP_W}" height="76">
<g transform="translate(0 4) scale(${(68 / Number(box[1])).toFixed(6)})"><path fill="${BLUE}" fill-rule="evenodd" d="${path[1]}"/></g>
<path fill="${kostColour}" d="${KOST.d}"/>
<path fill="${BLUE}" d="${LENS.d}"/>
</svg>`;
};

/**
 * Some pieces are served by BOTH apps, so they are written to both public
 * directories from the one pipeline. They used to be copied by hand into
 * apps/web, which is how the dashboard ended up serving a wordmark from an
 * older lockup than the site's: the copy was never a second source of truth on
 * purpose, it just stopped being updated and nobody could see both at once.
 */
const made = [];
const emit = async (dirs, name, pipeline) => {
  const buf = await pipeline.toBuffer();
  for (const dir of [dirs].flat()) {
    const p = join(dir, name);
    writeFileSync(p, buf);
    made.push(p);
  }
};

const master = await sharp(MASTER).png().toBuffer();
const uri = "data:image/png;base64," + master.toString("base64");
console.log("mark.png: uma arte so, usada em tudo sem excecao\n");

// ---- what the site serves -------------------------------------------------

// Google only considers a favicon whose side is a multiple of 48; anything else
// is discarded for the domain initial in a grey square.
//
// The SAME art as everywhere else. There used to be a simplified mark here,
// with the bars stripped out by a connected-component pass, because three thin
// bars turned to mush below about 24px. The drawing changed: two chunky bars
// still read at 20 and 24, and at a true 16 both versions are equally a blob,
// so the exception bought nothing and cost the brand a second face.
await emit([PUBLIC, WEB], "favicon.png", sharp(master).resize(96, 96).png({ compressionLevel: 9 }));

// Opaque. iOS composites a transparent home-screen icon onto black, which is
// why the previous one looked like a dark square on a light home screen.
await emit(PUBLIC, "apple-touch-icon.png",
  sharp(master).resize(132, 132)
    .extend({ top: 24, bottom: 24, left: 24, right: 24, background: WHITE })
    .flatten({ background: WHITE }).png());

// "light" means FOR A LIGHT BACKGROUND, so wordmark-light.png carries the DARK
// word. wordmark.png is what the site's own dark header uses, so its "Kost" is
// white. Backwards, this ships a header that reads "Lens".
//
// BOTH are 128 tall, and that is Google's number: the knowledge-panel logo has
// a 112px minimum per side. The light one used to be 96, which is under it, and
// the light one is what the home page's JSON-LD actually points at, so the
// field Google reads was the one failing the rule. wordmark.png is also the
// header of every transactional email, drawn at 24px (packages/shared/src/email.ts).
await emit([PUBLIC, WEB], "wordmark.png", sharp(Buffer.from(lockup(WHITE, uri)), { density: 900 }).resize({ height: 128 }).png());
await emit(PUBLIC, "wordmark-light.png", sharp(Buffer.from(lockup(INK, uri)), { density: 900 }).resize({ height: 128 }).png());

// The white plate is baked into the pixels: Outlook's dark theme repaints the
// background behind a transparent PNG and a dark wordmark vanishes into it.
//
// ROUNDED, and that is not decoration. The email body is #f5f5f4 with a white
// card, declared `color-scheme: only light`, so on every client that respects
// it the plate is white on white and cannot be seen at all. The one place it
// shows is Outlook in dark mode, and there a hard white RECTANGLE reads as a
// rendering fault while a rounded plate reads as a badge. The radius is 26 of
// 184, so at the 35px the email draws it lands at about 5px.
const em = await sharp(Buffer.from(lockup(INK, uri)), { density: 900 }).resize({ height: 120 }).png().toBuffer();
const emMeta = await sharp(em).metadata();
const plateW = emMeta.width + 64;
const plate = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${plateW}" height="184"><rect width="${plateW}" height="184" rx="26" ry="26" fill="${WHITE}"/></svg>`,
);
await emit(PUBLIC, "wordmark-email.png",
  sharp(plate)
    .composite([{ input: em, left: 32, top: Math.round((184 - emMeta.height) / 2) }])
    .png());

/*
 * og.png: what a link to kostlens.com looks like pasted into Reddit, Slack or X.
 *
 * This card carries the PITCH, not the logo. A version that showed the wordmark
 * centred over "AI cost observability" shipped for a few hours and it wasted
 * the only 1200x630 anyone reads before deciding whether to click: the category
 * is not the argument, and a brand nobody has heard of yet sells nothing on its
 * own. The headline is the same one the landing opens with, so the promise in
 * the preview and the promise on the page are the same sentence.
 *
 * The provider line is there because it answers, in four words, the question
 * that stops most people: "is my stack in this?"
 */
const ogMark = await sharp(Buffer.from(lockup(WHITE, uri)), { density: 900 }).resize({ height: 38 }).png().toBuffer();
const ogArt = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <defs>
    <radialGradient id="glow" cx="0.22" cy="0.12" r="0.62">
      <stop offset="0%" stop-color="${BLUE}" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="${BLUE}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="630" fill="${INK}"/>
  <rect width="1200" height="630" fill="url(#glow)"/>
  <path fill="#ffffff" d="${textPath(BOLD, "Every AI tool has a dashboard.", 58, 76, 330, -1.6).d}"/>
  <path fill="${BLUE}" d="${textPath(BOLD, "None of them add up.", 58, 76, 404, -1.6).d}"/>
  <path fill="#918f88" d="${textPath(REGULAR, "OpenAI, Anthropic, Cursor, Copilot and anything else you pay for.", 25, 76, 486).d}"/>
</svg>`);
await emit(PUBLIC, "og.png",
  sharp(ogArt, { density: 300 })
    .resize(1200, 630)
    .composite([{ input: ogMark, left: 76, top: 82 }])
    .flatten({ background: INK })
    .png());

// ---- what people upload by hand, outside the repo --------------------------

// Stripe draws its Icon field INSIDE A CIRCLE on Checkout, so the mark needs
// room on all four sides or the circle crops it.
await emit(HERE, "icon-round-512.png",
  sharp(master).resize(344, 344)
    .extend({ top: 84, bottom: 84, left: 84, right: 84, background: INK })
    .flatten({ background: INK }).png());

// Square avatar: GitHub organisation, npm organisation.
await emit(HERE, "icon-512.png",
  sharp(master).resize(400, 400)
    .extend({ top: 56, bottom: 56, left: 56, right: 56, background: INK })
    .flatten({ background: INK }).png());

// Print: a t-shirt, a banner, a sticker. No bitmap and no font dependency, so
// a print shop opens it anywhere and it stays sharp at any size. "light" keeps
// the same meaning it has everywhere else here: FOR a light background.
const vectors = [["wordmark.svg", WHITE], ["wordmark-light.svg", INK]];
for (const [name, colour] of vectors) writeFileSync(join(HERE, name), vectorLockup(colour));

console.log("gerados:");
const show = (p, note) => {
  const rel = p.replace(join(HERE, ".."), "").replace(/\\/g, "/").replace(/^\//, "");
  console.log("  " + rel.padEnd(38), note.padEnd(21), (statSync(p).size / 1024).toFixed(1) + "KB");
};
for (const p of made) {
  const m = await sharp(p).metadata();
  show(p, `${m.width}x${m.height} ` + (m.hasAlpha ? "alpha" : "opaco"));
}
for (const [name] of vectors) show(join(HERE, name), `${LOCKUP_W}x76 vetor`);
