import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { fieldPath, userError, WriteError } from "../admin/input.ts";
import { accountMetafieldInput, deleteMetafields, metafieldDigest, normalizedDefinitionValue, setMetafields } from "../content/data.ts";
import { regexBudget } from "../content/validations.ts";
import { isReferenceType, jsonValue } from "../content/values.ts";
import { withTx } from "../db/client.ts";
import { customers, metafieldDefinitions as d, metafields as m } from "../db/schema.ts";
import { gid, inboundGid, iso, parseGid } from "../format.ts";
import type { AccountCtx } from "./account.ts";

type Identifier = { namespace: string; key: string };
type AccountInput = Identifier & { ownerId: string; value?: string; type?: string | null; compareDigest?: string | null };
type AccountMetafield = Identifier & { id: string; legacyId: number | bigint; value: string; type: string; createdAt: string | Date; updatedAt: string | Date };

function node(orgId: string, row: AccountMetafield) {
  return {
    __typename: "Metafield", id: gid("Metafield", row.legacyId), namespace: row.namespace, key: row.key,
    type: row.type, value: row.value, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
    compareDigest: () => metafieldDigest(orgId, row), jsonValue: () => jsonValue(row.type, row.value),
  };
}

const nameOf = ({ namespace, key }: Identifier) => JSON.stringify([namespace, key]);

async function read(ctx: AccountCtx, identifiers: Identifier[]) {
  const { orgId, customerId } = ctx.principal;
  const requested = identifiers.filter(({ namespace, key }) =>
    /^[A-Za-z0-9_-]{2,64}$/.test(namespace) && /^[A-Za-z0-9_-]{2,64}$/.test(key) && !namespace.startsWith("app--"));
  if (!requested.length) return identifiers.map(() => null);
  // Access and value come from a single snapshot. A dropped definition immediately hides retained values.
  const rows = await ctx.db.select({ field: m, definition: d }).from(m)
    .innerJoin(d, and(eq(d.orgId, m.orgId), eq(d.ownerType, m.ownerType), eq(d.namespace, m.namespace), eq(d.key, m.key), eq(d.type, m.type)))
    .innerJoin(customers, and(eq(customers.orgId, m.orgId), eq(customers.id, m.ownerId), isNull(customers.redactedAt)))
    .where(and(eq(m.orgId, orgId), eq(m.ownerType, "CUSTOMER"), eq(m.ownerId, customerId),
      isNull(d.appId), inArray(d.customerAccountAccess, ["READ", "READ_WRITE"]),
      or(...requested.map(({ namespace, key }) => and(eq(m.namespace, namespace), eq(m.key, key))))));
  const budget = regexBudget();
  const byName = new Map<string, ReturnType<typeof node>>();
  for (const { field, definition } of rows) {
    if (isReferenceType(field.type) || normalizedDefinitionValue(definition, field.value, budget) === null) continue;
    byName.set(nameOf(field), node(orgId, field));
  }
  return identifiers.map((id) => byName.get(nameOf(id)) ?? null);
}

export function customerMetafieldFields(ctx: AccountCtx) {
  return {
    metafield: async (id: Identifier) => (await read(ctx, [id]))[0],
    metafields: ({ identifiers }: { identifiers: Identifier[] }) => read(ctx, identifiers),
  };
}

const setCodes = new Set(["APP_NOT_AUTHORIZED", "BLANK", "DISALLOWED_OWNER_TYPE", "INCLUSION", "INVALID", "INVALID_COMPARE_DIGEST",
  "INVALID_TYPE", "INVALID_VALUE", "LESS_THAN_OR_EQUAL_TO", "PRESENT", "STALE_OBJECT", "TAKEN", "TOO_LONG", "TOO_SHORT"]);
const deleteCodes = new Set(["BLANK", "DISALLOWED_OWNER_TYPE", "INVALID", "METAFIELD_DELETE_FAILED", "NOT_FOUND"]);

export async function changeAccountMetafields(ctx: AccountCtx, operation: "set" | "delete", fields: AccountInput[]) {
  const { orgId, customerId } = ctx.principal;
  try {
    if (!fields.length || fields.length > 25) throw userError(400, ["metafields"], "Supply 1 to 25 metafields.", fields.length ? "INVALID" : "BLANK");
    return await withTx(ctx.db, async (tx) => {
      const [customer] = await tx.select({ legacyId: customers.legacyId }).from(customers)
        .where(and(eq(customers.orgId, orgId), eq(customers.id, customerId), isNull(customers.redactedAt))).for("update");
      if (!customer) throw userError(403, ["metafields"], "Customer unavailable.", "INVALID");
      const ownerId = gid("Customer", customer.legacyId);
      const inputs = fields.map((field, i) => {
        const owner = parseGid(field.ownerId);
        if (owner && owner.type !== "Customer") throw userError(400, ["metafields", i, "ownerId"], "Only customer metafields are supported.", "DISALLOWED_OWNER_TYPE");
        if (inboundGid(field.ownerId) !== ownerId) throw userError(400, ["metafields", i, "ownerId"], "Expected the signed-in customer.", "INVALID");
        return accountMetafieldInput(customerId, field, i);
      });
      if (operation === "set") {
        const result = await setMetafields(tx, orgId, inputs, { customerId });
        return { metafields: result.metafields.map((field) => node(orgId, field)), userErrors: [] };
      }
      const result = await deleteMetafields(tx, orgId, inputs, { customerId });
      const deleted = new Set(result.deleted.map(nameOf));
      const deletedMetafields = inputs.map(({ namespace, key }) => deleted.delete(nameOf({ namespace, key })) ? { namespace, key, ownerId } : null);
      return { deletedMetafields, userErrors: [] };
    }, { orgId });
  } catch (error) {
    if (!(error instanceof WriteError) || error.status >= 500) throw error;
    const path = /^metafields\[\d+\](?:\.\w+)?/.exec(error.message);
    const userErrors = error.userErrors ?? [{ field: path ? fieldPath(path[0]) : ["metafields"], message: error.message, code: "INVALID" }];
    const codes = operation === "set" ? setCodes : deleteCodes;
    return { userErrors: userErrors.map(({ field, message, code }) => ({
      message, field, elementIndex: field?.[1] && /^\d+$/.test(field[1]) ? Number(field[1]) : null,
      code: codes.has(code) ? code : operation === "delete" ? "METAFIELD_DELETE_FAILED" : "INVALID",
    })) };
  }
}
