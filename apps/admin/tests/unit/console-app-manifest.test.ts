import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveAppDeepLink, validateConsoleAppManifest } from "@archwayai/console-kit/manifest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "../../src/app/.well-known/archway-console-app.json/route.ts";
import { COMMERCE_CONSOLE_APP_MANIFEST, resolveCommerceConsoleAppManifest } from "../../src/lib/console-app-manifest.ts";
import { NAV_SPEC } from "../../src/lib/nav.ts";

afterEach(() => vi.unstubAllEnvs());

function collectNavHrefs(): Set<string> {
  const hrefs = new Set<string>();
  for (const group of NAV_SPEC) {
    for (const item of group.items) {
      hrefs.add(item.href);
      for (const child of item.children ?? []) hrefs.add(child.href);
    }
  }
  return hrefs;
}

describe("Commerce console-app.manifest.json", () => {
  it("validates cleanly against archway.console-app.v1", () => {
    const manifestPath = resolve(process.cwd(), "../../console-app.manifest.json");
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    const result = validateConsoleAppManifest(parsed);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).toEqual(COMMERCE_CONSOLE_APP_MANIFEST);
    expect(result.manifest.appSlug).toBe("commerce");
    expect(result.manifest.launcherOrder).toBe(10);
    expect(result.manifest.storeScope).toBe("required");
    expect(result.manifest.auth).toEqual({
      mode: "oidc_jwt_v1",
      actorKinds: ["person"],
      allowedRoles: ["owner", "admin"],
      roleMap: { owner: "owner", admin: "staff" },
    });
  });

  it("declares only verified Admin routes and valid parameterized deep links", () => {
    const navHrefs = collectNavHrefs();
    const links = COMMERCE_CONSOLE_APP_MANIFEST.deepLinks ?? {};
    expect(Object.keys(links).length).toBeGreaterThanOrEqual(10);
    for (const [key, template] of Object.entries(links)) {
      if (template.includes("{")) {
        expect(resolveAppDeepLink(COMMERCE_CONSOLE_APP_MANIFEST, key, { id: "ord_123" })).toBe(
          `${COMMERCE_CONSOLE_APP_MANIFEST.surfaces.studioUrl}${template.replace("{id}", "ord_123")}`,
        );
      } else {
        expect(navHrefs.has(template), `deepLinks.${key} (${template}) must exist in NAV_SPEC`).toBe(true);
        expect(resolveAppDeepLink(COMMERCE_CONSOLE_APP_MANIFEST, key)).toBe(
          template === "/"
            ? COMMERCE_CONSOLE_APP_MANIFEST.surfaces.studioUrl
            : `${COMMERCE_CONSOLE_APP_MANIFEST.surfaces.studioUrl}${template}`,
        );
      }
    }
  });

  it("returns 404 in standalone mode when CONSOLE_OIDC_ENABLED !== true and COMMERCE_ADMIN_PUBLIC_URL is not configured", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    vi.stubEnv("COMMERCE_ADMIN_PUBLIC_URL", "");
    vi.stubEnv("COMMERCE_ENGINE_URL", "");
    expect(resolveCommerceConsoleAppManifest()).toBeNull();
    const res = GET();
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(JSON.stringify(await res.json())).not.toContain("commerce.archwayai.com");

    // Malformed COMMERCE_ADMIN_PUBLIC_URL in standalone mode also returns 404 rather than leaking hosted URLs.
    vi.stubEnv("COMMERCE_ADMIN_PUBLIC_URL", "http://evil.example.com/path?x=1");
    expect(resolveCommerceConsoleAppManifest()).toBeNull();
    expect(GET().status).toBe(404);

    // Explicitly configuring COMMERCE_ADMIN_PUBLIC_URL serves the manifest with that public URL.
    vi.stubEnv("COMMERCE_ADMIN_PUBLIC_URL", "https://admin.shop.example");
    const explicit = resolveCommerceConsoleAppManifest();
    expect(explicit?.surfaces.studioUrl).toBe("https://admin.shop.example");
    expect(GET().status).toBe(200);
  });

  it("serves /.well-known/archway-console-app.json with canonical defaults in Console mode and ignores invalid overrides", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
    vi.stubEnv("COMMERCE_ADMIN_PUBLIC_URL", "");
    vi.stubEnv("COMMERCE_ENGINE_URL", "");
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toEqual(COMMERCE_CONSOLE_APP_MANIFEST);

    vi.stubEnv("COMMERCE_ADMIN_PUBLIC_URL", "https://pilot-commerce.archwayai.com");
    vi.stubEnv("COMMERCE_ENGINE_URL", "https://pilot-api.commerce.archwayai.com");
    const overridden = resolveCommerceConsoleAppManifest();
    expect(overridden?.surfaces.studioUrl).toBe("https://pilot-commerce.archwayai.com");
    expect(overridden?.surfaces.apiBaseUrl).toBe("https://pilot-api.commerce.archwayai.com");

    vi.stubEnv("COMMERCE_ADMIN_PUBLIC_URL", "http://evil.example.com/path?x=1");
    vi.stubEnv("COMMERCE_ENGINE_URL", "https://127.0.0.1/internal");
    expect(resolveCommerceConsoleAppManifest()).toEqual(COMMERCE_CONSOLE_APP_MANIFEST);
  });
});
