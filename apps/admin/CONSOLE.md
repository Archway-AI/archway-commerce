# Optional Console sign-in

Admin accepts standalone staff keys by default. Browser sign-in needs both Admin and the engine to opt in. Set the following values on the Admin server only.

| Setting | Value |
| --- | --- |
| `CONSOLE_OIDC_ENABLED` | Set to `true` to enable Console sign-in. |
| `CONSOLE_OIDC_ISSUER` | Console origin without a trailing slash. |
| `CONSOLE_OIDC_AUDIENCE` | The registered Commerce resource. |
| `CONSOLE_OIDC_JWKS_URL` | Optional key set URL on the issuer origin. Defaults to `/.well-known/jwks.json`. |
| `CONSOLE_OIDC_STORE_BINDINGS_JSON` | Optional for browser sign-in, required for direct bearer routes. A static allowlist of Console pairs, for example `[{"orgId":"org_1","storeId":"store_1"}]`. See [Store bindings](#store-bindings) for its three states. |
| `CONSOLE_OIDC_CLIENT_ID` | Registered OAuth client ID. |
| `CONSOLE_OIDC_CLIENT_SECRET` | Optional. Only for a client that Console gave a secret; leave it out for a public PKCE client. |
| `CONSOLE_OIDC_REDIRECT_URI` | Register the exact public Admin URL ending in `/api/auth/console/callback`. |
| `CONSOLE_SWITCHER_URL` | Optional canonical URL to the store picker, without a query or fragment. For Console sessions, this overrides the default store picker at the configured issuer’s `/stores?app=commerce-admin`. |
| `COMMERCE_ENGINE_URL` | The trusted Commerce engine origin. |
| `ADMIN_SESSION_SECRET` | A private random session secret shared by all Admin instances. |

Use HTTPS. The issuer, callback and switcher allow HTTP only on loopback outside production. An existing bearer-only installation can omit all three OAuth client settings, including the redirect URI.

## The shared menu

For a Console session, choose **Account → Switch store in Console**. Console lists the stores available to the account. Standalone keys apply to one store. Owners can open **General settings** and anyone using a key can sign out before entering a different key.

A person who signs in through Console sees their current organization, their other apps, and links back to Console in the menu. The browser asks Admin's own `/api/console/frame`, and Admin asks Console with the access token of that sign-in.

- The token is kept in a sealed, HttpOnly cookie that only `/api/console` receives. It names its Admin session, and it ends with that session, at sign-out, and after an hour at most.
- Admin asks for the scope `profile`. Console does not answer a token that was asked for with `openid`.
- When Console is slow or down, every page works and the menu says that the organization is unavailable. A person with a staff key sees no Console menu.
- Nothing in Console's answer decides what a person may do in Commerce.

On the engine, enable `ARCHWAY_CONSOLE_OIDC_ENABLED` and configure the same issuer and audience.

## Store bindings

Admin always checks the token's signature, issuer, audience, expiry, `actor_kind`, `org_role` and `store_id`. Then it posts the token to the engine's `POST /admin/v1/session/console-exchange`. The engine decides which shop the Console pair opens, and refuses an unbound pair with 403.

The engine reads its bindings from the database first, in `base.cm__console_bindings`. Console provisioning writes them with `POST /admin/v1/platform/shops/:orgId/console-binding` and the platform credential. A binding in the database decides alone. A revoked binding is refused.

The engine consults its static `ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON`, with the fields `consoleOrgId`, `consoleStoreId` and `shopOrgId`, only when both of these hold:

- The database has never bound the Console pair.
- The target shop has no binding history in the database, active or revoked.

So once a shop has any database binding, the static list no longer signs in to it, through any pair.

`CONSOLE_OIDC_STORE_BINDINGS_JSON` on Admin has three states:

| State | Browser sign-in | Direct bearer routes (`consoleRoutePrincipal`) |
| --- | --- | --- |
| Unset or blank | Admin checks the token's claims locally. The engine's `POST /admin/v1/session/console-exchange` decides the store binding from `base.cm__console_bindings`. | Answer 503. |
| A valid, non-empty JSON array of pairs | Admin refuses any pair outside the list before it contacts the engine. The engine then decides as well. | Admin refuses any pair outside the list. |
| Invalid JSON, not an array, the empty array `[]`, or an invalid pair | The Node server fails at startup with `ConsoleOidcConfigError` (`instrumentation.ts`). The sign-in route handlers answer 503. | Startup fails the same way. The guard throws `ConsoleOidcConfigError` and never returns an identity. |

A new database binding works at once, with no restart of Admin or the engine, only when Admin omits its static allowlist. When the allowlist is set, each new store must also be added to it and Admin restarted.

Choose **Sign in with Console** on the sign-in page or open `/api/auth/console/start`. A link can include a URL-encoded relative Admin path in `returnTo`. An Admin page opened with `store_id=<uuid>`, as Console's links do, starts this sign-in by itself unless the session is already for that store. Either way the store then leaves the address, so a reload or the Back button does not sign in again. The sign-in names the store to Console and refuses a token for any other; a refusal clears the earlier Admin browser session so navigation cannot reopen the previous store, while transient errors (`expired`, `unavailable`, `rate_limited`) keep it. Failed browser callbacks clear the sign-in transaction and redirect to `/sign-in` with a recovery action (including a direct link to Console's store picker when the organization has no single active store). Start a new sign-in if the ten-minute transaction expires.
