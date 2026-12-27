// What each customer-depth action does when governance lets it run: addresses, SMS consent, tax exemptions, invites, merges, comments and store
// credit. Same shape as executors.ts: one transaction (the `write` wrapper), parameters read again with the parsers the planners used.
import { and, eq } from "drizzle-orm";
import { UserError as RefusalError, WriteError } from "../admin/input.ts";
import type { Executors } from "../governance/run.ts";
import type { Params } from "../governance/port.ts";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { customerAddresses } from "../db/schema.ts";
import { addressView, createAddressIn, deleteAddressIn, updateAddressIn } from "./addresses.ts";
import type { AddressResult, UserError } from "./addresses.ts";
import { addressInput } from "./depth-input.ts";
import { requireReady } from "../email/config.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { inviteInput, sendInviteIn } from "./invite.ts";
import { mergeIn, mergeInput } from "./merge.ts";
import { postEntryIn } from "./store-credit.ts";
import { addCommentIn, commentMessage } from "./timeline.ts";
import { addExemptions, parseExemptions, removeExemptions } from "./tax-exemptions.ts";
import { smsConsentInput, recordSmsConsentIn, smsConsentView } from "./sms-consent.ts";
import type { ConsentSource } from "./consent.ts";

const text = (p: Params, name: string) => p[name] as string;

/** An address result that has errors becomes the refusal Shopify's userErrors describe. */
export function refuseWith(errors: UserError[]): never {
  const first = errors[0];
  const status = first.code === "ADDRESS_ID_DOES_NOT_EXIST" || first.message === "Customer does not exist" ? 404 : /ALREADY_EXISTS|NOT_ALLOWED/.test(first.code) ? 409 : 400;
  throw new WriteError(status, first.message, errors.map((e) => ({ field: e.field, message: e.message, code: e.code })));
}
const must = (r: AddressResult): AddressResult => (r.errors.length ? refuseWith(r.errors) : r);

/** The address row a request names (by Archway's id), in this customer, in this shop. */
async function addressOf(tx: Tx, orgId: string, customerId: string, id: string) {
  const [row] = await tx.select({ legacyId: customerAddresses.legacyId }).from(customerAddresses)
    .where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId), eq(customerAddresses.id, id)));
  if (!row) throw new RefusalError(404, "Address does not exist", { field: ["addressId"], code: "ADDRESS_ID_DOES_NOT_EXIST" });
  return row.legacyId;
}

export function customerDepthExecutors(write: Write, email?: EmailDeps): Executors {
  const emailReady = (() => { if (!email) return false; try { requireReady(email); return true; } catch { return false; } })();
  const invite = write(200, (tx, org, p, requestId) => sendInviteIn(tx, org, text(p, "customerId"), inviteInput(p.body), requestId, emailReady, new Date()));
  return {
    "cm.customer.comment_add": (ctx, params) => write(201, (tx, org, p, requestId) => addCommentIn(tx, org, text(p, "customerId"), commentMessage(p.message), ctx.requester.display, requestId, new Date()))(ctx, params),
    "cm.customer.store_credit_credit": write(200, (tx, org, p, requestId) =>
      postEntryIn(tx, org, text(p, "customerId"), "credit", p.body, requestId, text(p, "currency"))),
    "cm.customer.store_credit_debit": write(200, (tx, org, p, requestId) =>
      postEntryIn(tx, org, text(p, "customerId"), "debit", p.body, requestId, text(p, "currency"))),
    "cm.customer.merge": write(200, (tx, org, p, requestId) => mergeIn(tx, org, mergeInput(p.body), requestId, new Date())),
    "cm.customer.send_invite": async (ctx, p) => {
      const result = await invite(ctx, p);
      if (emailReady && email) deliverEmailsInBackground(ctx.db, email);
      return result;
    },
    "cm.customer.sms_consent_update": write(200, async (tx, org, p) => {
      const body = p.body as Record<string, unknown>;
      const now = new Date();
      const target = p.graphqlDigest ? { expectedVersion: p.expectedVersion as number, sourceLocationId: p.sourceLocationId as string | null } : undefined;
      const r = await recordSmsConsentIn(tx, org, text(p, "customerId"), smsConsentInput(body.smsMarketingConsent, now), (body.source ?? "admin") as ConsentSource, now, target);
      return { customer: { id: r.customer.id, version: r.customer.version, smsMarketingConsent: smsConsentView(r.customer) } };
    }),
    "cm.customer.tax_exemptions_add": write(200, async (tx, org, p) => ({
      customer: await addExemptions(tx, org, text(p, "customerId"), parseExemptions((p.body as Record<string, unknown>).taxExemptions), new Date()),
    })),
    "cm.customer.tax_exemptions_remove": write(200, async (tx, org, p) => ({
      customer: await removeExemptions(tx, org, text(p, "customerId"), parseExemptions((p.body as Record<string, unknown>).taxExemptions), new Date()),
    })),
    "cm.customer.address_create": write(201, async (tx, org, p) => {
      const { address, setAsDefault } = addressInput(p.body);
      const r = must(await createAddressIn(tx, org, text(p, "customerId"), address, setAsDefault, new Date()));
      return { address: addressView(r.address!) };
    }),
    "cm.customer.address_update": write(200, async (tx, org, p) => {
      const customerId = text(p, "customerId");
      const { address, setAsDefault } = addressInput(p.body);
      const r = must(await updateAddressIn(tx, org, customerId, await addressOf(tx, org, customerId, text(p, "addressId")), address, setAsDefault ? true : null, new Date()));
      return { address: addressView(r.address!) };
    }),
    "cm.customer.address_delete": write(200, async (tx, org, p) => {
      const customerId = text(p, "customerId");
      const r = must(await deleteAddressIn(tx, org, customerId, await addressOf(tx, org, customerId, text(p, "addressId")), new Date()));
      return { deletedAddressId: text(p, "addressId"), deletedLegacyResourceId: String(r.deletedId) };
    }),
    "cm.customer.address_set_default": write(200, async (tx, org, p) => {
      const customerId = text(p, "customerId");
      const r = must(await updateAddressIn(tx, org, customerId, await addressOf(tx, org, customerId, text(p, "addressId")), null, true, new Date()));
      return { address: addressView(r.address!) };
    }),
  };
}
