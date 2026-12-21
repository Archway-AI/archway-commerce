// The cookie that marks a browser as the one that completed a cart's checkout (done-cookie.ts). Only a valid cookie of the same
// shop and cart counts: a changed, foreign, expired or unsigned one does not.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { Hono } from "hono";
import { checkoutDone, markCheckoutDone } from "./done-cookie.ts";

const SECRET = "s".repeat(40);
const DAY = 86_400_000;

/** A server (null: one with no secret) that marks a cart done on /mint and answers on /check whether the request's cookies say so. */
function server(key: string | null = SECRET) {
  const secret = key ?? undefined;
  const app = new Hono();
  app.get("/mint", (c) => {
    markCheckoutDone(c, secret, { orgId: c.req.query("org")!, cartId: c.req.query("cart")! }, Number(c.req.query("now") ?? Date.now()));
    return c.text("ok");
  });
  app.get("/check", (c) => c.text(String(checkoutDone(c, secret, { orgId: c.req.query("org")!, cartId: c.req.query("cart")! }))));
  return app;
}
const cart = () => ({ orgId: randomUUID(), cartId: randomUUID() });
async function mint(app: Hono, k: { orgId: string; cartId: string }, init: RequestInit = {}, url = "http://shop.test", now?: number) {
  const res = await app.request(`${url}/mint?org=${k.orgId}&cart=${k.cartId}${now === undefined ? "" : `&now=${now}`}`, init);
  return res.headers.get("set-cookie");
}
/** The `name=value` pair of a Set-Cookie header. */
const pair = (setCookie: string | null) => setCookie!.split(";")[0];
const check = async (app: Hono, k: { orgId: string; cartId: string }, cookie?: string) =>
  (await (await app.request(`http://shop.test/check?org=${k.orgId}&cart=${k.cartId}`, cookie ? { headers: { cookie } } : {})).text()) === "true";

describe("the completed-checkout cookie", () => {
  test("is HttpOnly, SameSite=Lax, on every path, for 30 days, and Secure only over https", async () => {
    const app = server();
    const plain = await mint(app, cart());
    assert.match(plain!, /; HttpOnly/);
    assert.match(plain!, /; SameSite=Lax/);
    assert.match(plain!, /; Path=\//);
    assert.match(plain!, /; Max-Age=2592000/);
    assert.doesNotMatch(plain!, /Secure/);
    assert.match((await mint(app, cart(), {}, "https://shop.test"))!, /; Secure/);
    assert.match((await mint(app, cart(), { headers: { "x-forwarded-proto": "https" } }))!, /; Secure/);
  });

  test("names its cart and carries no secret", async () => {
    const k = cart();
    const set = await mint(server(), k);
    const [name, value] = pair(set).split("=");
    assert.equal(name, `cm_checkout_done_${k.cartId}`);
    assert.ok(!set!.includes(SECRET));
    assert.deepEqual(Object.keys(JSON.parse(Buffer.from(decodeURIComponent(value).split(".")[0], "base64url").toString())).sort(), ["cart", "exp", "org", "v"]);
  });

  test("counts for its own shop and cart", async () => {
    const app = server();
    const k = cart();
    assert.equal(await check(app, k, pair(await mint(app, k))), true);
    assert.equal(await check(app, k), false, "no cookie");
  });

  test("a changed value does not count", async () => {
    const app = server();
    const k = cart();
    const [name, value] = pair(await mint(app, k)).split("=");
    const flipped = value.slice(0, 5) + (value[5] === "A" ? "B" : "A") + value.slice(6);
    assert.equal(await check(app, k, `${name}=${flipped}`), false);
    assert.equal(await check(app, k, `${name}=${value}x`), false);
    assert.equal(await check(app, k, `${name}=garbage`), false);
  });

  test("another shop's cookie for the same cart id does not count", async () => {
    const app = server();
    const k = cart();
    assert.equal(await check(app, k, pair(await mint(app, { orgId: randomUUID(), cartId: k.cartId }))), false);
  });

  test("another cart's value under this cart's name does not count, and two carts keep two cookies", async () => {
    const app = server();
    const a = cart();
    const b = { orgId: a.orgId, cartId: randomUUID() };
    const ca = pair(await mint(app, a));
    const cb = pair(await mint(app, b));
    assert.notEqual(ca.split("=")[0], cb.split("=")[0]);
    assert.equal(await check(app, b, `${cb.split("=")[0]}=${ca.split("=")[1]}`), false);
    assert.equal(await check(app, a, `${ca}; ${cb}`), true);
    assert.equal(await check(app, b, `${ca}; ${cb}`), true);
  });

  test("an expired cookie does not count", async () => {
    const app = server();
    const k = cart();
    assert.equal(await check(app, k, pair(await mint(app, k, {}, "http://shop.test", Date.now() - 31 * DAY))), false);
    assert.equal(await check(app, k, pair(await mint(app, k, {}, "http://shop.test", Date.now() - 29 * DAY))), true);
  });

  test("another server secret's cookie does not count", async () => {
    const k = cart();
    assert.equal(await check(server(), k, pair(await mint(server("t".repeat(40)), k))), false);
  });

  test("without a secret nothing is set and nothing counts", async () => {
    const k = cart();
    assert.equal(await mint(server(null), k), null);
    assert.equal(await check(server(null), k, pair(await mint(server(), k))), false);
  });
});
