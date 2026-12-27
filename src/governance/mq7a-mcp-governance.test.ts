// The operator MCP server creates one tool per write in the operator manifest. Each tool calls the admin route
// with the agent's key so governance applies the same policy levels and approvals.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Db } from "../db/client.ts";
import { govRequests, markets, ucpPlatforms } from "../db/schema.ts";
import { isOperatorAction, operatorManifest } from "../events/manifest.ts";
import type { ActionName } from "./actions.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { ACTIONS } from "./actions.ts";
import { setLogSink } from "../ops/log.ts";
import { governedRoute, governedRouteActions } from "./http.ts";
import type { GovRuntime } from "./run.ts";
import { createKey } from "./keys.ts";
import { DEFAULT_RULES } from "./policy.ts";

const MQ6_AND_SMCP = [
  "cm.market.create", "cm.market.update", "cm.market.delete", "cm.market.set_prices", "cm.market.remove_prices", "cm.exchange_rate.set",
  "cm.exchange_rate.refresh", "cm.order_edit.begin", "cm.order_edit.commit", "cm.order_edit.add_variant", "cm.order.assess_risk", "cm.order.bulk_status",
  "cm.article.update", "cm.article.delete", "cm.blog.update", "cm.page.delete", "cm.content.preview", "cm.import.upsert_record", "cm.tags.bulk_update",
  "cm.ucp_platform.register", "cm.ucp_platform.revoke",
];

describe("operator MCP tools reach every governed action through governance", () => {
  const manifest = operatorManifest("/admin/v1/orgs/{orgId}");

  test("every governed action an agent may take is exactly one tool, and the tool states the action's policy level", () => {
    const tools = manifest.writes.map((w) => w.action).sort();
    assert.deepEqual(tools, (Object.keys(ACTIONS) as ActionName[]).filter(isOperatorAction).sort());
    for (const action of MQ6_AND_SMCP) {
      const tool = manifest.writes.find((w) => w.action === action);
      assert.ok(tool, `${action} has a tool`);
      const proposed = tool.agent_outcome.startsWith("is proposed");
      assert.equal(proposed, DEFAULT_RULES[action as keyof typeof DEFAULT_RULES].level === 1, action);
    }
  });

  test("each MCP write resolves to one route whose handler plans a governed action", async () => {
    const db = {} as Db;
    const app = await createApp(db, undefined, opsDepsFromEnv({}, db));
    const manifestActions = new Set(manifest.writes.map((write) => write.action));
    for (const { action, http } of manifest.writes) {
      const label = `${action} (${http.method} ${http.path})`;
      const path = http.path.replaceAll(/\{\w+\}/g, "00000000-0000-4000-8000-000000000001");
      const [matches] = app.router.match(http.method, path);
      const handlers = matches.map(([[handler]]) => handler).filter((handler) => handler.length < 2);
      assert.equal(handlers.length, 1, label);
      const actions = governedRouteActions(handlers[0]);
      assert.ok(actions, `${label} has no registered governed planner`);
      assert.ok(actions.includes(action), `${label} plans ${actions.join(", ")}`);
      assert.ok(actions.every((planned) => manifestActions.has(planned)), label);
    }
  });

  test("a governed route refuses a planner that returns an action outside its declared list, before anything runs", async () => {
    const rt = {} as GovRuntime; // never reached: the guard throws first
    const route = governedRoute(rt, ["cm.product.create"], async (_c, run) => {
      await run({ action: "cm.product.update" } as Parameters<typeof run>[0]);
      return new Response();
    });
    await assert.rejects(route({} as never), /undeclared action: cm\.product\.update/);
  });

  describe("through the real app, as an agent's key", () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    let app: Hono;
    let orgId: string;
    let agent: string;
    let restoreLog: () => void;
    before(async () => {
      restoreLog = setLogSink(() => {});
      t = await testDatabase("mq7amcp");
      app = await createApp(t.db, undefined, opsDepsFromEnv({}, t.db)) as unknown as Hono;
      orgId = (await seedShop(t.db)).orgId;
      const staff = await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Staff" });
      agent = (await createKey(t.db, { orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    });
    after(async () => {
      restoreLog();
      await t.drop();
    });

    const call = (method: string, path: string, body: unknown) => app.request(path.replace("{orgId}", orgId), {
      method, headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const requests = (action: string) => t.db.select().from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, action)));

    test("an MQ6 level-1 write (a market) and a UCP platform registration wait for a person and change nothing", async () => {
      const tool = (action: string) => manifest.writes.find((w) => w.action === action)!.http;
      const market = await call(tool("cm.market.create").method, tool("cm.market.create").path, {
        name: "United Kingdom", regions: [{ countryCode: "GB" }], currencySettings: { baseCurrency: "GBP" },
      });
      assert.equal(market.status, 202, await market.clone().text());
      assert.equal((await market.json() as { status: string }).status, "pending_approval");
      assert.equal((await t.db.select().from(markets).where(eq(markets.orgId, orgId))).length, 0);
      const platform = await call(tool("cm.ucp_platform.register").method, tool("cm.ucp_platform.register").path, {
        name: "Agent", profileUrl: "https://agent.example/.well-known/ucp",
        keys: [{ kid: "k1", kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" }],
      });
      assert.equal(platform.status, 202, await platform.clone().text());
      assert.equal((await t.db.select().from(ucpPlatforms).where(eq(ucpPlatforms.orgId, orgId))).length, 0);
      assert.deepEqual((await requests("cm.ucp_platform.register")).map((r) => r.status), ["pending"]);
    });

  });
});
