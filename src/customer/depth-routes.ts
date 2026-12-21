// Admin routes of customer depth, under /admin/v1/orgs/:orgId: address book, SMS consent, tax exemptions, invites, merge, timeline, comments and
// store credit. Each write is one governed action (src/governance/actions.ts): the planner here checks the request and names the action, and the
// executor in depth-executors.ts runs it in one transaction. A refusal is `{error, userErrors: [{field, message, code}]}`.
import type { Context, Hono } from "hono";
import { and, eq } from "drizzle-orm";
import type { AdminKit } from "../admin/kit.ts";
import { uuid, WriteError } from "../admin/input.ts";
import { customers, govRequests } from "../db/schema.ts";
import type { ActionName } from "../governance/actions.ts";
import { validateAddress } from "./addresses.ts";
import type { AddressInput } from "./addresses.ts";
import { addressInput } from "./depth-input.ts";
import { refuseWith } from "./depth-executors.ts";
import { smsConsentInput } from "./sms-consent.ts";
import { inviteInput } from "./invite.ts";
import { commentMessage, customerTimeline, timelinePaging } from "./timeline.ts";
import { accountInput, storeCreditOf } from "./store-credit.ts";
import { mergeInput, mergeRequestStatus, previewMerge } from "./merge.ts";
import { TAX_EXEMPTIONS, exemptionLabel, parseExemptions } from "./tax-exemptions.ts";
import { ADMIN_SOURCES } from "./admin.ts";
import { countryList } from "./zones.ts";

export function registerCustomerDepthRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, id: param } = kit;

  /**
   * The customer of this request, in this shop and not redacted: another shop's customer, a missing one and a redacted one all answer 404 before
   * governance sees the request (so nothing waits in the approvals list for a customer that is not there). A retry under an Idempotency-Key
   * that already ran this action is let through, because the customer may be gone since (merged, redacted) and governance answers the retry.
   */
  const live = async (orgId: string, c: Context, action: ActionName) => {
    const customerId = param(c, "customerId");
    const [row] = await db.select({ redactedAt: customers.redactedAt }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
    if (row && !row.redactedAt) return customerId;
    const key = c.req.header("idempotency-key");
    const prior = key ? (await db.select({ id: govRequests.id }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, action), eq(govRequests.idempotencyKey, key))))[0] : undefined;
    if (prior) return customerId;
    throw new WriteError(404, "customer not found");
  };

  /** The countries (and provinces) an address may use, for the address form. */
  app.get(`${org}/countries`, kit.read(async () => ({ countries: countryList() })));

  // ---- address book ----------------------------------------------------------------------------------------------------------------------
  app.post(`${org}/customers/:customerId/addresses`, write("cm.customer.address_create", async (orgId, body, c) => {
    const customerId = await live(orgId, c, "cm.customer.address_create");
    const { address } = addressInput(body);
    const full = Object.fromEntries((["address1", "address2", "city", "company", "countryCode", "firstName", "lastName", "phoneNumber", "zip", "zoneCode"] as const).map((k) => [k, address[k] ?? null])) as Record<keyof AddressInput, string | null>;
    const errors = validateAddress(full as never);
    if (errors.length) refuseWith(errors);
    return { customerId, body };
  }));
  app.patch(`${org}/customers/:customerId/addresses/:addressId`, write("cm.customer.address_update", async (orgId, body, c) => {
    const customerId = await live(orgId, c, "cm.customer.address_update");
    addressInput(body);
    return { customerId, addressId: param(c, "addressId"), body };
  }));
  app.delete(`${org}/customers/:customerId/addresses/:addressId`, write("cm.customer.address_delete", async (orgId, _body, c) => {
    const customerId = await live(orgId, c, "cm.customer.address_delete");
    return { customerId, addressId: param(c, "addressId") };
  }));
  app.put(`${org}/customers/:customerId/default-address`, write("cm.customer.address_set_default", async (orgId, body, c) => {
    const customerId = await live(orgId, c, "cm.customer.address_set_default");
    if (typeof body.addressId !== "string") throw new WriteError(400, "addressId is required", [{ field: ["addressId"], message: "addressId is required", code: "INVALID" }]);
    return { customerId, addressId: uuid(body.addressId, "addressId") };
  }));

  // ---- SMS marketing consent -------------------------------------------------------------------------------------------------------------
  app.put(`${org}/customers/:customerId/sms-marketing-consent`, write("cm.customer.sms_consent_update", async (orgId, body, c) => {
    const customerId = await live(orgId, c, "cm.customer.sms_consent_update");
    smsConsentInput(body.smsMarketingConsent);
    const source = body.source ?? "admin";
    if (typeof source !== "string" || !ADMIN_SOURCES.includes(source as never)) throw new WriteError(400, "source must be admin, import, checkout or storefront_form", [{ field: ["source"], message: "source must be admin, import, checkout or storefront_form", code: "INCLUSION" }]);
    return { customerId, body: { smsMarketingConsent: body.smsMarketingConsent, source } };
  }));

  // ---- tax exemptions ---------------------------------------------------------------------------------------------------------------------
  app.get(`${org}/tax-exemptions`, kit.read(async () => ({
    taxExemptions: TAX_EXEMPTIONS.map((value) => ({ value, label: exemptionLabel(value) })),
    note: "Only the taxExempt flag changes checkout prices. A region exemption records the certificate the customer holds.",
  })));
  for (const [method, action] of [["post", "cm.customer.tax_exemptions_add"], ["delete", "cm.customer.tax_exemptions_remove"]] as const) {
    app[method](`${org}/customers/:customerId/tax-exemptions`, write(action, async (orgId, body, c) => {
      const customerId = await live(orgId, c, action);
        parseExemptions(body.taxExemptions);
      return { customerId, body: { taxExemptions: body.taxExemptions } };
    }));
  }

  // ---- account invitation -----------------------------------------------------------------------------------------------------------------
  app.post(`${org}/customers/:customerId/send-invite`, write("cm.customer.send_invite", async (orgId, body, c) => {
    const customerId = await live(orgId, c, "cm.customer.send_invite");
    inviteInput(body);
    return { customerId, body };
  }));

  // ---- merge -------------------------------------------------------------------------------------------------------------------------------
  // The planner checks the shape of the request only. Whether the customers exist and may be merged is decided inside the transaction, so a retry
  // with the same Idempotency-Key (after the merge has deleted one of them) is answered from the ledger and not refused.
  app.post(`${org}/customers/merge`, write("cm.customer.merge", async (_orgId, body) => {
    mergeInput(body);
    return { body };
  }));
  app.get(`${org}/customers/merge-preview`, kit.read(async (readDb, orgId, c) => {
    const q = c.req.query();
    const overrideFields: Record<string, unknown> = {};
    for (const key of ["customerIdOfDefaultAddressToKeep", "customerIdOfEmailToKeep", "customerIdOfFirstNameToKeep", "customerIdOfLastNameToKeep", "customerIdOfPhoneNumberToKeep", "note"]) if (q[key] !== undefined) overrideFields[key] = q[key];
    if (q.tags !== undefined) overrideFields.tags = q.tags.split(",").map((t) => t.trim()).filter(Boolean);
    return previewMerge(readDb, orgId, mergeInput({ customerOneId: q.customerOneId, customerTwoId: q.customerTwoId, overrideFields }));
  }));
  app.get(`${org}/customer-merge-requests/:jobId`, kit.read((readDb, orgId, c) => mergeRequestStatus(readDb, orgId, c.req.param("jobId") ?? "")));

  // ---- timeline and staff comments ---------------------------------------------------------------------------------------------------------
  app.get(`${org}/customers/:customerId/timeline`, kit.read((readDb, orgId, c) => customerTimeline(readDb, orgId, param(c, "customerId"), timelinePaging(c.req.query()))));
  app.post(`${org}/customers/:customerId/comments`, write("cm.customer.comment_add", async (orgId, body, c) => {
    const customerId = await live(orgId, c, "cm.customer.comment_add");
    return { customerId, message: commentMessage(body.message) };
  }));

  // ---- store credit ------------------------------------------------------------------------------------------------------------------------
  app.get(`${org}/customers/:customerId/store-credit`, kit.read((readDb, orgId, c) => storeCreditOf(readDb, orgId, param(c, "customerId"))));
  for (const [path, action] of [["credit", "cm.customer.store_credit_credit"], ["debit", "cm.customer.store_credit_debit"]] as const) {
    app.post(`${org}/customers/:customerId/store-credit/${path}`, write(action, async (orgId, body, c) => {
      const customerId = await live(orgId, c, action);
      const input = await accountInput(db, orgId, customerId, path, body);
      if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500)) throw new WriteError(400, "reason must be text of up to 500 characters", [{ field: ["reason"], message: "reason must be text of up to 500 characters", code: "INVALID" }]);
      // Keep the currency a legacy caller omitted, even if the shop changes it before approval.
      return { customerId, currency: input.currency, amountMinor: input.amountMinor, body };
    }));
  }
}
