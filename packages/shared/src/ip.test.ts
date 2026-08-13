import { describe, expect, it } from "vitest";
import { shortenIp } from "./ip.js";

describe("shortenIp", () => {
  it("shortens the /64 Better Auth stores, which was the real case on screen", () => {
    expect(shortenIp("2804:0ebc:b024:0c00:0000:0000:0000:0000")).toBe("2804:ebc:b024:c00::");
  });

  it("leaves IPv4 as it is", () => {
    expect(shortenIp("172.68.19.152")).toBe("172.68.19.152");
  });

  it("collapses the LONGEST run of zeros, not the first", () => {
    expect(shortenIp("2001:0db8:0000:0001:0000:0000:0000:0001")).toBe("2001:db8:0:1::1");
  });

  it("on a tie it collapses the first run, as RFC 5952 requires", () => {
    expect(shortenIp("2001:0000:0000:0001:0001:0000:0000:0001")).toBe("2001::1:1:0:0:1");
  });

  it("does not use :: for a single zero group, which would have two valid spellings", () => {
    expect(shortenIp("2001:db8:1:0:2:3:4:5")).toBe("2001:db8:1:0:2:3:4:5");
  });

  it("collapses the all-zero address", () => {
    expect(shortenIp("0000:0000:0000:0000:0000:0000:0000:0000")).toBe("::");
  });

  it("returns anything unrecognised intact, instead of hiding the value", () => {
    expect(shortenIp("2804:ebc::")).toBe("2804:ebc::");
    expect(shortenIp("not-an-ip")).toBe("not-an-ip");
    expect(shortenIp("2001:zzzz:0:0:0:0:0:1")).toBe("2001:zzzz:0:0:0:0:0:1");
  });

  it("with no address, it says it does not know", () => {
    expect(shortenIp(null)).toBe("unknown");
    expect(shortenIp(undefined)).toBe("unknown");
    expect(shortenIp("")).toBe("unknown");
  });
});
