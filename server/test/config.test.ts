/** WS 升级 IP 限流的默认值与环境变量覆盖规则（纯函数）。 */
import { describe, expect, it } from "vitest";

import { WS_IP_RATE_LIMIT, wsIpRateLimit } from "../src/config";

describe("wsIpRateLimit", () => {
  it("defaults to 10 when unset or empty", () => {
    expect(wsIpRateLimit({})).toBe(WS_IP_RATE_LIMIT);
    expect(wsIpRateLimit({ WS_IP_RATE_LIMIT: "" })).toBe(WS_IP_RATE_LIMIT);
    expect(wsIpRateLimit({ WS_IP_RATE_LIMIT: "   " })).toBe(WS_IP_RATE_LIMIT);
  });

  it("uses a positive integer override", () => {
    expect(wsIpRateLimit({ WS_IP_RATE_LIMIT: "60" })).toBe(60);
    expect(wsIpRateLimit({ WS_IP_RATE_LIMIT: " 60 " })).toBe(60);
    expect(wsIpRateLimit({ WS_IP_RATE_LIMIT: "1" })).toBe(1);
  });

  it("falls back to the default for invalid values", () => {
    for (const value of ["abc", "0", "-5", "1.5", "1e3", "+60", "60x"]) {
      expect(wsIpRateLimit({ WS_IP_RATE_LIMIT: value })).toBe(
        WS_IP_RATE_LIMIT,
      );
    }
  });

  it("falls back to the default for non-safe integers", () => {
    expect(
      wsIpRateLimit({ WS_IP_RATE_LIMIT: "999999999999999999999999" }),
    ).toBe(WS_IP_RATE_LIMIT);
  });
});
