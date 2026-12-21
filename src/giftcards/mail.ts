// Bind the encrypted bearer code to the issuing shop and recipient. The key
// comes from the same deployment secret as order status links, with a separate domain.
import { inboundGid } from "../format.ts";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Queryable } from "../db/client.ts";
import { customers } from "../db/schema.ts";

function mailKey(secret?: string) {
  if (!secret || secret.length < 32) throw new UserError(409, "Configure the customer secret before emailing a gift card");
  return createHmac("sha256", secret).update("archway/gift-card-email/v1").digest();
}

export function sealGiftCode(code: string, context: string, secret?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mailKey(secret), iv);
  cipher.setAAD(Buffer.from(context));
  const sealed = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
}

export function openGiftCode(envelope: string, context: string, secret?: string): string {
  const bytes = Buffer.from(envelope, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", mailKey(secret), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  cipher.setAAD(Buffer.from(context));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
}

export async function giftRecipient(db: Queryable, orgId: string, ref: unknown) {
  const id = typeof ref === "string" ? inboundGid(ref) : "";
  const legacy = /^(?:gid:\/\/shopify\/Customer\/)?([0-9]{1,18})$/.exec(id);
  if (!legacy && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    throw new UserError(400, "Expected a customer ID", { field: "recipientAttributes.id" });
  const [customer] = await db.select({ id: customers.id, email: customers.email, redactedAt: customers.redactedAt }).from(customers)
    .where(and(eq(customers.orgId, orgId), legacy ? eq(customers.legacyId, BigInt(legacy[1])) : eq(customers.id, id)));
  if (!customer || customer.redactedAt) throw new UserError(404, "Recipient customer not found", { field: "recipientAttributes.id" });
  return customer;
}
