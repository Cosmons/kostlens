/**
 * The transactional email template.
 *
 * Why it exists: with no branding at all, an email saying "your spend passed
 * $2,000, click here" is indistinguishable from phishing, and the right person
 * does the right thing, which is not to click. In an email the brand is not
 * decoration, it is the only proof of who is talking, because there is no
 * address bar to check.
 *
 * The brand is the REAL logo, served from kostlens.com/wordmark-email.png.
 *
 * That file is the light-background wordmark with an opaque WHITE plate baked
 * into the pixels, and the plate is the whole point. Mail clients in dark mode
 * repaint the card behind the logo; they never repaint pixels inside an image.
 * Without the plate, "Kost" is drawn in the ink colour, the card turns dark
 * underneath it, and the mark arrives reading "Lens" with a floating symbol.
 * That is the same failure that already happened once with `wordmark.png`
 * (which has "Kost" in WHITE, drawn for the dashboard's dark background), and
 * it is worth the belt and braces: an email about money carrying half a brand
 * looks exactly like the scam the brand exists to rule out.
 *
 * The plate has rounded corners, which is not decoration. Square, it reads in
 * dark mode as a rendering fault: a white rectangle where an image failed to
 * load transparently. Rounded, it reads as a badge somebody drew on purpose,
 * which is the difference between "this email is broken" and "this email is
 * from a company".
 *
 * On a white card the plate is invisible, so light mode is unchanged. The
 * `height` accounts for the padding baked in with it, which is why it is 35px
 * and not the 24px the logo itself occupies. The padding is deliberately small
 * enough that the 4.5px it indents the mark by needs no negative margin to
 * correct: Outlook drops negative margins, so a layout that depended on one
 * would break in the single client this whole plate exists for.
 *
 * The `color-scheme` declarations come first, and they are the preferred fix
 * rather than a backup: Apple Mail, iOS Mail and Outlook on the web honour
 * them and leave the card white, so nothing gets inverted in the first place.
 * Outlook on Windows ignores them and inverts anyway, which is exactly the
 * client the plate is there for.
 *
 * The first version of this drew a blue square with a "K" in HTML, arguing
 * that corporate clients block remote images. The blocking is real, but the
 * argument was wrong on two counts: that "K" was never the KostLens logo, it
 * was a symbol invented before the brand existed, copied from an old file. And
 * sending the wrong brand is worse than any rendering risk. Besides, a blocked
 * image with `alt` does not become a broken square: it becomes the word
 * "KostLens", which is exactly what was wanted.
 *
 * The TEXT version goes along with it. It is not a decorative fallback: some
 * clients show the text, filters score senders who send both parts better, and
 * the original password-reset comment was right to worry about deliverability.
 * The change here is adding HTML without giving up the text, not swapping one
 * for the other.
 */

/**
 * Escapes whatever is going to become HTML.
 *
 * NOT a nicety: the person's name goes into the email body and they choose it.
 * A name with `<` would close the tag and leave the rest of the template
 * crooked in the best case; in the worst, someone signs up with a name that
 * injects an anchor pointing somewhere else, and the email leaves OUR account
 * carrying another person's link. SPF and DKIM authenticated, no less.
 */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface EmailContent {
  /** Heading inside the body. The subject travels separately, in the caller. */
  heading: string;
  /** Paragraphs, in order. Plain text; escaping happens here. */
  paragraphs: string[];
  /** Button and link. Absent = an email that only informs. */
  action?: { label: string; url: string };
  /** Last line, smaller and dimmed. E.g. "If this wasn't you, ignore it." */
  footnote?: string;
}

const BLUE = "#3987e5";
const INK = "#1a1a19";
const DIM = "#6b6a64";

/**
 * The same content in both shapes. The caller sends both to the provider:
 * `html` and `text`.
 */
export function renderEmail(content: EmailContent): { html: string; text: string } {
  const { heading, paragraphs, action, footnote } = content;

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<style>:root { color-scheme: only light; supported-color-schemes: only light; }</style>
</head>
<body style="margin:0;padding:0;background:#f5f5f4;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f5f5f4;padding:32px 16px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e4e1;border-radius:12px;">
<tr><td style="padding:28px 32px;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;">
<img src="https://kostlens.com/wordmark-email.png" alt="KostLens" height="35" style="height:35px;width:auto;display:block;margin:0 0 19px;border:0;" />
<h1 style="margin:0 0 14px;font-size:19px;font-weight:650;color:${INK};">${escapeHtml(heading)}</h1>
${paragraphs
  .map(
    (p) =>
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${INK};">${escapeHtml(p)}</p>`,
  )
  .join("\n")}
${
  action
    ? `<p style="margin:22px 0;"><a href="${escapeHtml(action.url)}" style="display:inline-block;background:${BLUE};color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;padding:11px 20px;border-radius:8px;">${escapeHtml(action.label)}</a></p>
<p style="margin:0 0 14px;font-size:13px;line-height:1.6;color:${DIM};">Or paste this into your browser:<br><span style="color:${BLUE};word-break:break-all;">${escapeHtml(action.url)}</span></p>`
    : ""
}
${footnote ? `<p style="margin:20px 0 0;font-size:13px;line-height:1.6;color:${DIM};">${escapeHtml(footnote)}</p>` : ""}
</td></tr></table>
<p style="margin:16px 0 0;font:400 12px/1.6 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:${DIM};">KostLens · kostlens.com</p>
</td></tr></table>
</body></html>`;

  const text = [
    heading,
    "",
    ...paragraphs,
    ...(action ? ["", action.url] : []),
    ...(footnote ? ["", footnote] : []),
    "",
    "KostLens",
  ].join("\n");

  return { html, text };
}
