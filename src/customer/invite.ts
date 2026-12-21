// Account invitations (Shopify's customerSendAccountInviteEmail). A staff member asks for an invitation; the request is recorded in
// cm__customer_invites and the customer is INVITED. The email goes through the shop's email path: the outbox row `customer_invites/create` is
// composed and sent by src/email/deliver.ts to the customer's own address from the shop's sender. When no sender is configured the invitation is
// still recorded (`not_configured`) and no mail is queued, and the answer says so. Tests use the log transport or a recording one: nothing real.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { customerInvites, customers, outbox } from "../db/schema.ts";
import { UserError, object } from "../admin/input.ts";
import { gid } from "../format.ts";
import { accountState, customerPayload, queueCustomerEvent } from "./events.ts";

const MAX_SUBJECT = 200;
const MAX_MESSAGE = 5000;
/** EmailInput fields of Shopify that this engine does not take: an invitation goes to the customer's own address from the shop's sender. */
const NOT_SUPPORTED = ["to", "from", "bcc", "body"];

/** `{ email?: EmailInput }`: only subject and customMessage are taken. */
export function inviteInput(body: unknown): { subject: string | null; customMessage: string | null } {
  const input = object(body ?? {}, "body");
  if (input.email === undefined || input.email === null) return { subject: null, customMessage: null };
  const email = object(input.email, "email");
  const refused = NOT_SUPPORTED.find((k) => email[k] !== undefined && email[k] !== null);
  if (refused) throw new UserError(400, `email.${refused} is not supported: the invitation goes to the customer's own address from the shop's sender`, { field: ["email", refused], code: "INVALID" });
  const pick = (key: "subject" | "customMessage", max: number) => {
    const v = email[key];
    if (v === undefined || v === null || v === "") return null;
    if (typeof v !== "string" || v.length > max || v.includes("\0") || (key === "subject" && /[\r\n]/.test(v))) throw new UserError(400, `email.${key} must be text of up to ${max} characters${key === "subject" ? " on one line" : ""}`, { field: ["email", key], code: "INVALID" });
    return v.trim() || null;
  };
  return { subject: pick("subject", MAX_SUBJECT), customMessage: pick("customMessage", MAX_MESSAGE) };
}

export async function sendInviteIn(tx: Tx, orgId: string, customerId: string, input: ReturnType<typeof inviteInput>, requestId: string, emailReady: boolean, now: Date) {
  const [c] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  if (!c || c.redactedAt) throw new UserError(404, "Customer not found", { field: ["customerId"], code: "NOT_FOUND" });
  const before = accountState(c);
  // A replayed request finds its own row and writes nothing more.
  const [seen] = await tx.select().from(customerInvites).where(and(eq(customerInvites.orgId, orgId), eq(customerInvites.requestId, requestId)));
  if (seen) return { invite: { id: seen.id, emailStatus: seen.emailStatus, emailQueued: seen.emailStatus === "queued" }, customer: { id: c.id, version: c.version, state: before } };
  if (before === "ENABLED") throw new UserError(409, "The customer's account is already enabled", { field: ["customerId"], code: "INVALID" });
  const id = randomUUIDv7();
  const emailStatus = emailReady ? "queued" as const : "not_configured" as const;
  await tx.insert(customerInvites).values({ orgId, id, customerId, requestId, subject: input.subject, customMessage: input.customMessage, emailStatus, createdAt: now });
  const [row] = await tx.update(customers).set({ accountInvitedAt: now, updatedAt: now, version: sql`${customers.version} + 1` }).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).returning();
  if (before !== "INVITED") await queueCustomerEvent(tx, orgId, "customers/update", customerPayload(row));
  if (emailReady) await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "customer_invites/create", payload: { invite_id: id, customer_id: Number(c.legacyId), admin_graphql_api_id: gid("Customer", c.legacyId) } });
  return { invite: { id, emailStatus, emailQueued: emailReady }, customer: { id: row.id, version: row.version, state: accountState(row) } };
}
