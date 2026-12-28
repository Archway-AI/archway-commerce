import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PublishingCard } from "../../src/app/(admin)/products/[id]/publishing-card.tsx";
import { ChannelsManager } from "../../src/app/(admin)/settings/sales-channels/channels-manager.tsx";
import { buildChannelPayload, handleOf, publishedSummary, publishingChanges, type ProductChannel, type SalesChannel } from "../../src/lib/channels.ts";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

vi.mock("../../src/components/editor-panel.tsx", () => ({ EditorPanel: ({ children }: { children: unknown }) => children }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const channel = (handle: string, name: string, extra: Partial<SalesChannel> = {}): SalesChannel => ({
  id: null, handle, name, kind: handle as SalesChannel["kind"], enabled: true, autoPublish: true, builtIn: true, publishedProductCount: 4,
  feed: handle === "online_store" ? null : { csv: `/feeds/${handle}/products.csv`, json: `/feeds/${handle}/products.json` }, ...extra,
});
const matrix: ProductChannel[] = [
  { id: null, handle: "online_store", name: "Online Store", kind: "online_store", enabled: true, autoPublish: true, published: true },
  { id: null, handle: "google", name: "Google & YouTube", kind: "google", enabled: true, autoPublish: true, published: true },
  { id: "c1", handle: "tiktok", name: "TikTok", kind: "tiktok", enabled: false, autoPublish: false, published: false },
];

describe("Sales channels", () => {
  const person = "owner";
  const wide = [channel("online_store", "Online Store"), channel("google", "Google & YouTube"), channel("tiktok", "TikTok", { enabled: false })];

  it("lists every channel with its switches, count and feed copy button", () => {
    const out = html(createElement(ChannelsManager, { initialChannels: wide, storefrontDomain: "shop.example.com", canEdit: true }));
    expect(out).toContain(">Online store<");
    expect(out.match(/>More</g) ?? []).toHaveLength(1);
    expect(out).toContain('href="/settings/domains"');
    expect(out).toContain("shop.example.com");
    expect(out).toContain("Google &amp; YouTube");
    expect(out).toContain("TikTok");
    expect(out).toContain("Inactive");
    expect(out).toContain("Copy Google &amp; YouTube feed address");
    expect(out).not.toContain("Copy Online Store feed address");
    expect(out).toContain("Add custom channel");
  });

  it("a read-only viewer sees no add button and no feed switches enabled", () => {
    const out = html(createElement(ChannelsManager, { initialChannels: wide, storefrontDomain: null, canEdit: false }));
    expect(out).not.toContain("Add custom channel");
    expect(out).toContain("Storefront domain not set");
  });

  it("builds the custom channel payload and its handle", () => {
    expect(buildChannelPayload("  ", true)).toEqual({ ok: false, error: "Enter a channel name." });
    expect(buildChannelPayload(" Kiosk App ", false)).toEqual({ ok: true, body: { name: "Kiosk App", kind: "headless", autoPublish: false } });
    expect(handleOf("Kiosk App v2!")).toBe("kiosk_app_v2");
  });

  it("the Publishing card shows a checkbox per channel and a summary", () => {
    const out = html(createElement(PublishingCard, { saved: matrix, desired: {}, onChange: () => {}, canEdit: true }));
    expect(out).toContain("Publishing");
    expect(out).toContain("Published on 2 of 3 channels");
    expect(out).toContain("TikTok");
    expect(out).toContain("(channel inactive)");
    expect(out).not.toContain("Save publishing");
  });

  it("sends only the channels that changed", () => {
    expect(publishingChanges(matrix, { online_store: true, google: false, tiktok: true })).toEqual([
      { channel: "google", published: false }, { channel: "tiktok", published: true },
    ]);
    expect(publishingChanges(matrix, {})).toEqual([]);
    expect(publishedSummary(matrix)).toBe("Published on 2 of 3 channels");
  });

  it("the proxy opens only the channel routes the screens use, to people", () => {
    expect(proxyPathProblem(["channels"], "GET", person)).toBeNull();
    expect(proxyPathProblem(["channels"], "POST", "staff")).toBeNull();
    expect(proxyPathProblem(["channels", "google"], "PATCH", person)).toBeNull();
    expect(proxyPathProblem(["channels", "google", "publications"], "PUT", person)).toBeNull();
    expect(proxyPathProblem(["channels", "google"], "DELETE", person)?.status).toBe(403);
    expect(proxyPathProblem(["channels"], "GET", "agent")?.status).toBe(403);
    expect(proxyPathProblem(["products", "p1", "channels"], "PUT", person)).toBeNull();
  });
});
