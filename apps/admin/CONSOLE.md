# Optional Console sign-in

Admin accepts standalone staff keys by default. Browser sign-in needs both Admin and the engine to opt in. Set the following values on the Admin server only.

| Setting | Value |
| --- | --- |
| `CONSOLE_OIDC_ENABLED` | Set to `true` to enable Console sign-in. |
| `CONSOLE_OIDC_ISSUER` | Console origin without a trailing slash. |
| `CONSOLE_OIDC_AUDIENCE` | The registered Commerce resource. |
| `CONSOLE_OIDC_JWKS_URL` | Optional key set URL on the issuer origin. Defaults to `/.well-known/jwks.json`. |
| `CONSOLE_OIDC_STORE_BINDINGS_JSON` | Optional static allowlist of Console pairs, for example `[{"orgId":"org_1","storeId":"store_1"}]`. Leave it unset to let the engine decide. A value that is set must be a non-empty JSON array of valid pairs. Otherwise Console sign-in fails closed with 503. |
| `CONSOLE_OIDC_CLIENT_ID` | Registered OAuth client ID. |
| `CONSOLE_OIDC_CLIENT_SECRET` | OAuth client secret for server-side authentication. |
| `CONSOLE_OIDC_REDIRECT_URI` | Register the exact public Admin URL ending in `/api/auth/console/callback`. |
| `CONSOLE_SWITCHER_URL` | Optional canonical URL to the store picker, without a query or fragment. Only Console sessions see this link. |
| `COMMERCE_ENGINE_URL` | The trusted Commerce engine origin. |
| `ADMIN_SESSION_SECRET` | A private random session secret shared by all Admin instances. |

Use HTTPS. The issuer, callback and switcher allow HTTP only on loopback outside production. An existing bearer-only installation can omit all three OAuth client settings, including the redirect URI.

On the engine, enable `ARCHWAY_CONSOLE_OIDC_ENABLED` and configure the same issuer and audience.

## Store bindings

Admin always checks the token's signature, issuer, audience, expiry, `actor_kind`, `org_role` and `store_id`. Then it posts the token to the engine's `POST /admin/v1/session/console-exchange`. The engine decides which shop the Console pair opens, and refuses an unbound pair with 403.

The engine reads its bindings from the database first, in `base.cm__console_bindings`. Console provisioning writes them with `POST /admin/v1/platform/shops/:orgId/console-binding` and the platform credential. A new binding works at once, with no restart of Admin or the engine. A pair the database has never bound falls back to the engine's static `ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON`, with the fields `consoleOrgId`, `consoleStoreId` and `shopOrgId`.

When `CONSOLE_OIDC_STORE_BINDINGS_JSON` is unset or blank, Admin leaves the binding decision to the engine. When it is set, Admin also refuses any pair outside the list before it contacts the engine. Each new store must then be added to the list and Admin restarted.

Choose **Sign in with Console** on the sign-in page or open `/api/auth/console/start`. A link can include a URL-encoded relative Admin path in `returnTo`. Start a new sign-in if the ten-minute transaction expires.
