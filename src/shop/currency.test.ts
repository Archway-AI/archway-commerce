// MONEYFIX1: a shop can only be set to a currency Commerce charges correctly through Stripe (CHECKOUT_CURRENCIES). Every way a shop's currency is
// written is held to the same check: the settings route, its governed executor, a credential move that applies settings, and shop creation.
// In ISK or UGX a draft order, edit payment link or refund sends the stored minor amount unchanged (Stripe charges 1/100 of the price), and in MGA
// 100 times the price, while the order is marked paid. The refusal must come where the setting is written.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { UserError } from "../admin/input.ts";
import { withTx } from "../db/client.ts";
import { governed } from "../governance/run.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { applySettings } from "./admin.ts";
import { platformShopRoutes } from "./platform.ts";

const REFUSED = ["ISK", "UGX", "MGA", "KWD"];
const platformKey = "cmplat_" + randomBytes(32).toString("base64url");

describe("MONEYFIX1: a shop's currency is one Commerce can charge", () => {
  let w: OrderWorld;
  let platform: ReturnType<typeof platformShopRoutes>;
  before(async () => { w = await orderWorld("moneyfix1"); platform = platformShopRoutes(w.db, platformKey); });
  after(async () => { await w.done(); });

  const shopRow = async () => (await w.t.pool.query("select currency, version from base.cm__shops where org_id = $1", [w.shop.orgId])).rows[0] as { currency: string; version: number };
  const createShop = async (body: Record<string, unknown>) => {
    const res = await platform.request("/admin/v1/platform/shops", { method: "POST", headers: { authorization: "Bearer " + platformKey, "content-type": "application/json" }, body: JSON.stringify({ name: "Currency shop", handle: "cur-" + randomUUID(), ...body }) });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const handles = async (handle: string) => (await w.t.pool.query("select count(*)::int as n from base.cm__shops where handle = $1", [handle])).rows[0].n as number;
  const said = (json: Json) => JSON.stringify(json);

  test("the settings route refuses every currency outside the checkout list with a 422 that names the list, and changes nothing", async () => {
    const before = await shopRow();
    for (const code of REFUSED) {
      const res = await w.admin("PATCH", "/settings", { commerce: { currency: code } });
      assert.equal(res.status, 422, `${code}: ${said(res.json)}`);
      assert.equal(res.json.userErrors?.[0]?.code, "UNSUPPORTED_CURRENCY", code);
      assert.deepEqual(res.json.userErrors?.[0]?.field, ["commerce", "currency"], code);
      for (const allowed of CHECKOUT_CURRENCIES) assert.match(res.json.error, new RegExp(`\\b${allowed}\\b`), `${code}: the message names ${allowed}`);
      assert.match(res.json.error, new RegExp(`\\b${code}\\b`), `${code}: the message names the refused code`);
    }
    assert.deepEqual(await shopRow(), before, "no refused write touched the shop row");
    const settings = await w.admin("GET", "/settings");
    assert.equal(settings.json.settings.commerce.currency, before.currency);
  });

  test("a malformed code is still a 400 (the format check is unchanged)", async () => {
    for (const code of ["isk", "ISKK", "IS", "12A"]) assert.equal((await w.admin("PATCH", "/settings", { commerce: { currency: code } })).status, 400, code);
  });

  test("every currency the checkout takes is still accepted, and the shop row follows", async () => {
    for (const code of [...CHECKOUT_CURRENCIES, "CAD"]) {
      const res = await w.admin("PATCH", "/settings", { commerce: { currency: code } });
      assert.equal(res.status, 200, `${code}: ${said(res.json)}`);
      assert.equal((await shopRow()).currency.trim(), code);
    }
    assert.deepEqual([...CHECKOUT_CURRENCIES].sort(), ["AUD", "BRL", "CAD", "CHF", "DKK", "EUR", "GBP", "MXN", "NOK", "PLN", "SEK", "USD"]);
  });

  test("the governed executor refuses the same currencies when it runs a request that did not come through the route", async () => {
    const rt = runtimeFor(w.db, standaloneGovernance(w.db), {});
    const owner = { orgId: w.shop.orgId, kind: "person", id: randomUUID(), display: "Owner", role: "owner" } as const;
    const run = (currency: string) => governed(rt, { action: "cm.shop.settings_update", params: { settings: { commerce: { currency } } }, actor: owner, idempotencyKey: randomUUID() });
    const before = await shopRow();
    for (const code of REFUSED) {
      await assert.rejects(run(code), (e: unknown) => e instanceof UserError && e.status === 422 && e.code === "UNSUPPORTED_CURRENCY", code);
      assert.deepEqual(await shopRow(), before, `${code}: the executor changed nothing`);
    }
    const ok = await run("USD");
    assert.equal(ok.kind, "executed");
    assert.equal((await shopRow()).currency.trim(), "USD");
    await run("CAD");
  });

  test("applySettings, which the settings executor and a credential move both call, throws the 422 before it writes", async () => {
    for (const code of REFUSED) {
      await assert.rejects(withTx(w.db, (tx) => applySettings(tx, w.shop.orgId, { commerce: { currency: code } })), (e: unknown) => e instanceof UserError && e.status === 422 && e.code === "UNSUPPORTED_CURRENCY", code);
    }
    assert.equal((await shopRow()).currency.trim(), "CAD");
  });

  test("creating a shop refuses the same currencies with a 422, makes no shop, and still takes the checkout list and the default", async () => {
    for (const code of REFUSED) {
      const handle = "cur-refused-" + code.toLowerCase();
      const res = await createShop({ handle, currency: code });
      assert.equal(res.status, 422, `${code}: ${said(res.json)}`);
      assert.equal(res.json.userErrors?.[0]?.code, "UNSUPPORTED_CURRENCY", code);
      for (const allowed of CHECKOUT_CURRENCIES) assert.match(res.json.error, new RegExp(`\\b${allowed}\\b`), code);
      assert.equal(await handles(handle), 0, `${code}: no shop was made`);
    }
    assert.equal((await createShop({ currency: "ISKK" })).status, 400);
    for (const code of ["CAD", "USD"]) {
      const res = await createShop({ currency: code });
      assert.equal(res.status, 201, `${code}: ${said(res.json)}`);
      assert.equal(res.json.currency, code);
    }
    const unset = await createShop({});
    assert.equal(unset.status, 201);
    assert.equal(unset.json.currency, "USD");
  });
});
