import { describe, expect, it } from "vitest";
import { escapeHtml, renderEmail } from "./email.js";

describe("escapeHtml", () => {
  it("neutralises anything that would close a tag", () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;",
    );
    expect(escapeHtml("Ana & Cia")).toBe("Ana &amp; Cia");
    expect(escapeHtml("O'Brien")).toBe("O&#39;Brien");
  });

  it("leaves ordinary text alone", () => {
    expect(escapeHtml("Ana Ribeiro")).toBe("Ana Ribeiro");
  });
});

describe("renderEmail", () => {
  it("escapes the person's name inside the body", () => {
    // The case that matters: the name comes from signup, so it is chosen by
    // the person receiving the email, or by someone who wants to use OUR
    // authenticated domain to send THEIR link. Without escaping, the anchor
    // below would go out live from an account with valid SPF and DKIM.
    const { html } = renderEmail({
      heading: "Reset your password",
      paragraphs: ['Hi <a href="https://evil.example">click</a>,'],
    });
    expect(html).not.toContain('<a href="https://evil.example"');
    expect(html).toContain("&lt;a href=&quot;https://evil.example&quot;&gt;");
  });

  it("escapes the button url too", () => {
    const { html } = renderEmail({
      heading: "x",
      paragraphs: [],
      action: { label: "Open", url: 'https://app.kostlens.com/r?t=1"><b>' },
    });
    expect(html).not.toContain('"><b>');
  });

  it("delivers both versions with the same content", () => {
    const { html, text } = renderEmail({
      heading: "Confirm your email",
      paragraphs: ["Confirm this address to secure your account."],
      action: { label: "Confirm", url: "https://app.kostlens.com/verify?t=abc" },
      footnote: "If this wasn't you, ignore this email.",
    });
    // The link has to be in BOTH: whoever reads the text version must be able
    // to finish the action, otherwise the fallback is not a fallback.
    expect(html).toContain("https://app.kostlens.com/verify?t=abc");
    expect(text).toContain("https://app.kostlens.com/verify?t=abc");
    expect(text).toContain("Confirm this address to secure your account.");
    expect(text).toContain("If this wasn't you, ignore this email.");
  });

  it("uses the REAL logo, degrading to text when images are blocked", () => {
    // The first version drew a blue square with a "K" in HTML. That "K" was
    // never the KostLens mark: it was a symbol invented before the logo
    // existed. Sending the wrong brand is worse than any rendering risk, and
    // `alt` covers the client that blocks images: instead of a broken square,
    // the word shows up.
    const { html } = renderEmail({ heading: "x", paragraphs: [] });
    // The plated variant, and neither of the other two. wordmark.png has "Kost"
    // in white and the card is white, so the first alert that actually went out
    // announced itself as just "Lens"; wordmark-light.png fixed that and then
    // lost the same half in Outlook's dark mode, which repaints the card behind
    // the ink-coloured letters.
    expect(html).toContain('src="https://kostlens.com/wordmark-email.png"');
    expect(html).toContain('alt="KostLens"');
  });

  it("asks the client not to invert the card in the first place", () => {
    // The plate covers Outlook, which ignores this. Everywhere that honours it,
    // the card simply stays white and nothing is repainted at all.
    const { html } = renderEmail({ heading: "x", paragraphs: [] });
    expect(html).toContain('name="color-scheme" content="light"');
    expect(html).toContain("color-scheme: only light");
  });
});
