// The orders page's sign-in and sign-out forms: they accept a request only from this site, sign-out needs a session, and wrong
// keys are rate limited. The page signs in with a person's key (H3): the shared admin token and an agent's key are refused.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { oversizedPost } from "../http/test-support.ts";
import { Hono } from "hono";
import { createApp as createOAuthApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { createApp } from "../server.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { createKey, personById, personForSignIn, revokeKey, ROLE_PRESETS } from "../governance/keys.ts";
import { MAX_LIVE_SIGN_OUTS_PER_ACTOR } from "../governance/session-revocations.ts";
import type { PersonKey } from "../governance/keys.ts";
import { orderPageRoutes } from "./page-routes.ts";
import { SIGN_IN_FAILURES_PER_CLIENT } from "./rate-limit.ts";
import { COOKIE, sessionClaim, sessionValid, sessionValue, TTL_SECONDS } from "./session.ts";

let t: Awaited<ReturnType<typeof testDatabase>>;
let KEY = "";
let PERSON: PersonKey;
let ORG = "";
before(async () => {
  t = await testDatabase("pageroutes");
  ORG = (await seedShop(t.db)).orgId;
  const made = await createKey(t.db, { orgId: ORG, kind: "person", role: "staff", display: "Sam Staff" });
  KEY = made.key;
  PERSON = (await personForSignIn(t.db, KEY))!;
});
after(async () => { await t.drop(); });
const SELF = "http://localhost"; // what Hono's app.request uses as the site
type Clock = { now: number };

function setup() {
  const clock: Clock = { now: Date.UTC(2026, 11, 5, 12) };
  const app = new Hono();
  app.route("/", orderPageRoutes(t.db, { now: () => clock.now }));
  const form = (path: string, fields: Record<string, string>, headers: Record<string, string>) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });
  const signIn = (key: string, headers: Record<string, string> = { origin: SELF }) => form("/admin/sign-in", { key }, headers);
  const signOut = (headers: Record<string, string> = { origin: SELF }, signedIn = true) =>
    form("/admin/sign-out", {}, { ...(signedIn ? { cookie: `${COOKIE}=${sessionValue(PERSON, clock.now)}` } : {}), ...headers });
  return { app, clock, signIn, signOut };
}
const cookies = (res: Response) => res.headers.getSetCookie();

test("sign-in cancels oversized streams and accepts a multipart key and redirect", async () => {
  const { app } = setup();
  const { req, canceled } = oversizedPost("/admin/sign-in", 16 * 1024, "application/x-www-form-urlencoded", { origin: SELF });
  const res = await app.request(req);
  assert.equal(res.status, 413);
  assert.ok(canceled());
  assert.deepEqual(cookies(res), []);

  const body = new FormData();
  body.set("key", KEY);
  body.set("next", "/admin/orders/42");
  const ok = await app.request("/admin/sign-in", { method: "POST", headers: { origin: SELF }, body });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), "/admin/orders/42");
});

describe("sign-in origin check", () => {
  test("a form posted from another site is refused, even with the right token, and sets no cookie", async () => {
    const { signIn } = setup();
    for (const origin of ["https://evil.example", "http://localhost:8080", "https://localhost", "null"]) {
      const res = await signIn(KEY, { origin });
      assert.equal(res.status, 403, `Origin ${origin}`);
      assert.deepEqual(cookies(res), []);
    }
  });

  test("a browser's Sec-Fetch-Site decides when it sends one: same-origin signs in even with Origin: null (no-referrer pages), anything else is refused", async () => {
    const { signIn } = setup();
    const ok = await signIn(KEY, { "sec-fetch-site": "same-origin", origin: "null" });
    assert.equal(ok.status, 303);
    for (const site of ["cross-site", "same-site", "none"]) {
      const res = await signIn(KEY, { "sec-fetch-site": site, origin: SELF });
      assert.equal(res.status, 403, site);
      assert.deepEqual(cookies(res), []);
    }
  });

  test("the pages send Referrer-Policy same-origin, so a browser without Sec-Fetch-Site still names this site's Origin", async () => {
    const { app } = setup();
    assert.equal((await app.request("/admin/orders")).headers.get("referrer-policy"), "same-origin");
  });

  test("a post that names no origin at all is refused", async () => {
    const { signIn } = setup();
    const res = await signIn(KEY, {});
    assert.equal(res.status, 403);
    assert.deepEqual(cookies(res), []);
  });

  test("a post from this site signs in; a Referer from this site stands in for a missing Origin; a Referer from another site does not", async () => {
    const { signIn } = setup();
    const ok = await signIn(KEY, { origin: SELF });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/admin/orders");
    assert.match(cookies(ok).join(), new RegExp(`${COOKIE}=`));
    assert.equal((await signIn(KEY, { referer: `${SELF}/admin/orders` })).status, 303);
    assert.equal((await signIn(KEY, { referer: "https://evil.example/admin/orders" })).status, 403);
  });

  test("behind a proxy the site is the forwarded host and scheme, not the internal one", async () => {
    const { signIn } = setup();
    const proxied = { "x-forwarded-host": "shop.example.com", "x-forwarded-proto": "https" };
    assert.equal((await signIn(KEY, { ...proxied, origin: "https://shop.example.com" })).status, 303);
    assert.equal((await signIn(KEY, { ...proxied, origin: "http://shop.example.com" })).status, 403, "wrong scheme");
    assert.equal((await signIn(KEY, { ...proxied, origin: SELF })).status, 403, "the internal origin is not the site");
  });
});

test("a session needs the server secret as well as the person key", () => {
  const now = Date.now();
  const value = sessionValue(PERSON, now, "first server secret");
  assert.equal(sessionValid(value, PERSON, now, "first server secret"), true);
  assert.equal(sessionValid(value, PERSON, now, "second server secret"), false);
});

test("a session tolerates one minute of clock skew but rejects distant expiry before lookup and at verification", () => {
  const now = Date.now();
  const skewed = sessionValue(PERSON, now + 60_000);
  assert.ok(sessionClaim(skewed, now));
  assert.ok(sessionValid(skewed, PERSON, now));
  for (const ahead of [61_000, 10 * 365 * 24 * 3600 * 1000]) {
    const future = sessionValue(PERSON, now + ahead);
    assert.equal(sessionClaim(future, now), null);
    assert.equal(sessionValid(future, PERSON, now), false);
  }
});

describe("sign-out", () => {
  async function revokedSession(person: PersonKey, now = Date.now()) {
    const value = sessionValue(person, now);
    const claim = sessionClaim(value, now)!;
    await t.pool.query(`insert into base.cm__admin_session_revocations (org_id, session_id, principal_id, actor_id, expires_at)
      values ($1,$2,$3,$4,now() + interval '12 hours')`, [ORG, claim.sid, person.principalId, person.id]);
    return value;
  }

  test("sign-out stores only this session's revocation until its expiry", async () => {
    const { clock, signOut } = setup();
    clock.now = Date.now();
    const value = sessionValue(PERSON, clock.now);
    const claim = sessionClaim(value, clock.now)!;
    assert.ok(claim.sid);
    assert.notEqual(claim.sid, sessionClaim(sessionValue(PERSON, clock.now), clock.now)?.sid);
    assert.equal((await signOut({ origin: SELF, cookie: `${COOKIE}=${value}` })).status, 303);
    const { rows } = await t.pool.query("select principal_id, actor_id, expires_at from base.cm__admin_session_revocations where org_id=$1 and session_id=$2", [ORG, claim.sid]);
    assert.deepEqual(rows, [{ principal_id: PERSON.principalId, actor_id: PERSON.id, expires_at: new Date((Math.floor(clock.now / 1000) + TTL_SECONDS) * 1000) }]);
  });

  test("sign-out clears the browser cookie even when the revocation cap returns 429", async () => {
    const { clock, signOut } = setup();
    clock.now = Date.now();
    const key = await createKey(t.db, { orgId: ORG, kind: "person", role: "staff", display: "At cap" });
    const person = (await personForSignIn(t.db, key.key))!;
    await t.pool.query(`insert into base.cm__admin_session_revocations (org_id, session_id, principal_id, actor_id, expires_at)
      select $1, gen_random_uuid()::text, $2, $3, now() + interval '1 hour' from generate_series(1, $4::int)`,
      [ORG, person.principalId, person.id, MAX_LIVE_SIGN_OUTS_PER_ACTOR]);
    const res = await signOut({ origin: SELF, cookie: `${COOKIE}=${sessionValue(person, clock.now)}` });
    assert.equal(res.status, 429);
    assert.match(cookies(res).join(), /archway_admin=;.*Max-Age=0.*Path=\/admin/i);
  });

  test("OAuth consent checks session revocation for both GET and POST", async () => {
    const owner = await createKey(t.db, { orgId: ORG, kind: "person", role: "owner", display: "Owner" });
    const person = (await personForSignIn(t.db, owner.key))!;
    const redirect = "https://example.com/callback";
    const client = await withTx(t.db, (tx) => createOAuthApp(tx, ORG, {
      title: "Consent", kind: "oauth", scopes: ["read_products"], redirectUrls: [redirect],
    }, owner.id));
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    const fields = new URLSearchParams({ client_id: client.clientId, redirect_uri: redirect, decision: "cancel" });
    const path = "/admin/oauth/authorize";
    const value = await revokedSession(person);
    const headers = { origin: SELF, cookie: `${COOKIE}=${value}` };
    assert.equal((await app.request(`${path}?${fields}`, { headers: { cookie: `${COOKIE}=${sessionValue(person)}` } })).status, 200);
    assert.equal((await app.request(`${path}?${fields}`, { headers })).status, 401);
    assert.equal((await app.request(path, { method: "POST", headers, body: fields })).status, 401);
  });

  test("orders reject a revoked session and accept a separate session for the same person", async () => {
    const { app, clock } = setup();
    clock.now = Date.now();
    const value = await revokedSession(PERSON, clock.now);
    const orders = (session: string) => app.request("/admin/orders", { headers: { cookie: `${COOKIE}=${session}` } });
    assert.equal((await orders(value)).status, 401);
    assert.equal((await orders(sessionValue(PERSON, clock.now))).status, 200);
  });

  test("a cross-site sign-out is refused and does not clear the cookie", async () => {
    const { signOut } = setup();
    assert.equal((await signOut({ "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await signOut({ "sec-fetch-site": "same-origin", origin: "null" })).status, 303);
    const res = await signOut({ origin: "https://evil.example" });
    assert.equal(res.status, 403);
    assert.deepEqual(cookies(res), []);
    assert.equal((await signOut({})).status, 403, "no origin at all");
  });

  test("sign-out without a session is refused (401) and sets nothing", async () => {
    const { signOut } = setup();
    const res = await signOut({ origin: SELF }, false);
    assert.equal(res.status, 401);
    assert.deepEqual(cookies(res), []);
  });

  test("a signed-in person on this site signs out: the cookie is cleared and they land on the orders page", async () => {
    const { signOut } = setup();
    const res = await signOut({ origin: SELF });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/admin/orders");
    assert.match(cookies(res).join(), new RegExp(`${COOKIE}=;|${COOKIE}=; `));
  });

  test("an expired or forged session cookie counts as no session", async () => {
    const { app, clock } = setup();
    const post = (cookie: string) => app.request("/admin/sign-out", { method: "POST", headers: { origin: SELF, cookie } });
    assert.equal((await post(`${COOKIE}=${sessionValue(PERSON, clock.now - 13 * 3600 * 1000)}`)).status, 401);
    assert.equal((await post(`${COOKIE}=${sessionValue({ ...PERSON, keySha256: "f".repeat(64) }, clock.now)}`)).status, 401);
  });
});

describe("sign-in rate limit", () => {
  // The tests name the caller with x-real-ip, which is believed only behind a trusted proxy (Vercel).
  const was = process.env.TRUST_PROXY;
  before(() => { process.env.TRUST_PROXY = "true"; });
  after(() => { if (was === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = was; });
  const attempt = (signIn: ReturnType<typeof setup>["signIn"], token: string, ip = "198.51.100.7") => signIn(token, { origin: SELF, "x-real-ip": ip });

  test("after the allowed failures, even the right token is refused (429 with Retry-After) until the window passes", async () => {
    const { signIn, clock } = setup();
    for (let i = 0; i < SIGN_IN_FAILURES_PER_CLIENT; i++) assert.equal((await attempt(signIn, "wrong")).status, 401);
    const blocked = await attempt(signIn, KEY);
    assert.equal(blocked.status, 429);
    assert.deepEqual(cookies(blocked), []);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    assert.equal((await attempt(signIn, KEY, "198.51.100.8")).status, 303, "another client is not affected");
    clock.now += Number(blocked.headers.get("retry-after")) * 1000;
    assert.equal((await attempt(signIn, KEY)).status, 303, "allowed again once the window has passed");
  });

  test("a successful sign-in resets that client's count", async () => {
    const { signIn } = setup();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < SIGN_IN_FAILURES_PER_CLIENT - 1; i++) assert.equal((await attempt(signIn, "wrong")).status, 401);
      assert.equal((await attempt(signIn, KEY)).status, 303);
    }
  });

  test("refused cross-site posts do not count as failures", async () => {
    const { signIn } = setup();
    for (let i = 0; i < SIGN_IN_FAILURES_PER_CLIENT * 2; i++) assert.equal((await signIn("wrong", { origin: "https://evil.example", "x-real-ip": "198.51.100.7" })).status, 403);
    assert.equal((await attempt(signIn, KEY)).status, 303);
  });

  test("R8: a correct key is never refused because other clients failed: no process-wide failure cap", async () => {
    const { signIn } = setup();
    for (let i = 0; i < 200; i++) assert.equal((await attempt(signIn, "wrong", `10.0.${Math.floor(i / 250)}.${i % 250}`)).status, 401);
    assert.equal((await attempt(signIn, KEY, "192.0.2.1")).status, 303, "an operator on another address signs in");
    assert.equal((await attempt(signIn, KEY, "10.0.0.1")).status, 303, "so does one whose address failed once");
  });

  test("R8: requests that carry no client address share no counter, so they cannot lock out one another", async () => {
    const { signIn } = setup();
    for (let i = 0; i < SIGN_IN_FAILURES_PER_CLIENT * 3; i++) assert.equal((await signIn("wrong", { origin: SELF })).status, 401);
    assert.equal((await signIn(KEY, { origin: SELF })).status, 303);
  });

  test("the shared admin token and an agent's key are not keys to sign in with, and a revoked key stops working", async () => {
    const { signIn, app } = setup();
    const agent = await createKey(t.db, { orgId: ORG, kind: "agent", display: "Bot", onBehalfOf: PERSON.id });
    assert.equal((await signIn("shared-admin-token-for-tests")).status, 401);
    assert.equal((await signIn(agent.key)).status, 401, "an agent's key never signs in");
    const mine = await createKey(t.db, { orgId: ORG, kind: "person", role: "owner", display: "Olive" });
    const ok = await signIn(mine.key);
    assert.equal(ok.status, 303);
    const cookie = cookies(ok)[0].split(";")[0];
    assert.equal((await app.request("/admin/orders", { headers: { cookie } })).status, 200);
    await revokeKey(t.db, ORG, mine.id);
    assert.equal((await app.request("/admin/orders", { headers: { cookie } })).status, 401, "revoking the key ends its session at once");
    assert.equal((await signIn(mine.key)).status, 401);
  });

  test("the page shows the key's own shop and refuses another shop's id", async () => {
    const { signIn, app } = setup();
    const other = await seedShop(t.db);
    const cookie = cookies(await signIn(KEY))[0].split(";")[0];
    assert.equal((await app.request("/admin/orders", { headers: { cookie } })).status, 200);
    assert.equal((await app.request(`/admin/orders?org=${ORG}`, { headers: { cookie } })).status, 200);
    assert.equal((await app.request(`/admin/orders?org=${other.orgId}`, { headers: { cookie } })).status, 404, "another shop is not there to see");
    assert.equal((await app.request(`/admin/orders/1001?org=${other.orgId}`, { headers: { cookie } })).status, 404);
  });
});

test("a staff sign-in cannot issue a cookie for another domain or a disabled shop", async () => {
  const other = await seedShop(t.db);
  const staff = await createKey(t.db, { orgId: other.orgId, kind: "person", role: "staff", display: "Another shop" });
  await t.pool.query("insert into base.cm__domains(host, org_id, verified) values ($1, $2, true)", ["orders-b.example", other.orgId]);
  const { app } = setup();
  const signIn = (key: string) => app.request("https://orders-b.example/admin/sign-in", { method: "POST",
    headers: { origin: "https://orders-b.example", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ key }),
  });
  const mismatch = await signIn(KEY);
  assert.equal(mismatch.status, 401);
  assert.deepEqual(cookies(mismatch), []);
  assert.equal((await signIn(staff.key)).status, 303);
  await t.pool.query("update base.cm__shops set disabled_at=now() where org_id=$1", [other.orgId]);
  const disabled = await signIn(staff.key);
  assert.equal(disabled.status, 401);
  assert.deepEqual(cookies(disabled), []);
});

test("a scoped staff key (catalog_manager) cannot sign in or read /admin/orders, and downgrading an active staff key to scoped ends its session", async () => {
  const { signIn, app, clock } = setup();
  const catalog = await createKey(t.db, {
    orgId: ORG,
    kind: "person",
    role: "staff",
    display: "Catalog Manager",
    access: { permissionMode: "scoped", scopes: ROLE_PRESETS.catalog_manager.scopes },
  });
  assert.equal(await personForSignIn(t.db, catalog.key), null);
  const res = await signIn(catalog.key);
  assert.equal(res.status, 401);
  assert.deepEqual(cookies(res), []);

  const catalogPerson = (await personById(t.db, ORG, catalog.id))!;
  assert.equal(catalogPerson.permissionMode, "scoped");
  const forgedCookie = `${COOKIE}=${sessionValue(catalogPerson, clock.now)}`;
  assert.equal((await app.request("/admin/orders", { headers: { cookie: forgedCookie } })).status, 401);
  assert.equal((await app.request("/admin/orders/1001", { headers: { cookie: forgedCookie } })).status, 401);

  const downgraded = await createKey(t.db, { orgId: ORG, kind: "person", role: "staff", display: "Downgraded Staff" });
  const signedInRes = await signIn(downgraded.key);
  assert.equal(signedInRes.status, 303);
  const activeCookie = cookies(signedInRes)[0].split(";")[0];
  assert.equal((await app.request("/admin/orders", { headers: { cookie: activeCookie } })).status, 200);
  await t.pool.query(
    "update base.cm__gov_keys set permission_mode = 'scoped', scopes = array['read_products'] where org_id = $1 and id = $2",
    [ORG, downgraded.id],
  );
  assert.equal((await app.request("/admin/orders", { headers: { cookie: activeCookie } })).status, 401);
  assert.equal((await app.request("/admin/orders/1001", { headers: { cookie: activeCookie } })).status, 401);
});
