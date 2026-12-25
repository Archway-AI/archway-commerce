import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { beginCheckout, newCart } from "../checkout/test-support.ts";
import { abandonedCheckoutOps, outbox } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("customer privacy settings and abandoned checkout ops (db/0871)", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("privacy_abandoned");
  });

  after(async () => {
    await w.done();
  });

  test("privacy settings read defaults, persist banner/opt-out/checkout toggle, and serve storefront endpoint", async () => {
    const initial = await w.ok("GET", "/privacy-settings", undefined);
    assert.equal(initial.bannerEnabled, false);
    assert.equal(initial.checkoutEmailMarketingEnabled, true);
    assert.equal(initial.version, 1);

    const updated = await w.ok("PATCH", "/privacy-settings", {
      expectedVersion: 1,
      bannerEnabled: true,
      bannerRegions: ["EEA", "UK", "US_CA"],
      bannerPosition: "bottom_right",
      bannerTheme: "custom",
      bannerBgHex: "#101828",
      bannerTextHex: "#f9fafb",
      bannerButtonHex: "#2563eb",
      bannerHeading: "Cookie choices",
      bannerBody: "Pick how we use cookies.",
      bannerAcceptLabel: "Allow all",
      bannerDeclineLabel: "Reject",
      bannerPreferencesLabel: "Manage",
      optOutEnabled: true,
      optOutRegions: ["US_CA", "US_VA"],
      optOutHeading: "Do not sell or share",
      optOutBody: "Opt out of ad sharing here.",
      optOutPageSlug: "privacy-choices",
      checkoutEmailMarketingEnabled: false,
    });
    assert.equal(updated.version, 2);
    assert.equal(updated.bannerEnabled, true);
    assert.equal(updated.bannerPosition, "bottom_right");
    assert.equal(updated.bannerBgHex, "#101828");
    assert.equal(updated.optOutPageSlug, "privacy-choices");
    assert.equal(updated.checkoutEmailMarketingEnabled, false);

    const events = await w.db.select().from(outbox).where(eq(outbox.topic, "shop/update"));
    assert.ok(events.some((e) => Array.isArray((e.payload as { changed?: string[] }).changed) && (e.payload as { changed: string[] }).changed.includes("privacy.bannerEnabled")));

    const badHex = await w.admin("PATCH", "/privacy-settings", { bannerBgHex: "not-a-color" });
    assert.equal(badHex.status, 400);

    const cartHidden = await newCart(w.shop, [{ variant: w.shop.A, quantity: 1 }]);
    const pageHidden = await w.app.request(`/checkout/${cartHidden.token}?key=${cartHidden.key}`);
    assert.equal(pageHidden.status, 200);
    const htmlHidden = await pageHidden.text();
    assert.ok(!htmlHidden.includes('id="f-marketing"'));

    const reEnabled = await w.ok("PATCH", "/privacy-settings", {
      expectedVersion: 2,
      checkoutEmailMarketingEnabled: true,
    });
    assert.equal(reEnabled.version, 3);
    const cartShown = await newCart(w.shop, [{ variant: w.shop.A, quantity: 1 }]);
    const pageShown = await w.app.request(`/checkout/${cartShown.token}?key=${cartShown.key}`);
    assert.equal(pageShown.status, 200);
    const htmlShown = await pageShown.text();
    assert.ok(htmlShown.includes('id="f-marketing"'));
  });

  test("abandoned checkouts support bulk archive/unarchive, editable staff notes, and blocked filter", async () => {
    const beforeList = await w.ok("GET", "/abandoned-checkouts", undefined);
    const baselineActive = beforeList.counts.all;

    const co = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.A, quantity: 1 }], [], "abandoned@example.com");
    const checkoutId = co.checkout.id;

    const initialList = await w.ok("GET", "/abandoned-checkouts", undefined);
    assert.equal(initialList.counts.all, baselineActive + 1);
    assert.equal(initialList.counts.archived, 0);
    assert.ok(initialList.abandonedCheckouts.some((row: { id: string }) => row.id === checkoutId));

    const noteRes = await w.ok("PATCH", `/abandoned-checkouts/${checkoutId}/note`, { staffNote: "Called customer, waiting on size confirmation" });
    assert.equal(noteRes.staffNote, "Called customer, waiting on size confirmation");

    const detailAfterNote = await w.ok("GET", `/abandoned-checkouts/${checkoutId}`, undefined);
    assert.equal(detailAfterNote.abandonedCheckout.staffNote, "Called customer, waiting on size confirmation");

    await w.db
      .update(abandonedCheckoutOps)
      .set({ blockedReason: "Disposable email domain blocked" })
      .where(eq(abandonedCheckoutOps.checkoutId, checkoutId));

    const blockedList = await w.ok("GET", "/abandoned-checkouts?blocked=true", undefined);
    assert.equal(blockedList.abandonedCheckouts.length, 1);
    assert.equal(blockedList.abandonedCheckouts[0].id, checkoutId);
    assert.equal(blockedList.abandonedCheckouts[0].blocked, true);
    assert.equal(blockedList.counts.blocked, 1);

    const archivedRes = await w.ok("POST", "/abandoned-checkouts/bulk-archive", { ids: [checkoutId], archived: true });
    assert.equal(archivedRes.updated, 1);
    assert.equal(archivedRes.archived, true);

    const activeAfterArchive = await w.ok("GET", "/abandoned-checkouts", undefined);
    assert.equal(activeAfterArchive.counts.all, baselineActive);
    assert.equal(activeAfterArchive.counts.archived, 1);
    assert.ok(!activeAfterArchive.abandonedCheckouts.some((row: { id: string }) => row.id === checkoutId));

    const archivedTab = await w.ok("GET", "/abandoned-checkouts?archived=true", undefined);
    assert.equal(archivedTab.abandonedCheckouts.length, 1);
    assert.equal(archivedTab.abandonedCheckouts[0].id, checkoutId);
    assert.equal(archivedTab.abandonedCheckouts[0].archived, true);

    const unarchivedRes = await w.ok("POST", "/abandoned-checkouts/bulk-archive", { ids: [checkoutId], archived: false });
    assert.equal(unarchivedRes.updated, 1);
    const activeAfterRestore = await w.ok("GET", "/abandoned-checkouts", undefined);
    assert.equal(activeAfterRestore.counts.all, baselineActive + 1);
    assert.ok(activeAfterRestore.abandonedCheckouts.some((row: { id: string }) => row.id === checkoutId));
  });
});
