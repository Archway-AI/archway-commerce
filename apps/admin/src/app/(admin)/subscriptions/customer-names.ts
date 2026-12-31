import { customerName, type CustomerNameParts } from "../../../lib/customer-depth-helpers.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { SessionData } from "../../../lib/session.ts";

type Customer = CustomerNameParts & { id: string; redacted?: boolean };

/** Only request customers on this page. The customer read applies the viewer's own access. */
export async function subscriptionCustomerNames(session: SessionData, ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  const names = new Map<string, string>();
  if (!unique.length) return names;
  const query = new URLSearchParams({ ids: unique.join(","), limit: String(unique.length) });
  const result = await engineOrgFetch<{ customers: Customer[] }>(session, `/customers?${query}`);
  if (result.ok) {
    for (const customer of result.data.customers) {
      if (customer.redacted || !unique.includes(customer.id)) continue;
      if (customer.firstName || customer.lastName) names.set(customer.id, customerName(customer));
    }
  }
  return names;
}
