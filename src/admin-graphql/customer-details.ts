// Address and exemption changes use the same governed, customer-locking writers as the admin REST API.
import { and, eq, isNull } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { validateAddress } from "../customer/addresses.ts";
import type { AddressRow } from "../customer/addresses.ts";
import { refuseWith } from "../customer/depth-executors.ts";
import { addressInput } from "../customer/depth-input.ts";
import { parseExemptions } from "../customer/tax-exemptions.ts";
import { customerAddresses, customers } from "../db/schema.ts";
import { gid } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { checkInputSize } from "./paging.ts";
import { addressRowNode, customerNode, findCustomerByGid } from "./queries.ts";

type Action = "cm.customer.address_create" | "cm.customer.address_update" | "cm.customer.address_delete"
  | "cm.customer.address_set_default" | "cm.customer.tax_exemptions_add" | "cm.customer.tax_exemptions_remove"
  | "cm.customer.update";

type Args = {
  customerId: string;
  addressId?: string;
  address?: Record<string, string | null>;
  setAsDefault?: boolean | null;
  taxExemptions?: string[];
};

/** An address is always looked up within the live customer, even when reading a replayed mutation. */
async function findAddress(ctx: AdminGraphqlCtx, customerId: string, rawId: string) {
  const id = parseTypedGid(rawId, "MailingAddress");
  if (!id) return null;
  const target = id.kind === "legacy" ? eq(customerAddresses.legacyId, id.legacyId) : eq(customerAddresses.id, id.id);
  const [row] = await ctx.db.select({ address: customerAddresses }).from(customerAddresses)
    .innerJoin(customers, and(eq(customers.orgId, customerAddresses.orgId), eq(customers.id, customerAddresses.customerId)))
    .where(and(eq(customerAddresses.orgId, ctx.orgId), eq(customerAddresses.customerId, customerId), isNull(customers.redactedAt), target));
  return row?.address ?? null;
}

function validatedBody(args: Args, current: AddressRow | null) {
  const body = { address: args.address, ...(args.setAsDefault != null ? { setAsDefault: args.setAsDefault } : {}) };
  const { address } = addressInput(body);
  if (current && !Object.keys(address).length && !args.setAsDefault) {
    throw new UserError(400, "Supply an address field or setAsDefault.", { field: "address" });
  }
  // A patch validates against the existing row. The executor validates again after locking the customer.
  const errors = validateAddress({
    firstName: current?.firstName ?? null, lastName: current?.lastName ?? null, company: current?.company ?? null,
    address1: current?.address1 ?? null, address2: current?.address2 ?? null, city: current?.city ?? null,
    countryCode: current?.countryCode ?? null, zoneCode: current?.zoneCode ?? null, zip: current?.zip ?? null,
    phoneNumber: current?.phone ?? null, ...address,
  });
  if (errors.length) refuseWith(errors);
  return body;
}

async function prepare(ctx: AdminGraphqlCtx, action: Action, args: Args): Promise<Params> {
  const customer = await findCustomerByGid(ctx, args.customerId);
  if (!customer || customer.redactedAt) throw new UserError(404, "Customer not found.", { field: "customerId" });
  const customerId = customer.id;
  if (args.taxExemptions !== undefined) {
    checkInputSize("taxExemptions", args.taxExemptions.length);
    const body = { taxExemptions: parseExemptions(args.taxExemptions) };
    // Replace the entire list in a single version-checked update.
    return action === "cm.customer.update" ? { id: customerId, expectedVersion: customer.version, body } : { customerId, body };
  }
  const current = args.addressId === undefined ? null : await findAddress(ctx, customerId, args.addressId);
  if (args.addressId !== undefined && !current) {
    throw new UserError(404, "Address not found for this customer.", { field: "addressId" });
  }
  return {
    customerId,
    ...(current ? { addressId: current.id } : {}),
    ...(args.address !== undefined ? { body: validatedBody(args, current) } : {}),
  };
}

// Native address errors use CustomerAddressInput names. These fields belong to MailingAddressInput here.
function publicErrors(errors: GenericUserError[]) {
  return errors.map(({ field, message }) => ({
    field: field?.map(part => part === "zoneCode" ? "provinceCode" : part === "phoneNumber" ? "phone" : part) ?? null,
    message,
  }));
}

function mutation(action: Action, resultKey: "address" | "deletedAddressId" | "customer") {
  return async (_parent: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const field = args.taxExemptions !== undefined ? ["taxExemptions"] : args.address !== undefined ? ["address"] : ["addressId"];
    const failed = (errors: GenericUserError[]) => ({ [resultKey]: null, userErrors: publicErrors(errors) });
    try {
      if (!ctx.canReadPii) throw new UserError(403, "Customer data access is required.", { field: "customerId" });
      // The original customer/address IDs can disappear after deletion, erasure or a merge.
      const graphqlDigest = paramsDigest(args);
      const prior = await findPriorGovRequest(ctx, action);
      const params: Params = prior?.graphqlDigest === graphqlDigest ? prior : { graphqlDigest, ...await prepare(ctx, action, args) };
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return failed(ran.userErrors);
      const customerId = (params.customerId ?? params.id) as string;
      ctx.memo.delete(`customer-addresses:${customerId}`);
      if (resultKey === "deletedAddressId") {
        const result = shownBody(ran.result) as { deletedLegacyResourceId: string };
        return { deletedAddressId: gid("MailingAddress", result.deletedLegacyResourceId), userErrors: [] };
      }
      // Never return the address snapshot from a governance receipt. A later privacy request can remove it.
      if (resultKey === "address") {
        const result = shownBody(ran.result) as { address: { id: string } };
        const row = await findAddress(ctx, customerId, gid("MailingAddress", result.address.id));
        return { address: row ? addressRowNode(row) : null, userErrors: [] };
      }
      const customer = await findCustomerByGid(ctx, gid("Customer", customerId));
      return { customer: customer && !customer.redactedAt ? customerNode(ctx, customer) : null, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, field);
      if (!errors) throw error;
      return failed(errors);
    }
  };
}

export const customerDetailMutationResolvers = {
  customerAddressCreate: mutation("cm.customer.address_create", "address"),
  customerAddressUpdate: mutation("cm.customer.address_update", "address"),
  customerAddressDelete: mutation("cm.customer.address_delete", "deletedAddressId"),
  customerUpdateDefaultAddress: mutation("cm.customer.address_set_default", "customer"),
  customerAddTaxExemptions: mutation("cm.customer.tax_exemptions_add", "customer"),
  customerRemoveTaxExemptions: mutation("cm.customer.tax_exemptions_remove", "customer"),
  customerReplaceTaxExemptions: mutation("cm.customer.update", "customer"),
};
