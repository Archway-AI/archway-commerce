# Optional Console sign-in

Admin accepts standalone staff keys by default. Browser sign-in needs both Admin and the engine to opt in. Set the following values on the Admin server only.

| Setting | Value |
| --- | --- |
| `CONSOLE_OIDC_ENABLED` | Set to `true` to enable Console sign-in. |
| `CONSOLE_OIDC_ISSUER` | Console origin without a trailing slash. |
| `CONSOLE_OIDC_AUDIENCE` | The registered Commerce resource. |
| `CONSOLE_OIDC_JWKS_URL` | Optional key set URL on the issuer origin. Defaults to `/.well-known/jwks.json`. |
| `CONSOLE_OIDC_STORE_BINDINGS_JSON` | JSON array of allowed Console pairs, for example `[{"orgId":"org_1","storeId":"store_1"}]`. |
| `CONSOLE_OIDC_CLIENT_ID` | Registered OAuth client ID. |
| `CONSOLE_OIDC_CLIENT_SECRET` | OAuth client secret for server-side authentication. |
| `CONSOLE_OIDC_REDIRECT_URI` | Register the exact public Admin URL ending in `/api/auth/console/callback`. |
| `CONSOLE_SWITCHER_URL` | Optional canonical URL to the store picker, without a query or fragment. Only Console sessions see this link. |
| `COMMERCE_ENGINE_URL` | The trusted Commerce engine origin. |
| `ADMIN_SESSION_SECRET` | A private random session secret shared by all Admin instances. |

Use HTTPS. The issuer, callback and switcher allow HTTP only on loopback outside production. An existing bearer-only installation can omit all three OAuth client settings, including the redirect URI.

On the engine, enable `ARCHWAY_CONSOLE_OIDC_ENABLED` and configure the same issuer and audience. Map each allowed Console pair to its Commerce shop in `ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON`. The engine uses the fields `consoleOrgId`, `consoleStoreId` and `shopOrgId`.

Choose **Sign in with Console** on the sign-in page or open `/api/auth/console/start`. A link can include a URL-encoded relative Admin path in `returnTo`. Start a new sign-in if the ten-minute transaction expires.
