// next.config.ts: the old /apps link reaches the apps settings, and ARCHWAY_ADMIN_ALLOWED_DEV_ORIGINS adds hosts that may load the dev server.
import { describe, expect, it } from "vitest";
import config from "../../next.config.ts";
import { allowedDevOrigins } from "../../src/lib/dev-origins.ts";

describe("allowedDevOrigins", () => {
  it("is the loopback hosts when the variable is unset or empty", () => {
    expect(allowedDevOrigins(undefined)).toEqual(["127.0.0.1", "localhost"]);
    expect(allowedDevOrigins("")).toEqual(["127.0.0.1", "localhost"]);
    expect(allowedDevOrigins(" , ,")).toEqual(["127.0.0.1", "localhost"]);
  });

  it("adds each comma-separated host once, trimmed, after the loopback hosts", () => {
    expect(allowedDevOrigins(" pilot-admin.example.com ,localhost, *.tunnel.example ,pilot-admin.example.com")).toEqual([
      "127.0.0.1", "localhost", "pilot-admin.example.com", "*.tunnel.example",
    ]);
  });
});

describe("redirects", () => {
  it("sends /apps to /settings/apps, not permanently", async () => {
    expect(await config.redirects?.()).toContainEqual({ source: "/apps", destination: "/settings/apps", permanent: false });
  });
});

describe("headers", () => {
  it("sends Strict-Transport-Security for two years on every page and on the packing slips", async () => {
    const rules = (await config.headers?.()) ?? [];
    expect(rules.map((rule) => rule.source)).toEqual(["/((?!api/packing-slips(?:/|$)).*)", "/api/packing-slips"]);
    for (const rule of rules) expect(rule.headers).toContainEqual({ key: "Strict-Transport-Security", value: "max-age=63072000" });
  });
});
