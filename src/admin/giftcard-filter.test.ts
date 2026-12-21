// Backend test for giftCardFilters effective status (active vs expired vs disabled).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { giftCards } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("admin REST gift-card effective status filter", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("adminparity1_gc");
  });

  after(async () => {
    await w.done();
  });

  test("filters active, expired (enabled but past expiresAt), and disabled gift cards distinctly", async () => {
    const active = await w.ok("POST", "/gift-cards", { initialValue: "25.00", note: "still valid" }, 201);
    const expired = await w.ok("POST", "/gift-cards", { initialValue: "30.00", note: "will expire" }, 201);
    const disabled = await w.ok("POST", "/gift-cards", { initialValue: "15.00", note: "disabled card" }, 201);

    const activeId = (active.giftCard as { id: string }).id;
    const expiredId = (expired.giftCard as { id: string }).id;
    const disabledCard = disabled.giftCard as { id: string; version: number };

    // Expire the second card in DB while keeping status = 'active' (enabled = true)
    await w.t.db
      .update(giftCards)
      .set({ expiresAt: new Date("2025-01-01T00:00:00Z") })
      .where(and(eq(giftCards.orgId, w.shop.orgId), eq(giftCards.id, expiredId)));

    await w.ok("POST", `/gift-cards/${disabledCard.id}/disable`, { expectedVersion: disabledCard.version });

    const activeList = (await w.ok("GET", "/gift-cards?status=active", undefined)).giftCards as { id: string; enabled: boolean; expired: boolean }[];
    const expiredList = (await w.ok("GET", "/gift-cards?status=expired", undefined)).giftCards as { id: string; enabled: boolean; expired: boolean }[];
    const disabledList = (await w.ok("GET", "/gift-cards?status=disabled", undefined)).giftCards as { id: string; enabled: boolean; expired: boolean }[];

    assert.deepEqual(activeList.map((c) => c.id), [activeId]);
    assert.deepEqual(expiredList.map((c) => c.id), [expiredId]);
    assert.equal(expiredList[0]!.enabled, true);
    assert.equal(expiredList[0]!.expired, true);
    assert.deepEqual(disabledList.map((c) => c.id), [disabledCard.id]);

    const bad = await w.admin("GET", "/gift-cards?status=bogus");
    assert.equal(bad.status, 400);
  });
});
