// Staff can run level-2 actions and request owner approval for level-1 actions. Agents cannot run staff actions.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { PERSON_ONLY } from "../events/manifest.ts";
import { ACTIONS } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import { createKey } from "./keys.ts";
import { DEFAULT_RULES, evaluate } from "./policy.ts";
import type { Actor } from "./port.ts";

const STAFF_ACTIONS: ActionName[] = [
  // Markets (MKT)
  "cm.market.create", "cm.market.update", "cm.market.delete", "cm.market.set_prices", "cm.market.remove_prices", "cm.exchange_rate.set", "cm.exchange_rate.refresh",
  // Imports (IMP)
  "cm.import.start", "cm.import.upsert_record", "cm.import.record_run",
  // Order edits and risk (ORD)
  "cm.order.edit", "cm.order_edit.begin", "cm.order_edit.add_variant", "cm.order_edit.set_quantity", "cm.order_edit.add_discount", "cm.order_edit.update_discount", "cm.order_edit.commit",
  "cm.order_edit.discard", "cm.order.assess_risk", "cm.order.release_hold", "cm.shop.set_risk_policy",
  // Content (CMS)
  "cm.article.update", "cm.article.delete", "cm.blog.update", "cm.blog.delete", "cm.page.delete", "cm.content.preview", "cm.content.publish",
  // Settings
  "cm.shop.update", "cm.policy.set", "cm.checkout.settings_update", "cm.customer_account.settings_update",
  // Settings: Custom data and Payments keys
  "cm.metafield_definition.pin", "cm.metafield_definition.unpin", "cm.metafield_definition.update", "cm.metaobject_definition.update", "cm.shop.secret_set",
];

const person = (role: "owner" | "staff"): Actor => ({ kind: "person", id: `k-${role}`, display: role, role, orgId: "org" });
const agent: Actor = { kind: "agent", id: "k-agent", display: "Bot", role: "agent", orgId: "org", onBehalfOf: "k-staff" };

describe("Staff permissions cover commerce and settings actions", () => {
  test("every listed action is governed, and staff run it (level 2) or ask an owner (level 1); never refused", () => {
    for (const action of STAFF_ACTIONS) {
      assert.ok(action in ACTIONS, action);
      const rule = DEFAULT_RULES[action];
      const staff = evaluate(DEFAULT_RULES, action, {}, person("staff"));
      assert.equal(staff.decision, rule.level >= 2 ? "allow" : "needs_approval", action);
      const owner = evaluate(DEFAULT_RULES, action, {}, person("owner"));
      assert.equal(owner.decision, "allow", `${action}: an owner acts directly`);
    }
  });

  test("the settings and the import are a person's: an agent has no tool for them, staff do", () => {
    for (const action of ["cm.import.start", "cm.key.mint"]) assert.ok(PERSON_ONLY.has(action), action);
    // An agent may ask for a market or a settings change, which then waits for a person as staff's request does.
    for (const action of ["cm.market.create", "cm.checkout.settings_update", "cm.customer_account.settings_update"]) {
      assert.equal(evaluate(DEFAULT_RULES, action, {}, agent).decision, "needs_approval", action);
    }
  });

  describe("through the real app", () => {
    let s: MockShop;
    let owner: string;
    let staff: string;
    before(async () => {
      s = await mockShop("mq7astaff");
      owner = (await createKey(s.db, { orgId: s.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
      staff = (await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Sam Staff" })).key;
    });
    after(async () => { await s.dropAll(); });

    const ask = async (method: string, path: string, body: unknown) => {
      const res = await s.admin(method, path, body, staff);
      assert.equal(res.status, 202, JSON.stringify(res.json));
      const id = res.json.requestId as string;
      assert.ok(id, JSON.stringify(res.json));
      return id;
    };
    const approve = async (id: string) => {
      const res = await s.admin("POST", `/approvals/${id}/approve`, { note: "ok" }, owner);
      assert.equal(res.status, 200, JSON.stringify(res.json));
    };

    test("staff ask for a checkout setting and an owner's approval applies it", async () => {
      const id = await ask("PATCH", "/checkout-settings", { shippingPhone: "REQUIRED" });
      assert.equal((await s.admin("GET", "/checkout-settings", undefined, staff)).json.shippingPhone, "DONT_INCLUDE");
      await approve(id);
      assert.equal((await s.admin("GET", "/checkout-settings", undefined, staff)).json.shippingPhone, "REQUIRED");
    });

    test("staff ask for a market (MQ6) and an owner's approval makes it", async () => {
      const id = await ask("POST", "/markets", { name: "United Kingdom", regions: [{ countryCode: "GB" }], currencySettings: { baseCurrency: "GBP" }, exchangeRate: { rate: "0.58", source: "manual" } });
      assert.equal((await s.t_pool_rows("select 1 from base.cm__markets where org_id = $1", [s.orgId])).length, 0);
      await approve(id);
      assert.equal((await s.t_pool_rows("select 1 from base.cm__markets where org_id = $1", [s.orgId])).length, 1);
    });
  });
});
