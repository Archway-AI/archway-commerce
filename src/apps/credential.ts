// An app's access token as a credential: the actor governance sees, and the scopes the guard checks.
import type { Credential } from "../governance/auth.ts";
import type { Actor } from "../governance/port.ts";
import type { AppGrant } from "./store.ts";

/**
 * The app is an agent. Its id is the installation's, so the ledger names it and a second install is a new actor. It acts for one person: the signed-in
 * person for an online token, the person who installed it for an offline one. Personal data of customers is readable when the app holds read_customers
 * (Shopify's protected customer data is a review step outside the scope; here the scope is the gate).
 */
export function appCredential(grant: AppGrant): Credential {
  const onBehalfOf = grant.user?.keyId ?? grant.installedByKey ?? undefined;
  const actor: Actor = {
    kind: "agent", id: grant.installationId, display: grant.title, role: "agent", orgId: grant.orgId,
    ...(onBehalfOf ? { onBehalfOf } : {}),
    // The person it acts for may not approve what the app asks for, so the actor names that person's principal, whichever key they used.
    ...((grant.user?.principalId ?? grant.installerPrincipalId) ? { principalId: (grant.user?.principalId ?? grant.installerPrincipalId)! } : {}),
    app: { appId: grant.appId, installationId: grant.installationId, title: grant.title, clientId: grant.clientId, ...(grant.user ? { userKeyId: grant.user.keyId } : {}) },
  };
  return { actor, sharedToken: false, scopes: grant.scopes.has("read_customers") ? ["customer_pii"] : [], app: grant };
}
