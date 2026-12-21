import assert from "node:assert/strict";
import { test } from "node:test";
import { BatchError, parseBatch } from "./validate.ts";

const now = new Date("2026-01-01T00:00:00Z");
const event = { event_id: "event-123", name: "alert_displayed", timestamp: now.toISOString() };
const parse = (context: unknown, consent: unknown, opts = {}) =>
  parseBatch({ consent, events: [{ ...event, context }] }, now, opts).events[0].event?.context;

test("Archway attribution keeps campaign names and only scalar allowlisted values", () => {
  const consent = { analytics: true, marketing: true, preferences: true, sale_of_data: false };
  const metadata = { v: 1, protocol: "v1", core_event_id: "id_001", sequence: 0, client_id_source: "cookie", is_first_order: false };
  const campaign = { name: "Fall", source: "ad", medium: "social", campaign: "sale", term: "abc", content: "item", utm_id: "xy", promo_code: "SAVE" };
  const click_ids = { gclid: "abc", fbc: "xyz", rdt_cid: "p1" };
  const archway = {
    ...metadata, email: "secret", user_id: "secret", firstName: "secret", consent: { region: "US-CA", analytics: false, phone: "secret" },
    campaign: { ...campaign, address1: "secret", promo: { lastName: "secret" }, utm_source: "who@example.com" },
    click_ids: { ...click_ids, fbclid: ["secret"], foo: "secret", phone: "secret" },
  };
  assert.deepEqual(parse({ archway, name: "secret", match: { id: 1 } }, consent, { region: "GB" }), {
    archway: { ...metadata, campaign, click_ids, consent: { ...consent, region: "US-CA" } },
  });
});

test("only the batch authorizes click IDs and region falls back to edge country", () => {
  const archway = { click_ids: { gclid: "id1" }, consent: { marketing: true, region: "invalid" }, client_id_source: "other", sequence: -1, protocol: { name: "secret" } };
  const defaults = { analytics: true, marketing: false, preferences: false, sale_of_data: false };
  for (const marketing of [false, undefined, "true"]) {
    assert.deepEqual(parse({ archway }, { analytics: true, marketing, sale_of_data: "yes" }, { region: "DE" }),
      { archway: { consent: { ...defaults, region: "DE" } } });
  }
  assert.deepEqual(parse({ archway }, {}, { assumeConsent: true }), { archway: { consent: { ...defaults, marketing: true }, click_ids: archway.click_ids } });
  assert.throws(() => parse({ archway }, { analytics: false }, { assumeConsent: true }), (e) => e instanceof BatchError && e.status === 403);
  assert.deepEqual(parse({ archway }, { analytics: true, marketing: "true" }, { assumeConsent: true }), { archway: { consent: defaults } });
  assert.deepEqual(parse({ title: "legacy" }, defaults, { region: "GB" }), { title: "legacy" });
});

test("context and data caps accept exactly 16 and 64 KiB of serialized UTF-8 respectively", () => {
  const fill = (bytes: number) => ({ x: "a".repeat(bytes - 8) });
  const context = fill(16 * 1024);
  const data = fill(64 * 1024);
  const events = [
    { ...event, name: "ui_extension_errored", context, data },
    { ...event, context: fill(16 * 1024 + 1) },
    { ...event, data: fill(64 * 1024 + 1) },
  ];
  const result = parseBatch({ consent: { analytics: true }, events }, now);
  assert.equal(result.events[0].event?.name, "ui_extension_errored");
  assert.match(result.events[1].reason!, /context/);
  assert.match(result.events[2].reason!, /data/);
});

test("Archway attribution drops individual strings over 512 characters", () => {
  const consent = { analytics: true, marketing: true, preferences: true, sale_of_data: false };
  const limit = "a".repeat(512);
  const over = limit + "x";
  const archway = { v: over, protocol: over, core_event_id: over, campaign: { name: limit, source: over }, click_ids: { gclid: over, fbc: limit } };
  assert.deepEqual(parse({ archway }, consent), { archway: { consent, campaign: { name: limit }, click_ids: { fbc: limit } } });
});
