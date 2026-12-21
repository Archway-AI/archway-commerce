// Admin routes of customer accounts, under /admin/v1/orgs/:orgId. Each write is one governed action (src/governance/actions.ts): the route's
// planner checks the request and names the action, and the executor in executors.ts runs it in one transaction. Every refusal is a JSON
// `{error}` with the status that says whose fault it is.
import type { Hono } from "hono";
import { and, asc, eq } from "drizzle-orm";
import type { AdminKit } from "../admin/kit.ts";
import { WriteError } from "../admin/input.ts";
import { customerAccountClients, customers } from "../db/schema.ts";
import { parseRedirectUris, planClient } from "./clients.ts";
import type { ConsentSource } from "./consent.ts";
import { checkRedaction } from "./privacy.ts";

/** Where an operator may say a decision was taken: not "account", which is the shopper deciding for themselves. */
export const ADMIN_SOURCES: readonly ConsentSource[] = ["admin", "import", "checkout", "storefront_form"];

const text = (value: unknown, field: string, max = 500): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) throw new WriteError(400, `${field} must be text of 1 to ${max} characters`);
  return value.trim();
};

export function registerCustomerAdminRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, id: param } = kit;
  const actor = (input: Record<string, unknown>) => ({ by: text(input.by, "by", 200), reason: input.reason === undefined ? null : text(input.reason, "reason") });
  const customerOf = async (orgId: string, id: string) => {
    const [customer] = await db.select({ redactedAt: customers.redactedAt }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, id)));
    if (!customer) throw new WriteError(404, "customer not found");
    return customer;
  };

  app.post(`${org}/customers/:customerId/privacy/data-request`, write("cm.customers.data_request", async (orgId, body, c) => {
    const id = param(c, "customerId");
    const who = actor(body);
    if ((await customerOf(orgId, id)).redactedAt) throw new WriteError(409, "this customer was redacted; nothing personal is held");
    return { customerId: id, ...who };
  }));

  // Refused (409) while an order of theirs still has to be shipped, unless `force`; the executor checks again inside its transaction.
  app.post(`${org}/customers/:customerId/privacy/redact`, write("cm.customers.redact", async (orgId, body, c) => {
    const id = param(c, "customerId");
    const who = actor(body);
    const force = body.force === true;
    await checkRedaction(db, orgId, id, force);
    return { customerId: id, ...who, force };
  }));

  app.post(`${org}/customers/:customerId/marketing-consent`, write("cm.customers.record_marketing_consent", async (orgId, body, c) => {
    const id = param(c, "customerId");
    if (body.state !== "subscribed" && body.state !== "unsubscribed") throw new WriteError(400, "state must be subscribed or unsubscribed");
    const source = body.source === undefined ? "admin" : body.source;
    if (typeof source !== "string" || !ADMIN_SOURCES.includes(source as ConsentSource)) throw new WriteError(400, "source must be admin, import, checkout or storefront_form");
    if ((await customerOf(orgId, id)).redactedAt) throw new WriteError(404, "customer not found");
    return { customerId: id, state: body.state, source };
  }));

  // The storefronts registered to sign customers in (Settings > Customer accounts). Never the secret, not even its hash: only whether the client has one.
  app.get(`${org}/customer-account/clients`, kit.read(async (_db, orgId) => ({
    clients: (await db.select({ clientId: customerAccountClients.clientId, redirectUris: customerAccountClients.redirectUris, scopes: customerAccountClients.scopes, secret: customerAccountClients.clientSecretSha256, createdAt: customerAccountClients.createdAt })
      .from(customerAccountClients).where(eq(customerAccountClients.orgId, orgId)).orderBy(asc(customerAccountClients.createdAt), asc(customerAccountClients.clientId)))
      .map(({ secret, scopes, ...c }) => ({ ...c, scopes: scopes.split(" "), public: secret === null })),
  })));

  // A secret the caller chose is kept only as its hash in the stored request; one the server generates is shown once, to the caller.
  app.post(`${org}/customer-account/clients`, write("cm.customer_account.register_client", async (_orgId, body) => ({ plan: planClient({ ...body, redirectUris: body.redirectUris }) })));
  app.patch(`${org}/customer-account/clients/:clientId`, write("cm.customer_account.update_client", async (_orgId, body, c) => ({ clientId: text(c.req.param("clientId"), "clientId", 64), redirectUris: parseRedirectUris(body.redirectUris) })));
}
