// The wordmark is the user's own logo image (symbol + KostLens), trimmed and
// served transparent from public/wordmark.png. One image, used in every place
// the wordmark appears (login, onboarding, sidebar, invite, reset).
//
// `width`/`height` have to match the FILE, and not be a leftover number: the
// browser reserves space at that ratio before the image arrives, and a wrong
// ratio makes the header jump when it loads.
//
// `width: auto` + `alignSelf` are not cosmetic. Every parent here is a flex
// COLUMN (.side, .auth-card), and a column flex container stretches its
// children across the full width by default, and the image was being pulled to
// the sidebar's width with the height pinned at 22px, which turned the round
// aperture symbol into a flat ellipse. Fixing it at the component keeps the
// next flex parent from doing it again.
export function Wordmark() {
  return (
    <img
      src="/wordmark.png"
      alt="KostLens"
      width={561}
      height={128}
      style={{ height: 22, width: "auto", alignSelf: "flex-start", flexShrink: 0, display: "block" }}
    />
  );
}
