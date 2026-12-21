// CORRECT6: whether the actor behind a governed request may read customers' personal data. An app is an agent whose rights are its installation's grant, not a row in gov_keys.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { appCredential } from "../apps/credential.ts";
import { resolveAppToken } from "../apps/store.ts";
import { actorReadsPersonalData } from "./actor-pii.ts";
import { mayReadPersonalData } from "./pii.ts";
import type { Actor } from "./port.ts";
import type { EventsConfig } from "../events/webhooks.ts";

const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };

describe("actorReadsPersonalData for an app", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("c6actor", { events: config }); });
  after(async () => { await s.dropAll(); });
  const install = async (title: string, scopes: string[]) => {
    const made = await s.ok("POST", "/apps", { title, kind: "custom", scopes }, 201);
    const installed = await s.ok("POST", `/apps/${made.app.id}/install`, {});
    return { appId: made.app.id as string, token: installed.accessToken as string };
  };
  const actorOf = async (token: string): Promise<Actor> => appCredential((await resolveAppToken(s.db, token))!).actor;

  test("an app that holds read_customers (or a scope that implies it) reads; one that holds only read_products does not", async () => {
    const rich = await actorOf((await install("Rich", ["read_products", "read_customers"])).token);
    const writer = await actorOf((await install("Writer", ["write_customers"])).token);
    const plain = await actorOf((await install("Plain", ["read_products"])).token);
    assert.ok(rich.app && writer.app && plain.app, "these are app actors");
    assert.equal(await actorReadsPersonalData(s.db, rich), true);
    assert.equal(await actorReadsPersonalData(s.db, writer), true, "write_customers implies read_customers");
    assert.equal(await actorReadsPersonalData(s.db, plain), false);
  });

  test("the executor's answer and the credential's agree for every app, and an app that is uninstalled reads nothing", async () => {
    const { appId, token } = await install("Leaver", ["read_customers"]);
    const credential = appCredential((await resolveAppToken(s.db, token))!);
    assert.equal(mayReadPersonalData(credential), true);
    assert.equal(await actorReadsPersonalData(s.db, credential.actor), true);
    await s.ok("POST", `/apps/${appId}/uninstall`, {});
    assert.equal(await actorReadsPersonalData(s.db, credential.actor), false, "no live installation, no grant");
  });
});
