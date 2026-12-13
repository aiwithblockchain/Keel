import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BASE = "https://keel.test";

describe("GET /v1/health", () => {
  it("returns ok without auth, cache disabled", async () => {
    const response = await SELF.fetch(`${BASE}/v1/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true });
  });

  it("supports HEAD with no body", async () => {
    const response = await SELF.fetch(`${BASE}/v1/health`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
  });

  it("rejects other methods with 405 and Allow", async () => {
    const response = await SELF.fetch(`${BASE}/v1/health`, { method: "POST" });
    expect(response.status).toBe(405);
    const allow = response.headers.get("allow") ?? "";
    expect(allow).toContain("GET");
    expect(allow).toContain("HEAD");
  });
});
