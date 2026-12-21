// Shopify's mandatory compliance webhooks: customers/data_request, customers/redact and shop/redact. Shopify does not let an app subscribe to them; the app names one
// address for each in its configuration (the app TOML's `compliance_topics` and `uri`, or customer_data_request_url, customer_deletion_url and shop_deletion_url).
// Archway keeps that configuration in `apps.compliance_urls` and holds one ordinary subscription per topic for each live installation, made and ended here, so the
// delivery, signing (the app's client secret), retry and ordering code is the same as for every other webhook.
//
//   customers/data_request, customers/redact   sent at once, by the privacy actions (cm.customers.data_request and cm.customers.redact), to every app that has an address
//   shop/redact                                queued when the app is uninstalled and sent 48 hours later; installing the app again before then cancels it
import { and, eq, inArray, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { allocateLegacyIds } from "../admin/catalog.ts";
import type { Tx } from "../db/client.ts";
import { webhookSubscriptions } from "../db/schema.ts";
import { COMPLIANCE_TOPICS } from "../events/shopify/topics.ts";
import { checkCallbackUrl } from "../events/webhooks.ts";
import { randomUUIDv7 } from "node:crypto";

export type ComplianceUrls = Partial<Record<(typeof COMPLIANCE_TOPICS)[number], string>>;

/** Shopify's legacy names for the same three addresses, which an app's configuration may still use. */
const LEGACY: Record<string, (typeof COMPLIANCE_TOPICS)[number]> = {
  customer_data_request_url: "customers/data_request", customer_deletion_url: "customers/redact", shop_deletion_url: "shop/redact",
};

/** The 48 hours between an uninstall and `shop/redact` (shopify.dev, "Privacy law compliance"). */
export const SHOP_REDACT_DELAY_MS = 48 * 3_600_000;

/** Reads `complianceUrls` of an app: an object keyed by the three topics (or Shopify's legacy names), each an https address or null to clear it. */
export function complianceInput(value: unknown, allowInsecure: boolean): ComplianceUrls {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new UserError(400, "complianceUrls must be an object", { field: "complianceUrls", code: "INVALID" });
  const out: ComplianceUrls = {};
  for (const [key, raw] of Object.entries(value)) {
    const topic = (COMPLIANCE_TOPICS as readonly string[]).includes(key) ? (key as (typeof COMPLIANCE_TOPICS)[number]) : LEGACY[key];
    if (!topic) throw new UserError(400, `complianceUrls has no ${key}; use ${COMPLIANCE_TOPICS.join(", ")}`, { field: "complianceUrls", code: "INVALID" });
    if (raw === null || raw === "") continue;
    const checked = checkCallbackUrl(raw, allowInsecure);
    if ("problem" in checked) throw new UserError(400, `complianceUrls ${key}: ${checked.problem}`, { field: "complianceUrls", code: "INVALID" });
    out[topic] = checked.url;
  }
  return out;
}

/**
 * Makes the installation's compliance subscriptions match the app's addresses: adds one for an address, changes one whose address changed, ends one whose address is
 * gone. `customers/*` follow a live installation only; the `shop/redact` subscription an uninstall keeps (retire_after_delivery) is left alone.
 */
export async function syncCompliance(tx: Tx, orgId: string, installationId: string, urls: ComplianceUrls): Promise<void> {
  const mine = and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.installationId, installationId), inArray(webhookSubscriptions.topic, [...COMPLIANCE_TOPICS]), eq(webhookSubscriptions.retireAfterDelivery, false));
  const have = await tx.select().from(webhookSubscriptions).where(mine);
  for (const topic of COMPLIANCE_TOPICS) {
    const url = urls[topic];
    const row = have.find((s) => s.topic === topic);
    if (!url) { if (row) await tx.delete(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, row.id))); continue; }
    if (!row) {
      const [legacyId] = await allocateLegacyIds(tx, orgId);
      // A compliance notice (a customer's data request or erasure, a shop's erasure) exists to tell the app whose data to hand over or delete, so it carries the customer by design: the flag is
      // true whatever scopes the app holds, as Shopify sends these to every app. The address is the app's own, set when it registered (complianceUrls).
      await tx.insert(webhookSubscriptions).values({ orgId, id: randomUUIDv7(), legacyId, topic, callbackUrl: url, includeFields: [], metafieldNamespaces: [], installationId, personalData: true });
    } else if (row.callbackUrl !== url) {
      await tx.update(webhookSubscriptions).set({ callbackUrl: url, failingSince: null, updatedAt: new Date() }).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, row.id)));
    }
  }
}

/** Installing again within the 48 hours takes back the queued `shop/redact` of the earlier installation, as Shopify does. */
export async function cancelShopRedact(tx: Tx, orgId: string, appId: string): Promise<number> {
  const old = await tx.execute<{ id: string }>(sql`
    select s.id from base.cm__webhook_subscriptions s join base.cm__app_installations i on i.org_id = s.org_id and i.id = s.installation_id
    where s.org_id = ${orgId} and i.app_id = ${appId} and i.uninstalled_at is not null and s.topic = 'shop/redact' and s.retire_after_delivery`);
  const ids = old.rows.map((r) => r.id);
  if (!ids.length) return 0;
  await tx.execute(sql`delete from base.cm__webhook_deliveries where org_id = ${orgId} and subscription_id = any(${sql.param(ids)}::uuid[]) and delivered_at is null`);
  await tx.execute(sql`delete from base.cm__webhook_subscriptions where org_id = ${orgId} and id = any(${sql.param(ids)}::uuid[])`);
  return ids.length;
}

