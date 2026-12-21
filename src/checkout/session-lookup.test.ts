// BASE0B (VBASE0 LOW 8): the lookup of the session an earlier try of a governance request made. Stripe cannot filter sessions by metadata, so the lookup
// reads sessions and checks each one's metadata. It reads as few as Stripe lets it: open ones, created since the request first ran, and it gives up when
// even that is more than a retry should read (a rate limit is worse than an honest "I cannot tell", which keeps the request open).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FakeStripe } from "./test-support.ts";
import { findSessionByRequest, LOOKUP_MAX_SESSIONS, REQUEST_METADATA } from "./stripe.ts";

const NOW = new Date("2026-12-08T12:00:00Z");
const at = (d: Date) => Math.floor(d.getTime() / 1000);
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);

/** An open session made `hoursBefore` hours before NOW, with the given metadata. */
function session(stripe: FakeStripe, id: string, hoursBefore: number, metadata: Record<string, string>) {
  stripe.sessions.set(id, { params: { mode: "payment", metadata } as never, status: "open", key: `k-${id}`, client_secret: null, created: at(hoursAgo(hoursBefore)) });
}

describe("findSessionByRequest", () => {
  test("asks Stripe only for open sessions made since the request first ran, up to now", async () => {
    const stripe = new FakeStripe();
    await findSessionByRequest(stripe, "r1", hoursAgo(3), NOW);
    const [asked] = stripe.listSessionParams as Array<{ status: string; created: { gte: number; lte: number }; limit: number }>;
    assert.equal(asked.status, "open");
    assert.equal(asked.created.gte, at(hoursAgo(3)) - 60, "from the first run, less a minute for the two clocks");
    assert.equal(asked.created.lte, at(NOW) + 60);
    assert.ok(asked.limit <= 100);
  });

  test("never looks further back than a session can live (24 hours), whatever the request's age", async () => {
    const stripe = new FakeStripe();
    await findSessionByRequest(stripe, "r1", hoursAgo(200), NOW);
    await findSessionByRequest(stripe, "r1", undefined, NOW);
    for (const asked of stripe.listSessionParams as Array<{ created: { gte: number } }>) assert.equal(asked.created.gte, at(hoursAgo(24)) - 60);
  });

  test("finds the session made since the first run, and does not read one made before it", async () => {
    const stripe = new FakeStripe();
    session(stripe, "cs_before", 5, { [REQUEST_METADATA]: "r1" }); // made before the request ran: not its
    session(stripe, "cs_other", 1, { [REQUEST_METADATA]: "other" });
    session(stripe, "cs_mine", 2, { [REQUEST_METADATA]: "r1" });
    assert.deepEqual(await findSessionByRequest(stripe, "r1", hoursAgo(3), NOW), { id: "cs_mine", url: "https://checkout.stripe.test/c/pay/cs_mine" });
    assert.equal(stripe.sessionsRead, 2, "the session from before the first run was never read");
  });

  test("finds nothing when no session carries the request", async () => {
    const stripe = new FakeStripe();
    session(stripe, "cs_other", 1, { [REQUEST_METADATA]: "other" });
    assert.equal(await findSessionByRequest(stripe, "r1", hoursAgo(3), NOW), undefined);
  });

  test("gives up, rather than page through everything, when more open sessions than a retry should read are in the window", async () => {
    const stripe = new FakeStripe();
    for (let i = 0; i <= LOOKUP_MAX_SESSIONS; i++) session(stripe, `cs_${i}`, 1, { [REQUEST_METADATA]: `other-${i}` });
    await assert.rejects(findSessionByRequest(stripe, "r1", hoursAgo(3), NOW), /more than \d+ open sessions/);
    assert.ok(stripe.sessionsRead <= LOOKUP_MAX_SESSIONS + 1, `read ${stripe.sessionsRead}`);
  });

  test("still finds its session when the window is full but the match comes within the limit", async () => {
    const stripe = new FakeStripe();
    for (let i = 0; i < 20; i++) session(stripe, `cs_${i}`, 1, { [REQUEST_METADATA]: `other-${i}` });
    session(stripe, "cs_mine", 1, { [REQUEST_METADATA]: "r1" });
    assert.equal((await findSessionByRequest(stripe, "r1", hoursAgo(3), NOW))?.id, "cs_mine");
  });
});
