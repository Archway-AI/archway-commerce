// The customer timeline: a read-only feed from existing rows, plus staff comments. Nothing of another shop appears in it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { commentMessage, timelinePaging } from "./timeline.ts";

describe("timeline input (pure)", () => {
  test("comments are 1 to 5000 characters; paging is bounded", () => {
    assert.equal(commentMessage("  hello "), "hello");
    for (const bad of ["", "   ", 5, "x".repeat(5001), "a\0b"]) assert.throws(() => commentMessage(bad));
    assert.equal(timelinePaging({}).limit, 50);
    assert.throws(() => timelinePaging({ limit: "0" }));
    assert.throws(() => timelinePaging({ limit: "201" }));
    assert.throws(() => timelinePaging({ before: "garbage" }));
    assert.deepEqual(timelinePaging({ limit: "5", before: "2026-12-01T10:00:00.123456Z|event:abc" }), { limit: 5, before: { at: "2026-12-01T10:00:00.123456Z", id: "event:abc" } });
  });
});

describe("customer timeline", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus7"); });
  after(async () => { await d.drop(); });

  test("events, orders, consent changes and comments appear newest first, with no personal fields", async () => {
    const c = await d.customer({ email: "tl-person@example.com", phone: "+14155550150" });
    await d.api("POST", `/customers/${c.id}/addresses`, { address: { address1: "1 Main St", city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0B1" } });
    await d.api("PUT", `/customers/${c.id}/sms-marketing-consent`, { smsMarketingConsent: { marketingState: "SUBSCRIBED" } });
    await d.order(c.id);
    const note = await d.api("POST", `/customers/${c.id}/comments`, { message: "  Called about a late parcel " });
    assert.equal(note.status, 201, note.text);
    assert.equal(note.body.comment.summary, "Called about a late parcel");
    const tl = await d.api("GET", `/customers/${c.id}/timeline`);
    assert.equal(tl.status, 200, tl.text);
    const kinds = tl.body.timeline.map((e: any) => e.kind);
    for (const k of ["event", "order", "consent", "comment"]) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
    assert.equal(tl.body.timeline[0].kind, "comment", "the newest entry is first");
    const times = tl.body.timeline.map((e: any) => e.at);
    assert.deepEqual([...times].sort().reverse(), times);
    assert.ok(tl.body.timeline.some((e: any) => e.summary === "Address added"));
    assert.ok(tl.body.timeline.some((e: any) => /^SMS marketing: subscribed/.test(e.summary)));
    assert.ok(tl.body.timeline.some((e: any) => /^Placed order /.test(e.summary) && e.orderId));
    assert.equal(tl.text.includes("tl-person@example.com"), false, "an event payload is never copied into the feed");
    assert.equal(tl.text.includes("+14155550150"), false);
    const events = (await d.outboxTopics(d.orgA, "customers/comment_added")).filter((e) => e.payload.id === c.legacyId);
    assert.equal(events.length, 1);
  });

  test("paging walks the whole feed without a gap or a repeat", async () => {
    const c = await d.customer();
    for (let i = 0; i < 5; i++) await d.api("POST", `/customers/${c.id}/comments`, { message: `note ${i}` });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await d.api("GET", `/customers/${c.id}/timeline?limit=2${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`);
      assert.equal(page.status, 200, page.text);
      seen.push(...page.body.timeline.map((e: any) => e.id));
      cursor = page.body.nextCursor;
    } while (cursor);
    const all = (await d.api("GET", `/customers/${c.id}/timeline?limit=200`)).body.timeline.map((e: any) => e.id);
    assert.deepEqual(seen, all);
    assert.equal(new Set(seen).size, seen.length);
    assert.ok(seen.length >= 6);
  });

  test("a merge moves the comments and the timeline shows the merge", async () => {
    const a = await d.customer(), b = await d.customer();
    await d.api("POST", `/customers/${a.id}/comments`, { message: "from the old customer" });
    assert.equal((await d.api("POST", "/customers/merge", { customerOneId: a.id, customerTwoId: b.id })).status, 200);
    const tl = (await d.api("GET", `/customers/${b.id}/timeline`)).body.timeline;
    assert.ok(tl.some((e: any) => e.summary === "from the old customer"));
    assert.ok(tl.some((e: any) => e.summary === "Another customer was merged into this one"));
  });

  test("another shop's customer is a 404 for both the feed and a comment", async () => {
    const theirs = await d.customer({}, d.apiB);
    await d.apiB("POST", `/customers/${theirs.id}/comments`, { message: "private to shop B" });
    assert.equal((await d.api("GET", `/customers/${theirs.id}/timeline`)).status, 404);
    assert.equal((await d.api("POST", `/customers/${theirs.id}/comments`, { message: "x" })).status, 404);
    const mine = await d.customer();
    assert.equal((await d.api("GET", `/customers/${mine.id}/timeline`)).text.includes("private to shop B"), false);
    assert.equal((await d.apiB("GET", `/customers/${theirs.id}/timeline`)).body.timeline.filter((e: any) => e.kind === "comment").length, 1);
  });

  test("a bad comment is a userError; redaction erases comments", async () => {
    const c = await d.customer();
    const bad = await d.api("POST", `/customers/${c.id}/comments`, { message: "   " });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body.userErrors[0].field, ["message"]);
    await d.api("POST", `/customers/${c.id}/comments`, { message: "remember this" });
    assert.equal((await d.api("POST", `/customers/${c.id}/privacy/redact`, { by: "test" })).status, 200);
    assert.equal((await d.rows("select count(*)::int n from base.cm__customer_comments where customer_id = $1", [c.id]))[0].n, 0);
  });
});
