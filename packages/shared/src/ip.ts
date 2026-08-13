/**
 * IPv6 in its short form, for human reading.
 *
 * The address we store arrives expanded and with the tail zeroed on purpose:
 * it is the NETWORK (the provider's /64), not the device. Good for privacy,
 * terrible for reading: the active sessions table showed
 * `2804:0ebc:b024:0c00:0000:0000:0000:0000`, a wall of zeros taking the whole
 * column without helping anyone recognise their own connection.
 *
 * This applies the canonical form from RFC 5952: leading zeros in each group
 * disappear, and the LONGEST run of zero groups becomes `::`. The example
 * above becomes `2804:ebc:b024:c00::`. IPv4 and anything that is not an
 * eight-group IPv6 pass through untouched: this function is presentation, not
 * validation, and must never hide a value it did not understand.
 */
export function shortenIp(ip?: string | null): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;

  const groups = ip.split(":");
  if (groups.length !== 8) return ip;
  if (!groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return ip;

  const trimmed = groups.map((g) => g.replace(/^0+(?=.)/, "").toLowerCase());

  let bestStart = -1;
  let bestLen = 0;
  let start = -1;
  for (let i = 0; i <= trimmed.length; i += 1) {
    if (i < trimmed.length && trimmed[i] === "0") {
      if (start < 0) start = i;
    } else if (start >= 0) {
      const len = i - start;
      // `>` and not `>=`: on a tie the first run wins, as the RFC requires.
      if (len > bestLen) {
        bestStart = start;
        bestLen = len;
      }
      start = -1;
    }
  }

  // A single zero group does not become `::`. This is not about saving space
  // (`1:0:2` and `1::2` are the same length): the rule exists so one address
  // does not have two valid spellings, which would break any text comparison.
  if (bestLen < 2) return trimmed.join(":");

  return `${trimmed.slice(0, bestStart).join(":")}::${trimmed.slice(bestStart + bestLen).join(":")}`;
}
