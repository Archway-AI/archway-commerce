import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "../db/client.ts";
import { ACTIONS } from "../governance/actions.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { stubConnectors } from "../connectors/index.ts";
import { createApp, createShopApp, opsDepsFromEnv } from "../server.ts";
import { ACTION_ENTRIES, actionManifest, actionPath, isOperatorAction, operatorManifest, PERSON_ONLY } from "./manifest.ts";

test("every governed action is in the manifest, and the manifest lists no other", () => {
  assert.deepEqual(Object.keys(ACTION_ENTRIES).sort(), Object.keys(ACTIONS).sort());
  const manifest = actionManifest();
  assert.deepEqual(manifest.actions.map((a) => a.name).sort(), Object.keys(ACTIONS).sort());
});

test("each entry carries the level, moves_money and a params schema that is an object schema", () => {
  for (const a of actionManifest().actions) {
    const name = a.name as keyof typeof ACTIONS;
    assert.equal(a.level, DEFAULT_RULES[name].level, a.name);
    assert.equal(a.moves_money, ACTIONS[name].movesMoney, a.name);
    assert.equal(a.params.type, "object", a.name);
    assert.ok(a.params.properties, a.name);
    if (name === "cm.shop.create" || name === "cm.shop.disable" || name === "cm.shop.domain_set" || name === "cm.shop.domain_remove"
      || name === "cm.shop.console_bind" || name === "cm.shop.console_unbind" || name === "cm.shop.key_rotate" || name === "cm.shop.keys_destroy") assert.match(a.http.path, /^\/admin\/v1\/platform\/shops/, a.name);
    else if (name === "cm.session.console_exchange") assert.equal(a.http.path, "/admin/v1/session/console-exchange");
    // Platform apps (GR-19) are the platform credential's, under /admin/v1/platform/.
    else if (name.startsWith("cm.platform_app.")) assert.match(a.http.path, /^\/admin\/v1\/platform\/(?:apps|shops\/\{orgId\}\/apps)(?:\/|$)/, a.name);
    else if (name === "cm.subscription.select_delivery") assert.equal(a.http.path, "/{shopId}/account/customer/api/2026-10/graphql");
    // Actions exposed through Admin GraphQL only.
    else if (name === "cm.cart_transform.create" || name === "cm.cart_transform.delete"
      || name.startsWith("cm.payment_customization.")
      || name.startsWith("cm.delivery_customization.")
      || name.startsWith("cm.validation.")
      || name === "cm.return.remove" || name === "cm.return.process" || name === "cm.return.dispose" || name === "cm.return.delivery_create" || name === "cm.return.delivery_update"
      || name === "cm.subscription.billing_cycle_batch" || name === "cm.order.payment_terms" || name === "cm.web_pixel.configure" || name === "cm.app.webhook_subscribe" || name === "cm.app.webhook_unsubscribe" || name === "cm.app.webhook_update"
      || name === "cm.draft_order.bulk" || name === "cm.discount.bulk" || name === "cm.file.batch" || name === "cm.redirect.bulk_delete" || name === "cm.saved_search.manage" || name === "cm.selling_plan_group.set_membership"
      || name === "cm.product_options.edit" || name === "cm.inventory.transfer_ready" || name === "cm.inventory.toggle_activation" || name === "cm.shipping_profile.configure"
      || name === "cm.product_media.reorder" || name === "cm.variant.append_media" || name === "cm.variant.detach_media"
      || name === "cm.variant.bulk_create" || name === "cm.variant.bulk_delete" || name === "cm.variant.bulk_reorder" || name === "cm.collection.duplicate"
      || name === "cm.order_edit.update_discount" || name === "cm.subscription.fail"
      || name === "cm.subscription.draft_open" || name === "cm.subscription.draft_edit" || name === "cm.subscription.draft_commit"
      || name === "cm.subscription.set_next_billing_date" || name === "cm.subscription.unskip"
      || name === "cm.subscription.create" || name === "cm.subscription.atomic_create"
      || name === "cm.subscription.billing_attempt_create") assert.match(a.http.path, /^\/admin\/api\/2026-10\/graphql\.json$/, a.name);
    else assert.match(a.http.path, /^\/admin\/v1\/orgs\/\{orgId\}\//, a.name);
    assert.ok(a.summary.length > 10, a.name);
  }
  for (const action of ["cm.orders.capture", "cm.orders.void"] as const) {
    assert.ok(PERSON_ONLY.has(action));
    assert.equal(ACTIONS[action].movesMoney, true);
    assert.equal(DEFAULT_RULES[action].level, 1);
  }
  const refund = actionManifest().actions.find((a) => a.name === "cm.payment.refund")!;
  assert.equal(refund.moves_money, true);
  assert.deepEqual(refund.over, { atOrAboveMajor: 50, level: 1, measured: "the refund's amount in currency minor units" });
});

test("a price change and a scheduled price say what their size is measured in", () => {
  for (const name of ["cm.price.set", "cm.scheduled_price.create"]) {
    const a = actionManifest().actions.find((x) => x.name === name)!;
    assert.equal(a.over?.measured, "the price change in percent of the old price");
  }
});

test("the operator manifest is the same actions as tools, with the outcome an agent gets", () => {
  const op = operatorManifest("/admin/v1/orgs/:orgId");
  const expected = (Object.keys(ACTIONS) as (keyof typeof ACTIONS)[]).filter(isOperatorAction).sort();
  assert.deepEqual(op.writes.map((w) => w.action).sort(), expected, "every non-person-only REST org action is an operator tool");
  assert.ok(!op.writes.some((w) => PERSON_ONLY.has(w.action)));
  const tools = new Set(op.writes.map((w) => w.tool));
  assert.equal(tools.size, op.writes.length, "tool names are unique");
  for (const t of tools) assert.match(t, /^cm_[a-z_]+$/);
  assert.equal(op.writes.find((w) => w.action === "cm.product.update")!.agent_outcome, "runs, and the person it acts for is told");
  assert.equal(op.writes.find((w) => w.action === "cm.product.delete")!.agent_outcome, "is proposed: it waits for a person to approve it");
  assert.ok(op.reads.length > 5);
});

test("the operator manifest lists a module's reads with their query parameters", () => {
  const op = operatorManifest("/admin/v1/orgs/:orgId");
  const balance = op.reads.find((r) => r.tool === "loyalty_balance");
  assert.equal(balance?.path, "/admin/v1/orgs/{orgId}/modules/loyalty/balance");
  assert.equal(balance.method, "GET");
  assert.deepEqual(balance.query?.required, ["customerId"]);
  assert.equal(balance.query.properties?.customerId.type, "string");
});

test("the stub connector set has every port", () => {
  const c = stubConnectors();
  assert.ok(c.fulfilment && c.marketing && c.support && c.notifications && c.tax && c.content);
  assert.equal(c.analytics.length, 4);
});

// Match named placeholders and Hono parameters, including the shop ID's numeric constraint.
const normRoute = (path: string) => path
  .replace(/:\w+(?:\{(?:[^{}]|\{[^{}]*\})*\})?|\{\w+\}/g, ":_")
  .replace(/^\/(admin|:_\/account\/customer)\/api\/[^/]+\//, "/$1/api/:_/");

/** Mutating routes under /admin/v1/orgs/:orgId that are not governed actions, each with the reason. */
const NON_ACTION_ADMIN_WRITES: ReadonlySet<string> = new Set([
  // Governance decision and execution meta-routes (operate on pending requests rather than domain actions).
  "POST /admin/v1/orgs/:_/approvals/:_/approve",
  "POST /admin/v1/orgs/:_/approvals/:_/reject",
  "POST /admin/v1/orgs/:_/approvals/:_/execute",
  // Read-only gift card balance check: POST keeps the secret code out of URLs and logs.
  "POST /admin/v1/orgs/:_/gift-cards/balance",
  // Read-only suppression check: POST keeps the address out of the URL and the access log.
  "POST /admin/v1/orgs/:_/email/suppressions/check",
  // The Shopify settings preview reads the source and destination. POST keeps credentials out of the URL.
  "POST /admin/v1/orgs/:_/import-jobs/store-profile",
  // Reads that take a body: an import record or metafield dry run, a notification preview, a suggested refund, a redirect CSV preview and a collection rules preview change nothing.
  "POST /admin/v1/orgs/:_/collections/preview-rules",
  "POST /admin/v1/orgs/:_/custom-pixels/:_/test",
  "POST /admin/v1/orgs/:_/customer-segments/preview",
  "POST /admin/v1/orgs/:_/reports/custom/run",
  "POST /admin/v1/orgs/:_/reports/custom/run.csv",
  "POST /admin/v1/orgs/:_/domains/diagnose",
  "POST /admin/v1/orgs/:_/imports/records/preview",
  "POST /admin/v1/orgs/:_/imports/resolve-metafields",
  "POST /admin/v1/orgs/:_/notifications/:_/preview",
  "POST /admin/v1/orgs/:_/orders/:_/refunds/suggest",
  // A shipping label quote asks the shop's label provider for rates and stores nothing (src/fulfillment/labels.ts); the purchase is cm.shipping_label.buy.
  "POST /admin/v1/orgs/:_/orders/:_/shipping-labels/rates",
  "POST /admin/v1/orgs/:_/redirects/preview",
  // Read-only archway.app.v1 GitHub/URL repository inspect & upgrade diff preview: POST keeps source URLs out of access logs.
  "POST /admin/v1/orgs/:_/apps/inspect-source",
  // Read-only declarative config validation and diff planning: POST keeps configuration documents out of URLs and logs.
  "POST /admin/v1/orgs/:_/config/validate",
  "POST /admin/v1/orgs/:_/config/diff",
  // The Admin's sign-out of one of its own sessions (src/admin/admin-sessions.ts): it changes no shop data and needs no one's approval.
  "POST /admin/v1/orgs/:_/session/sign-out",
]);

export function checkAdminRouteManifest(
  declaredRoutes: Iterable<{ method: string; path: string }>,
  entries: typeof ACTION_ENTRIES,
  reads: readonly { tool: string; method: string; path: string }[],
) {
  const declared = new Set<string>();
  for (const r of declaredRoutes) {
    if (r.method === "ALL" || r.path.endsWith("*")) continue;
    declared.add(`${r.method} ${normRoute(r.path)}`);
  }
  const governed = new Set<string>();
  const missingWrites: string[] = [];
  for (const [name, entry] of Object.entries(entries)) {
    const routes = [{ method: entry.method, path: entry.path }, ...(entry.also ?? [])];
    for (const r of routes) {
      const full = `${r.method} ${normRoute(actionPath(r.path))}`;
      governed.add(full);
      if (!declared.has(full)) missingWrites.push(`${name}: ${r.method} ${actionPath(r.path)}`);
    }
  }
  const missingReads = reads
    .filter((r) => !declared.has(`${r.method} ${normRoute(r.path)}`))
    .map((r) => `${r.tool}: ${r.method} ${r.path}`);
  const unlistedMutating = [...declared]
    .filter((r) => /^(POST|PUT|PATCH|DELETE) \/admin\/v1\/orgs\/:_/.test(r) && !governed.has(r) && !NON_ACTION_ADMIN_WRITES.has(r))
    .sort();
  const staleExceptions = [...NON_ACTION_ADMIN_WRITES].filter((r) => !declared.has(r)).sort();
  return { missingWrites, missingReads, unlistedMutating, staleExceptions };
}

test("every manifest route exists on the server, and every mutating admin route is governed and listed", async () => {
  const env = { ARCHWAY_CUSTOMER_SECRET: "c".repeat(40), ARCHWAY_ADMIN_TOKEN: "manifest-route-check", CRON_SECRET: "manifest-cron" };
  const app = await createApp({} as Db, undefined, opsDepsFromEnv(env, {} as Db));
  // The platform's shop routes are on the dispatching app; every other route is on the shop's app.
  const dispatcher = await createShopApp({} as Db);
  const op = operatorManifest("/admin/v1/orgs/:orgId");
  const { missingWrites, missingReads, unlistedMutating, staleExceptions } = checkAdminRouteManifest([...app.routes, ...dispatcher.routes], ACTION_ENTRIES, op.reads);
  assert.deepEqual(missingWrites, [], "every ACTION_ENTRIES route must match a registered server route");
  assert.deepEqual(missingReads, [], "every operatorManifest read must match a registered server route");
  assert.deepEqual(unlistedMutating, [], "every mutating admin route must be governed in src/governance/actions.ts and listed in src/events/manifest.ts");
  assert.deepEqual(staleExceptions, [], "NON_ACTION_ADMIN_WRITES must not list routes that no longer exist");
});
