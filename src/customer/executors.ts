// What each customer-account action does when governance lets it run (src/governance/executors.ts hands this file the same one-transaction write
// wrapper the catalog executors use). Each executor reads its plain-JSON parameters and validates them again with the parsers the planners in
// admin.ts used, so a stored request cannot carry what the route would have refused.
//
// Two answers carry something that must not stay in the ledger: a new client's secret and the data held about a person. Their executors keep
// the part that is safe to store in `body` and hand the rest to the one caller who ran the action as `once` (governance/run.ts).
import type { Executors } from "../governance/run.ts";
import type { Params } from "../governance/port.ts";
import type { Write } from "../content/executors.ts";
import { checkedPlan, createClient, parseRedirectUris, updateClientRedirects } from "./clients.ts";
import { recordConsentIn } from "./consent.ts";
import { consentInput } from "./sms-consent.ts";
import type { ConsentSource, ConsentState } from "./consent.ts";
import { redactCustomer, requestData } from "./privacy.ts";
import { WriteError } from "../admin/input.ts";
import type { EmailDeps } from "../email/config.ts";
import { customerDepthExecutors } from "./depth-executors.ts";

const text = (p: Params, name: string) => p[name] as string;
const actorOf = (p: Params) => ({ by: text(p, "by"), reason: (p.reason ?? null) as string | null });

export function customerExecutors(write: Write, email?: EmailDeps): Executors {
  const executors: Executors = {
    ...customerDepthExecutors(write, email),
    "cm.customers.data_request": write(200,
      (tx, org, p) => requestData(tx, org, text(p, "customerId"), actorOf(p), new Date()),
      ({ requestId, ...held }) => ({ body: { requestId }, once: held })),

    "cm.customers.redact": write(200, (tx, org, p) => redactCustomer(tx, org, text(p, "customerId"), actorOf(p), p.force === true, new Date())),

    "cm.customers.record_marketing_consent": write(200, async (tx, org, p) => {
      const now = new Date();
      const details = p.graphqlDigest ? {
        decision: consentInput((p.body as Params).emailMarketingConsent, "email", now),
        expectedVersion: p.expectedVersion as number, sourceLocationId: p.sourceLocationId as string | null,
      } : undefined;
      const state = (details?.decision.state.toLowerCase() ?? p.state) as ConsentState | "pending";
      const updated = await recordConsentIn(tx, org, text(p, "customerId"), state, p.source as ConsentSource, now, details);
      if (!updated) throw new WriteError(404, "customer not found");
      return { acceptsMarketing: updated.acceptsMarketing, source: updated.marketingConsentSource, at: updated.marketingConsentAt?.toISOString() ?? null };
    }),

    // A secret the server generated is shown to the caller once and never stored; the stored request holds only the client's id and addresses.
    "cm.customer_account.register_client": write(201,
      (tx, org, p) => createClient(tx, org, checkedPlan(p.plan)),
      ({ clientSecret, ...body }) => ({ body, once: { clientSecret } })),

    "cm.customer_account.update_client": write(200, async (tx, org, p) => ({
      redirectUris: await updateClientRedirects(tx, org, text(p, "clientId"), parseRedirectUris(p.redirectUris)),
    })),
  };
  return executors;
}
