import { and, desc, eq, inArray, or } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { tickBatch } from "../catalog/loaders.ts";
import { profileErrors } from "../customer/profile-input.ts";
import { consentInput } from "../customer/sms-consent.ts";
import { customerConsents, customers } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { customerNode, findCustomerByGid, findLocationByGid, locationNode } from "./queries.ts";

type Customer = typeof customers.$inferSelect;
type Channel = "email" | "sms";
type History = Partial<Record<Channel, typeof customerConsents.$inferSelect>>;

// Match the current decision on the customer. A merge can rehome other
// decisions with newer timestamps without making them current.
function historyBatch(ctx: AdminGraphqlCtx) {
  return tickBatch<History>(async ids => {
    const rows = await ctx.db.select({ consent: customerConsents }).from(customerConsents)
      .innerJoin(customers, and(eq(customers.orgId, customerConsents.orgId), eq(customers.id, customerConsents.customerId)))
      .where(and(eq(customerConsents.orgId, ctx.orgId), inArray(customerConsents.customerId, ids), or(
        and(eq(customerConsents.channel, "email"), eq(customerConsents.consentedAt, customers.marketingConsentAt)),
        and(eq(customerConsents.channel, "sms"), eq(customerConsents.consentedAt, customers.smsConsentAt)),
      ))).orderBy(desc(customerConsents.id));
    const byId = new Map<string, History>();
    for (const { consent } of rows) {
      const current = byId.get(consent.customerId) ?? {};
      current[consent.channel] ??= consent;
      byId.set(consent.customerId, current);
    }
    return byId;
  });
}

const batches = new WeakMap<AdminGraphqlCtx, ReturnType<typeof historyBatch>>();

export function customerConsentFields(ctx: AdminGraphqlCtx, c: Customer) {
  if (c.redactedAt || !ctx.canReadPii) return { defaultEmailAddress: null, defaultPhoneNumber: null };
  let loader = batches.get(ctx);
  if (!loader) {
    loader = historyBatch(ctx);
    batches.set(ctx, loader);
  }
  let snapshot: Promise<History | undefined> | undefined;
  const history = () => snapshot ??= loader(c.id);
  const sourceLocation = async (channel: Channel) => {
    const id = (await history())?.[channel]?.sourceLocationId;
    const loc = id && await findLocationByGid(ctx, adminGid("Location", id));
    return loc ? locationNode(ctx, loc) : null;
  };
  const validFormat = !profileErrors({ email: c.email }).length;
  return {
    defaultEmailAddress: c.email ? {
      emailAddress: c.email,
      validFormat,
      marketingState: async () => {
        if (!validFormat) return "INVALID";
        if (c.acceptsMarketing) return "SUBSCRIBED";
        if (!c.marketingConsentAt) return "NOT_SUBSCRIBED";
        return (await history())?.email?.state === "pending" ? "PENDING" : "UNSUBSCRIBED";
      },
      marketingUpdatedAt: c.marketingConsentAt?.toISOString() ?? null,
      marketingOptInLevel: async () => c.marketingConsentAt ? (await history())?.email?.optInLevel ?? "UNKNOWN" : null,
      sourceLocation: () => sourceLocation("email"),
    } : null,
    defaultPhoneNumber: c.phone ? {
      phoneNumber: c.phone,
      smsMarketingConsent: {
        collectedFrom: c.smsConsentSource ? "OTHER" : null,
        optInLevel: c.smsOptInLevel,
        sourceLocation: () => sourceLocation("sms"),
        state: c.smsMarketingState === "not_subscribed" ? "NEVER_SUBSCRIBED" : c.smsMarketingState.toUpperCase(),
        updatedAt: c.smsConsentAt?.toISOString() ?? null,
      },
    } : null,
  };
}

type Input = { customerId: string } & Partial<Record<"emailMarketingConsent" | "smsMarketingConsent", {
  marketingState: string; marketingOptInLevel?: string | null; consentUpdatedAt?: string | null; sourceLocationId?: string | null;
}>>;
const allowedCodes = new Set(["INVALID", "INCLUSION", "INTERNAL_ERROR", "MISSING_ARGUMENT", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

function mutation(channel: Channel) {
  const action = channel === "email" ? "cm.customers.record_marketing_consent" : "cm.customer.sms_consent_update";
  const key = channel === "email" ? "emailMarketingConsent" : "smsMarketingConsent";
  const field = ["input", "customerId"];
  return async (_parent: unknown, { input }: { input: Input }, ctx: AdminGraphqlCtx) => {
    try {
      if (!ctx.canReadPii) throw new UserError(403, "Customer data access is required.", { field });
      const graphqlDigest = paramsDigest(input);
      const prior = await findPriorGovRequest(ctx, action);
      if (prior && graphqlDigest !== prior.graphqlDigest) {
        throw new UserError(409, "The idempotency key was used with different parameters.", { field: ["input"] });
      }
      let params = prior;
      if (!params) {
        const customer = await findCustomerByGid(ctx, input.customerId);
        if (!customer || customer.redactedAt) throw new UserError(404, "Customer not found.", { field });
        const consent = input[key]!;
        const decision = consentInput(consent, channel);
        const location = consent.sourceLocationId == null ? null : await findLocationByGid(ctx, consent.sourceLocationId);
        if (consent.sourceLocationId != null && !location) {
          throw new UserError(400, "Location not found.", { field: ["input", key, "sourceLocationId"] });
        }
        const body = { [key]: consent, source: "admin" };
        params = {
          graphqlDigest, customerId: customer.id, expectedVersion: customer.version, sourceLocationId: location?.id ?? null, body,
          ...(channel === "email" && { state: decision.state.toLowerCase(), source: "admin" }),
        };
      }
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes });
      if (!ran.ok) return { customer: null, userErrors: ran.userErrors };
      // Never replay a saved snapshot after the buyer changes their choice or is erased.
      const row = await findCustomerByGid(ctx, adminGid("Customer", params.customerId as string));
      return { customer: row && !row.redactedAt ? customerNode(ctx, row) : null, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, allowedCodes);
      if (!userErrors) throw error;
      return { customer: null, userErrors };
    }
  };
}

export const customerConsentMutationResolvers = {
  customerEmailMarketingConsentUpdate: mutation("email"),
  customerSmsMarketingConsentUpdate: mutation("sms"),
};
