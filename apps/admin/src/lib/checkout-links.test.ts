import { describe, expect, it } from "vitest";
import {
  blankLinkForm, buyUrl, createLinkBody, linkFormFrom, linkStatus, parseTagList, saveProblem, slugify, slugProblem, updateLinkBody, usesLabel,
  withCreatorSamplePreset, withTitle, type CheckoutLinkView, type LinkFormState,
} from "./checkout-links.ts";
import { breadcrumbsForPath, commandsForRole, navForRole } from "./nav.ts";
import { ALLOWED_PREFIXES, proxyPathProblem } from "./proxy-prefixes.ts";

const view = (over: Partial<CheckoutLinkView> = {}): CheckoutLinkView => ({
  id: "01a28aef-b71b-7f1f-809c-abc369bd8c44", slug: "spring-drop", url: "/buy/spring-drop", title: "Spring drop",
  // Postgres jsonb orders object keys by length, so the engine returns `quantity` before `variantLegacyId` and `value` before `key`.
  lines: [{ quantity: 2, variantLegacyId: "4369571037" }], discountCode: "SPRING10", note: null, attributes: [{ value: "mail", key: "utm_source" }],
  tags: ["campaign"], enabled: true, maxUses: null, usesCount: 0, expiresAt: null, version: 3, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  ...over,
});
const form = (over: Partial<LinkFormState> = {}): LinkFormState => ({ ...blankLinkForm(), title: "Spring drop", slug: "spring-drop", lines: [{ variantLegacyId: "4369571037", quantity: "2" }], ...over });

describe("slugs", () => {
  it("suggests a slug from the title the engine accepts", () => {
    expect(slugify("Alice's Free Sample!")).toBe("alices-free-sample");
    expect(slugify("  Été — Crème Brûlée 2026 ")).toBe("ete-creme-brulee-2026");
    expect(slugify("-".repeat(5) + "x".repeat(100))).toHaveLength(80);
    expect(slugify("a".repeat(79) + " b")).toBe("a".repeat(79));
    expect(slugProblem(slugify("Alice's Free Sample!"))).toBeNull();
  });

  it("refuses what /buy/<slug> would not serve", () => {
    for (const ok of ["ab", "spring-drop", "1-2", "a".repeat(80)]) expect(slugProblem(ok), ok).toBeNull();
    for (const bad of ["", "a", "Upper", "-lead", "has space", "a:b", "a".repeat(81)]) expect(slugProblem(bad), bad).not.toBeNull();
  });

  it("follows the title until the slug is edited", () => {
    const typed = withTitle(blankLinkForm(), "Holiday Bundle");
    expect(typed.slug).toBe("holiday-bundle");
    expect(withTitle({ ...typed, slug: "mine", slugEdited: true }, "Other").slug).toBe("mine");
  });
});

describe("status, uses and the copyable URL", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  it("derives the status in the engine's order: paused, expired, exhausted, active", () => {
    expect(linkStatus(view(), now)).toBe("active");
    expect(linkStatus(view({ enabled: false, expiresAt: "2020-01-01T00:00:00Z", maxUses: 1, usesCount: 1 }), now)).toBe("paused");
    expect(linkStatus(view({ expiresAt: "2026-12-18T12:00:00Z", maxUses: 1, usesCount: 1 }), now)).toBe("expired");
    expect(linkStatus(view({ expiresAt: "2026-12-19T00:00:00Z", maxUses: 1, usesCount: 1 }), now)).toBe("exhausted");
    expect(linkStatus(view({ maxUses: 2, usesCount: 1 }), now)).toBe("active");
  });

  it("shows uses against the cap, or infinity", () => {
    expect(usesLabel(view({ usesCount: 3 }))).toBe("3 / ∞");
    expect(usesLabel(view({ usesCount: 1, maxUses: 1 }))).toBe("1 / 1");
  });

  it("builds the URL on the shop's domain, or the path alone", () => {
    expect(buyUrl("spring-drop", "shop.example.com")).toBe("https://shop.example.com/buy/spring-drop");
    expect(buyUrl("spring-drop", "http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000/buy/spring-drop");
    expect(buyUrl("spring-drop", null)).toBe("/buy/spring-drop");
  });
});

describe("the create payload", () => {
  it("sends every field in the engine's shape", () => {
    const res = createLinkBody(form({
      discountCode: " CREATORFREE ", maxUses: "1", expiresAt: "2026-12-31T23:30", note: "seeding", tags: "creator-sample, trybe, trybe,",
      attributes: [{ key: " creator ", value: "alice" }, { key: "", value: "" }], enabled: false,
    }));
    expect(res).toEqual({
      ok: true,
      body: {
        slug: "spring-drop", title: "Spring drop", lines: [{ variantLegacyId: "4369571037", quantity: 2 }], discountCode: "CREATORFREE", note: "seeding",
        attributes: [{ key: "creator", value: "alice" }], tags: ["creator-sample", "trybe"], enabled: false, maxUses: 1, expiresAt: new Date("2026-12-31T23:30").toISOString(),
      },
    });
  });

  it("sends empty optional fields as null or empty lists", () => {
    const res = createLinkBody(form());
    expect(res.ok && res.body).toMatchObject({ discountCode: null, note: null, attributes: [], tags: [], enabled: true, maxUses: null, expiresAt: null });
  });

  it("names the first mistake and its field", () => {
    const cases: [Partial<LinkFormState>, string][] = [
      [{ title: " " }, "title"],
      [{ slug: "Bad Slug" }, "slug"],
      [{ lines: [] }, "lines"],
      [{ lines: [{ variantLegacyId: "gid://shopify/ProductVariant/1", quantity: "1" }] }, "lines.0.variantLegacyId"],
      [{ lines: [{ variantLegacyId: "7", quantity: "1" }, { variantLegacyId: "7", quantity: "2" }] }, "lines.1.variantLegacyId"],
      [{ lines: [{ variantLegacyId: "7", quantity: "0" }] }, "lines.0.quantity"],
      [{ lines: [{ variantLegacyId: "7", quantity: "1.5" }] }, "lines.0.quantity"],
      [{ maxUses: "0" }, "maxUses"],
      [{ maxUses: "-1" }, "maxUses"],
      [{ expiresAt: "not a date" }, "expiresAt"],
      [{ attributes: [{ key: "_checkout_link_tags", value: "spoof" }] }, "attributes.0.key"],
      [{ attributes: [{ key: "", value: "orphan" }] }, "attributes.0.key"],
      [{ attributes: [{ key: "a", value: "1" }, { key: "a", value: "2" }] }, "attributes.1.key"],
    ];
    for (const [over, field] of cases) {
      const res = createLinkBody(form(over));
      expect(res.ok, JSON.stringify(over)).toBe(false);
      if (!res.ok) expect(res.field, JSON.stringify(over)).toBe(field);
    }
  });
});

describe("the creator $0 sample preset", () => {
  it("sets one use and adds the creator-sample tag once", () => {
    const once = withCreatorSamplePreset(form({ tags: "trybe" }));
    expect([once.maxUses, parseTagList(once.tags)]).toEqual(["1", ["trybe", "creator-sample"]]);
    expect(parseTagList(withCreatorSamplePreset(once).tags)).toEqual(["trybe", "creator-sample"]);
  });
});

describe("the update payload", () => {
  it("round-trips a link with no changes to the version alone", () => {
    const link = view({ maxUses: 5, expiresAt: "2026-12-31T23:30:45.000Z", note: "n" });
    expect(updateLinkBody(linkFormFrom(link), link)).toEqual({ ok: true, body: { expectedVersion: 3 } });
  });

  it("ignores jsonb key order in lines and attributes", () => {
    const link = view({ lines: [{ quantity: 2, variantLegacyId: "4369571037" }, { quantity: 1, variantLegacyId: "88" }], attributes: [{ value: "mail", key: "utm_source" }] });
    expect(link.lines.map((l) => Object.keys(l))).toEqual([["quantity", "variantLegacyId"], ["quantity", "variantLegacyId"]]);
    expect(updateLinkBody(linkFormFrom(link), link)).toEqual({ ok: true, body: { expectedVersion: 3 } });
    const lines = [{ variantLegacyId: "4369571037", quantity: "2" }, { variantLegacyId: "88", quantity: "3" }];
    expect(updateLinkBody({ ...linkFormFrom(link), lines }, link)).toEqual({
      ok: true, body: { expectedVersion: 3, lines: [{ variantLegacyId: "4369571037", quantity: 2 }, { variantLegacyId: "88", quantity: 3 }] },
    });
  });

  it("sends only what changed, at the version read, and never the slug", () => {
    const link = view();
    const s = { ...linkFormFrom(link), slug: "renamed", enabled: false, maxUses: "1", tags: "campaign, creator-sample", discountCode: "" };
    expect(updateLinkBody(s, link, 4)).toEqual({ ok: true, body: { expectedVersion: 4, enabled: false, maxUses: 1, tags: ["campaign", "creator-sample"], discountCode: null } });
  });

  it("clears an expiry and a cap with null", () => {
    const link = view({ maxUses: 2, expiresAt: "2026-12-31T23:30:00.000Z" });
    expect(updateLinkBody({ ...linkFormFrom(link), maxUses: "", expiresAt: "" }, link)).toEqual({ ok: true, body: { expectedVersion: 3, maxUses: null, expiresAt: null } });
  });

  it("refuses a bad edit before it is sent", () => {
    expect(updateLinkBody({ ...linkFormFrom(view()), maxUses: "zero" }, view())).toMatchObject({ ok: false, field: "maxUses" });
  });
});

describe("refused saves", () => {
  it("tells a taken slug from a stale version", () => {
    expect(saveProblem({ status: 409, error: "A checkout link with slug spring already exists" }).kind).toBe("slug_taken");
    expect(saveProblem({ status: 409, error: "Version conflict. The current version is 4" }).kind).toBe("stale");
    expect(saveProblem({ status: 422, error: "maxUses cannot be below the 2 uses already made" })).toEqual({ kind: "other", message: "maxUses cannot be below the 2 uses already made" });
    expect(saveProblem({ status: 500, error: null }).message).toBe("Request failed (500)");
  });
});

describe("proxy and navigation", () => {
  it("lets a person reach /checkout-links through the proxy, and refuses an agent", () => {
    expect(ALLOWED_PREFIXES.has("checkout-links")).toBe(true);
    for (const role of ["owner", "staff"]) {
      expect(proxyPathProblem(["checkout-links"], "GET", role)).toBeNull();
      expect(proxyPathProblem(["checkout-links", "01a28aef-b71b-7f1f-809c-abc369bd8c44"], "PATCH", role)).toBeNull();
    }
    expect(proxyPathProblem(["checkout-links"], "POST", "agent")).toMatchObject({ status: 403 });
  });

  it("lists Checkout links under Discounts for people only, with a Create command and a breadcrumb", () => {
    const children = (role: "owner" | "staff" | "agent") => navForRole(role).flatMap((g) => g.items).find((i) => i.id === "discounts")?.children ?? [];
    expect(children("owner")).toContainEqual({ id: "checkout-links", label: "Checkout links", href: "/checkout-links" });
    expect(children("staff").map((c) => c.id)).toContain("checkout-links");
    expect(children("agent").map((c) => c.id)).not.toContain("checkout-links");
    expect(commandsForRole("owner")).toContainEqual(expect.objectContaining({ label: "Create checkout link", href: "/checkout-links/new" }));
    expect(commandsForRole("agent").some((c) => c.href === "/checkout-links/new")).toBe(false);
    expect(breadcrumbsForPath("/checkout-links/new").map((c) => c.label)).toEqual(["Home", "Checkout links", "New"]);
  });
});
