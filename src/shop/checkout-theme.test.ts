// The checkout theme's Admin API, GET and PUT /admin/v1/orgs/:orgId/checkout-theme. A PUT replaces the whole theme (a field left out
// is its default, so `PUT {}` is "Reset to default"); it is one governed action, cm.checkout.theme_set, with its own version and one shop/update event.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { shopDomains } from "../db/schema.ts";
import { hasRenderer } from "../events/shopify/render.ts";
import { createKey } from "../governance/keys.ts";
import { redactWebhookPayload } from "../governance/pii.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { parseTheme } from "../checkout/theme.ts";
import { logoOnShopHost } from "./checkout-theme.ts";

test("the theme action is registered, moves no money, and an agent's request waits for a person (level 1)", () => {
  assert.equal(ACTIONS["cm.checkout.theme_set"].movesMoney, false);
  assert.equal(DEFAULT_RULES["cm.checkout.theme_set"].level, 1);
  assert.equal(typeof buildExecutors({})["cm.checkout.theme_set"], "function");
});

describe("Settings > Checkout > Customize theme API", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("thm");
    await w.db.insert(shopDomains).values({ orgId: w.shop.orgId, host: "shop.brand.example", verified: true });
    await w.db.insert(shopDomains).values({ orgId: w.shop.orgId, host: "unverified.brand.example", verified: false });
  });
  after(async () => { await w.done(); });

  const themeEvents = async () => (await w.events("shop/update")).filter((e) => Array.isArray(e.changed) && (e.changed as string[]).includes("checkoutTheme"));

  test("a shop that never saved a theme reads the default, version 0", async () => {
    const res = await w.admin("GET", "/checkout-theme");
    assert.equal(res.status, 200);
    assert.equal(res.json.version, 0);
    assert.equal(res.json.theme.accentColor, "#1D4B3C");
    assert.equal(res.json.theme.logoUrl, null);
    assert.deepEqual(res.json.theme, res.json.defaultTheme);
    assert.equal(res.json.defaultTheme.colorScheme, "light");
    assert.deepEqual(res.json.darkTheme, parseTheme({ colorScheme: "dark" }));
  });

  test("a save stores the parsed theme, bumps the version and queues one event; the same save again changes nothing", async () => {
    const theme = { accentColor: "#7c3aed", backgroundColor: "#FFFDF8", borderRadiusPx: 12, fontFamily: "inter", logoUrl: "https://shop.brand.example/files/logo.png", logoMaxHeightPx: 48, emailFooterNote: "Made by hand in small batches." };
    const saved = await w.admin("PUT", "/checkout-theme", { ...theme, expectedVersion: 0 });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.version, 1);
    assert.equal(saved.json.unchanged, false);
    assert.equal(saved.json.theme.accentColor, "#7C3AED");
    assert.deepEqual(saved.json.darkTheme, parseTheme({ colorScheme: "dark" }));
    assert.equal(saved.json.theme.accentHoverColor, "#7C3AED", "the hover colour follows the accent when it is not given");
    const [event] = await themeEvents();
    assert.deepEqual(event.changed, ["checkoutTheme"]);
    assert.equal((event.checkoutTheme as { accentColor: string }).accentColor, "#7C3AED");
    const again = await w.admin("PUT", "/checkout-theme", theme);
    assert.equal(again.json.unchanged, true);
    assert.equal(again.json.version, 1);
    assert.equal((await themeEvents()).length, 1);
    const read = await w.admin("GET", "/checkout-theme");
    assert.equal(read.json.version, 1);
    assert.equal(read.json.theme.fontFamily, "inter");
    assert.equal(read.json.theme.emailFooterNote, "Made by hand in small batches.");
  });

  test("a theme save does not move the checkout settings' version, so an open checkout settings form stays current", async () => {
    const settings = await w.admin("GET", "/checkout-settings");
    assert.equal(settings.json.version, 1);
    const patched = await w.admin("PATCH", "/checkout-settings", { autoArchive: true, expectedVersion: 1 });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.equal((await w.admin("GET", "/checkout-theme")).json.theme.accentColor, "#7C3AED", "a settings save keeps the theme");
  });

  test("a bad token is a 400 naming its field and stores nothing", async () => {
    for (const [field, value] of [["accentColor", "#fff"], ["headerTextColor", "</style><script>alert(1)</script>"], ["borderRadiusPx", 40], ["fontFamily", "Comic Sans"], ["shadowColor", "#000000"]] as const) {
      const res = await w.admin("PUT", "/checkout-theme", { [field]: value });
      assert.equal(res.status, 400, `${field}: ${JSON.stringify(res.json)}`);
      assert.deepEqual(res.json.userErrors[0].field, [field]);
    }
    assert.equal((await w.admin("GET", "/checkout-theme")).json.version, 1);
  });

  test("the logo must be on one of the shop's own hosts: another host, an unverified domain and plain http are refused", async () => {
    for (const logoUrl of ["https://evil.example/logo.png", "https://unverified.brand.example/logo.png", "http://shop.brand.example/logo.png", "https://shop.brand.example.evil.example/logo.png"]) {
      const res = await w.admin("PUT", "/checkout-theme", { logoUrl });
      assert.equal(res.status, 400, `${logoUrl}: ${JSON.stringify(res.json)}`);
      assert.deepEqual(res.json.userErrors[0].field, ["logoUrl"]);
    }
    assert.equal((await w.admin("GET", "/checkout-theme")).json.theme.logoUrl, "https://shop.brand.example/files/logo.png");
  });

  // The host check reads the address as it is served, with no entity decoding, in the route and in the executor that runs a held
  // request (both call logoOnShopHost).
  test("an address whose host holds an entity is refused on write, and the shop-host rule reads the served bytes", async () => {
    for (const logoUrl of ["https://shop.brand.example&sol;;sandbox/x.png", "https://shop.brand.example&sol;.evil.example/x.png"]) {
      const res = await w.admin("PUT", "/checkout-theme", { logoUrl });
      assert.equal(res.status, 400, `${logoUrl}: ${JSON.stringify(res.json)}`);
      assert.deepEqual(res.json.userErrors[0].field, ["logoUrl"]);
      assert.equal(await logoOnShopHost(w.db, w.shop.orgId, logoUrl), false, logoUrl);
    }
    assert.equal(await logoOnShopHost(w.db, w.shop.orgId, "https://shop.brand.example/files/logo.png"), true);
    assert.equal(await logoOnShopHost(w.db, w.shop.orgId, "https://shop.brand.example/a&amp;b.png"), true, "an entity in the path is just text there");
  });

  // A held request checks the logo again when it runs, with the same rule.
  test("an agent's held theme change is checked again when a person approves it: a domain unverified meanwhile refuses the logo", async () => {
    await w.db.insert(shopDomains).values({ orgId: w.shop.orgId, host: "held.brand.example", verified: true });
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id });
    const before = (await w.admin("GET", "/checkout-theme")).json;
    const asked = await w.admin("PUT", "/checkout-theme", { logoUrl: "https://held.brand.example/logo.png" }, agent.key);
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    await w.db.update(shopDomains).set({ verified: false }).where(and(eq(shopDomains.orgId, w.shop.orgId), eq(shopDomains.host, "held.brand.example")));
    const approved = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {}, staff.key);
    assert.equal(approved.json.approval?.status, "failed", JSON.stringify(approved.json));
    assert.deepEqual((await w.admin("GET", "/checkout-theme")).json, before, "nothing changed");
  });

  test("a stale version is a 409 that changes nothing", async () => {
    const res = await w.admin("PUT", "/checkout-theme", { accentColor: "#000000", expectedVersion: 0 });
    assert.equal(res.status, 409);
    assert.equal((await w.admin("GET", "/checkout-theme")).json.theme.accentColor, "#7C3AED");
  });

  test("PUT {} is Reset to default: the next version, the default theme, one more event", async () => {
    const res = await w.admin("PUT", "/checkout-theme", {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.version, 2);
    assert.deepEqual(res.json.theme, res.json.defaultTheme);
    assert.equal((await themeEvents()).length, 2);
    assert.equal((await w.admin("PUT", "/checkout-theme", {})).json.unchanged, true);
  });

  test("a stored theme that no longer parses reads as the default", async () => {
    await w.t.pool.query("update base.cm__checkout_settings set theme = $2 where org_id = $1", [w.shop.orgId, JSON.stringify({ accentColor: "red;}" })]);
    const res = await w.admin("GET", "/checkout-theme");
    assert.deepEqual(res.json.theme, res.json.defaultTheme);
  });

  // The email notes are words the shop typed into its customers' mail, so they are hidden from an agent without customer_pii, the
  // same as a notification's subject and body. The colours, font and logo are the shop's look and stay readable.
  test("an agent without customer_pii does not read the email notes; a person does", async () => {
    const saved = await w.admin("PUT", "/checkout-theme", { accentColor: "#7c3aed", emailHeaderNote: "Hello from the workshop", emailFooterNote: "Made by hand in small batches." });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff reader" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Reader bot", onBehalfOf: staff.id });
    const asAgent = await w.admin("GET", "/checkout-theme", undefined, agent.key);
    assert.equal(asAgent.status, 200, JSON.stringify(asAgent.json));
    assert.equal(asAgent.json.theme.emailHeaderNote, null);
    assert.equal(asAgent.json.theme.emailFooterNote, null);
    assert.equal(asAgent.json.theme.accentColor, "#7C3AED", "the look stays readable");
    assert.ok(!JSON.stringify(asAgent.json).includes("workshop") && !JSON.stringify(asAgent.json).includes("small batches"));
    const asPerson = await w.admin("GET", "/checkout-theme", undefined, staff.key);
    assert.equal(asPerson.json.theme.emailHeaderNote, "Hello from the workshop");
    assert.equal(asPerson.json.theme.emailFooterNote, "Made by hand in small batches.");
  });

  // The shop/update event holds the saved theme, notes included, and the shop's own topics skip the name and address passes. The
  // webhook body is Shopify's Shop resource rendered from the database (render.ts), which has no theme, so no subscriber is sent the notes.
  test("the shop/update webhook body does not carry the email notes, for any subscriber", async () => {
    const all = await w.rendered("shop/update");
    const last = all.filter(({ row }) => Array.isArray(row.changed) && (row.changed as string[]).includes("checkoutTheme")).at(-1)!;
    assert.equal(last.row.checkoutTheme?.emailHeaderNote, "Hello from the workshop", "the event row holds the notes");
    assert.equal(hasRenderer("shop/update"), true);
    for (const body of [last.body, redactWebhookPayload("shop/update", last.body, true)]) {
      const text = JSON.stringify(body);
      assert.ok(!text.includes("workshop") && !text.includes("small batches"), text.slice(0, 300));
    }
  });
});
