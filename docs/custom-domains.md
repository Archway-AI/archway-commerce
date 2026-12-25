# Custom domains and on-demand TLS

This guide covers serving shops on their own hostnames from a self-hosted deployment. It describes the domain model, the platform routes that bind and release a hostname, and a Caddy configuration that issues certificates only for hostnames the engine has approved. [multi-shop.md](multi-shop.md) covers shop provisioning and the platform credential.

## Domain model

A shop has two kinds of hostname.

| | Permanent domain | Custom domain |
| --- | --- | --- |
| Stored in | `cm__shops.myshopify_domain` | `cm__domains` (`host` primary key, `org_id`, `verified`) |
| Set by | `cm.shop.create`, once | `cm.shop.domain_set` and `cm.shop.domain_remove` (platform credential) |
| Changes | Never. It is unique across the deployment. | Bind, verify, unverify and release at any time. A host belongs to at most one shop. |
| Used for | The shop's identity to apps: `X-Shopify-Shop-Domain` on webhooks, the `shop` OAuth parameter, the platform app shop lookup | Storefront, checkout, Customer Account discovery and other host-routed requests |

The permanent domain is `<handle>.myshopify.com` unless the create request names one or `ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX` names another DNS zone the operator owns. A shop created before the column existed has a null value and keeps reporting the domain it reported before (`urls.shopDomain`, then the `urls.publicUrl` host, then `<handle>.myshopify.com`).

### How a request selects a shop by host

The dispatcher calls `routeRequest()` in `src/shop/resolve.ts` before it builds a shop's dependencies. For every route that is not shopless, it looks up the request URL's hostname with `base.cm_preorg_domain`, which returns a shop only for a **verified** `cm__domains` row.

- A verified host of a disabled shop is refused with 404.
- A route that also carries a credential (Storefront token, staff key, cart key, checkout session, customer token) must name the same shop as the host. A mismatch is refused with 404.
- Tokenless host routes (Hydrogen cart paths, sitemaps, `/.well-known/ucp`, Customer Account discovery and similar) use the verified host's shop. An unverified or unknown host gets 404. Local development can fall back to `ARCHWAY_SHOP_ORG_ID` only when `NODE_ENV=development`.
- `/health`, `/internal/*`, `/checkout-assets/*` and `/admin/v1/platform/*` are shopless and ignore the host.

The engine takes the hostname from the request URL, which Node builds from the `Host` header. It does not trust `X-Forwarded-Host`, with one exception: the public Apple Pay domain association file. **The proxy in front of the engine must preserve the original `Host` header.** A proxy that rewrites `Host` to the upstream address routes every request as if it came to that address. Hydrogen, UCP and Customer Account discovery then lose their shop.

The permanent domain is not routed by host unless it is also bound as a custom domain. A shop may bind its own permanent domain even when `ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX` is set. The TLS check below also approves it, so the proxy can obtain a certificate for it.

## Domain lifecycle

All routes below require the platform credential (`Authorization: Bearer cmplat_...`, `ARCHWAY_PLATFORM_ADMIN_KEY`). Writes are governed level 1 actions. Send an `Idempotency-Key` header with each write so a retry does not act twice.

### Bind and verify

```sh
curl -sS -X POST "https://api.example.org/admin/v1/platform/shops/$ORG_ID/domains" \
  -H "Authorization: Bearer $ARCHWAY_PLATFORM_ADMIN_KEY" \
  -H "Idempotency-Key: bind-store-example-org-1" \
  -H "Content-Type: application/json" \
  -d '{"host":"store.example.org","verified":true}'
```

This runs `cm.shop.domain_set`, which validates and normalizes the host:

- The host must be a DNS name of at least two labels. Schemes, ports, paths, credentials and IP addresses are refused with 400. Internationalized names are converted to ASCII (punycode), lower-cased, and a trailing dot is dropped.
- Reserved suffixes are refused with 400 `RESERVED`. The engine always reserves `localhost`, `local`, `internal` and `invalid`, and `test` when `NODE_ENV=production`. `ARCHWAY_RESERVED_DOMAIN_SUFFIXES` adds a comma-separated list. Each entry reserves the name and every subdomain, which stops a shop from claiming the deployment's own API host, admin host or infrastructure zone. An invalid entry fails the request with 409 rather than reserving nothing.
- With `ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX` set, names in that zone are reserved except the shop's own permanent domain.
- Another shop's permanent domain, or a host another shop has bound (verified or not), is refused with 409 `TAKEN`. The reservation check runs first, so with `ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX` set, another shop's permanent domain in that zone is refused with 400 `RESERVED`, not 409 `TAKEN`.
- A disabled or unknown shop is refused with 404.

`"verified": false` binds the host without serving it, or withdraws verification from a bound host. The engine never queries DNS. Verification is the operator's statement that the shop controls the name. Check the DNS record, or a TXT challenge of your own, before you send `true`. A changed binding emits `shop/domain_set` in that shop. Repeating the same request changes nothing and emits nothing.

Shop staff can read the bindings and the DNS record to create with `GET /admin/v1/orgs/{orgId}/domains`, shown in Admin under Settings > Domains. The route is read-only.

### Release

```sh
curl -sS -X DELETE "https://api.example.org/admin/v1/platform/shops/$ORG_ID/domains/store.example.org" \
  -H "Authorization: Bearer $ARCHWAY_PLATFORM_ADMIN_KEY" \
  -H "Idempotency-Key: release-store-example-org-1"
```

This runs `cm.shop.domain_remove`. The response is `{"orgId":"...","host":"store.example.org","removed":true}` and emits `shop/domain_remove`. When the shop has no such binding, the response is `removed: false` and nothing is emitted. Removing a binding never touches the permanent domain. The released host can then be bound to another shop.

Binding and creation take the same per-host advisory lock, so a concurrent `cm.shop.create` and `cm.shop.domain_set` cannot both claim one name.

### Self-serve domains (owner)

An owner connects a domain from Settings > Domains with no operator, through three owner-only governed actions (an owner's personal key and an `Idempotency-Key`; staff, agents and the shared token get 403):

| Route | Action | What it does |
| --- | --- | --- |
| `POST /admin/v1/orgs/:orgId/domains` `{ host }` | `cm.domain.add` | Applies the same host rules as `cm.shop.domain_set` (punycode, reserved suffixes, another shop's host or permanent domain) and always reserves `myshopify.com` and the canonical suffix. Stores the host with `verified = false` and a random token, and returns the TXT record `_archway-verify.<host>` = `archway-verify=<32 hex>` and the CNAME or ALIAS to the API host. Asking again for a pending host returns the same token. At most 20 per shop. |
| `POST .../domains/:host/verify` | `cm.domain.verify` | Reads the TXT record (no transaction open). A match sets `verified = true` and `verified_at`, queues `shop/domain_set`, and from then on the TLS ask approves the name. Otherwise the answer is `verified: false` with the reason and `dns_checked_at` is stamped. |
| `DELETE .../domains/:host` | `cm.domain.remove` | Removes the row and queues `shop/domain_remove`. Refused for the permanent domain and the storefront's host. Another shop's host is a 404. |

The TXT record is always required, even when the CNAME already points at the API host: otherwise anyone who controls a dangling name that CNAMEs to the API host could claim it. A host a shop holds unverified also blocks other shops from adding it, until its owner removes it. A domain the platform bound (no token) is verified by the operator only.

## On-demand TLS with Caddy

With on-demand TLS, the proxy obtains a certificate during the first TLS handshake for a hostname. Before it does, it asks the engine whether that hostname belongs to an active shop. This avoids keeping a certificate list in the proxy configuration. It also stops anyone from pointing an arbitrary name at your IP address and making your proxy request certificates for it.

### `GET /internal/tls/ask`

Implemented by `registerTlsAsk` in `src/shop/routes.ts`.

| Request | Response |
| --- | --- |
| `ARCHWAY_TLS_ASK_TOKEN` unset or blank on the engine | `503 {"allowed":false}` for every request |
| More than 120 asks per minute from one client address | `429 {"allowed":false}` with `Retry-After` |
| Missing or wrong credential | `401 {"allowed":false}` |
| `domain` missing, repeated, or not a valid DNS hostname | `404 {"allowed":false}` |
| `domain` is a **verified** custom domain of an **active** shop | `200 {"allowed":true}` |
| `domain` is the permanent domain of an **active** shop | `200 {"allowed":true}` |
| Anything else: unknown, unverified, or a disabled shop's host | `404 {"allowed":false}` |

The credential is `ARCHWAY_TLS_ASK_TOKEN`, sent as `Authorization: Bearer <token>` or, for a proxy that cannot set headers on the check, as the `token` query parameter. The endpoint never answers 400. Responses carry `Cache-Control: no-store`. The `domain` value goes through the same hostname normalization as the bind route, so `Store.Example.org.` is checked as `store.example.org`.

Generate the token like any other deployment secret, in a URL-safe alphabet, for example `openssl rand -hex 32`. Hex or base64url both work. Avoid standard Base64: a `+` in a query string decodes as a space, so a token that contains one fails the check when it is sent as the `token` parameter. Give the token to the engine and to Caddy only.

### Caddyfile

The example assumes Caddy and the engine on one host, with the engine on the default port 4318. Caddy reads the token from its own environment when it loads the configuration.

```caddyfile
{
	# Keep the admin API off the network. It serves the running configuration, which includes the ask token.
	admin localhost:2019

	on_demand_tls {
		ask http://127.0.0.1:4318/internal/tls/ask?token={$ARCHWAY_TLS_ASK_TOKEN}
	}
}

# The deployment's own API host, with an ordinary certificate.
api.example.org {
	@internal path /internal/*
	respond @internal 404
	reverse_proxy 127.0.0.1:4318 {
		# The engine reads X-Real-IP before X-Forwarded-For: never pass a client's own value through.
		header_up X-Real-IP {remote_host}
	}
}

# Every shop hostname. Certificates are issued on demand, after the engine approves the name.
https:// {
	tls {
		on_demand
	}
	@internal path /internal/*
	respond @internal 404
	reverse_proxy 127.0.0.1:4318 {
		# The engine reads X-Real-IP before X-Forwarded-For: never pass a client's own value through.
		header_up X-Real-IP {remote_host}
	}
}
```

Notes on this configuration:

- `reverse_proxy` passes the client's `Host` header upstream unchanged by default. Do not add `header_up Host {upstream_hostport}`. That rewrites `Host` and breaks host routing.
- Caddy adds the `domain` query parameter to the ask URL and keeps the existing `token` parameter. Caddy treats any status other than 200 as a refusal. A refused name gets no certificate, and the handshake fails.
- The `respond @internal 404` lines stop public requests from reaching `/internal/*`. The engine serves the ask route on every host, so without them anyone could query it through a shop's domain. A probe without the token gets only 401, but the route should not be public.
- If you put a storefront in front of checkout paths ([checkout-shop-domain.md](checkout-shop-domain.md)), the storefront's own domain does not need on-demand TLS from this proxy. Bind it as a custom domain only if requests for it reach the engine directly.

### Security checklist

- **Keep `/internal/*` private.** The engine listens on every interface on `PORT` (default 4318). Firewall that port so only the proxy, or a private network, can reach it. Alternatively, publish it on loopback, as the Docker Compose file does (`127.0.0.1:${COMMERCE_PORT:-4318}`, [self-hosting.md](self-hosting.md)).
- **Keep the token out of logs.** The token is in the ask URL's query string. The engine's request log (`http.request`) records the path without the query string. Any other layer between Caddy and the engine, such as a load balancer or a sidecar, must strip query strings from its logs as well. Restrict Caddy's admin API to localhost or a Unix socket, or turn it off with `admin off`. The admin API returns the adapted configuration, including the ask URL.
- **Rate limits.** The engine limits ask calls to 120 per minute per client address. A local Caddy is one address, so this limit applies to the proxy as a whole. A flood of handshakes for unknown names gets 404 answers and costs no certificate orders. Do not rely on Caddy's `on_demand_tls` `interval` and `burst` options. Recent Caddy releases deprecated them in favour of the permission check. Their certificate authority's own rate limits still apply.
- **Behind the proxy, consider `TRUST_PROXY=true`.** Set it only when the engine is reachable exclusively through Caddy. Per-address limits on shopper routes then use the client address the proxy reports rather than the proxy's socket address. Do not set it when the engine port is reachable directly, because a client could then forge the header.
- **Overwrite `X-Real-IP` before trusting the proxy.** With `TRUST_PROXY=true` the engine reads `X-Real-IP` first and falls back to the first `X-Forwarded-For` entry only when `X-Real-IP` is absent (`clientOf` in `src/customer/http.ts`). Caddy replaces `X-Forwarded-For` from untrusted clients but passes a client's `X-Real-IP` through unchanged. Set it yourself in every `reverse_proxy` block with `header_up X-Real-IP {remote_host}`, or strip it with `header_up -X-Real-IP`. Otherwise a client can choose its own rate-limit address.
- **Separate credentials.** `ARCHWAY_TLS_ASK_TOKEN` grants only this yes-or-no check. Never reuse `ARCHWAY_PLATFORM_ADMIN_KEY` or a staff key for it.

## DNS for merchants

The record a merchant creates points their hostname at the engine's public host, which is the host of the shop's `urls.publicUrl` setting. `GET /admin/v1/orgs/{orgId}/domains` returns the exact record for each unverified domain. Its `value` is null until `urls.publicUrl` is set.

| Hostname | Record | Example |
| --- | --- | --- |
| Subdomain (`shop.example.com`, `www.example.co.uk`) | `CNAME` to the engine host | `shop.example.com. CNAME api.example.org.` |
| Bare domain (`example.com`, `example.co.uk`) | `ALIAS` or `ANAME`, or a flattened CNAME where the DNS host supports one. A plain CNAME is not allowed at a zone apex. | `example.com. ALIAS api.example.org.` |
| Bare domain at a DNS host with none of those | `A` and `AAAA` records with the proxy's addresses. Update them whenever those addresses change. | `example.com. A 203.0.113.10` |

The engine reports a bare domain as one with two labels, or three labels under a common two-label public suffix such as `co.uk` or `com.au`. For other multi-label public suffixes, decide by the registrar's zone rather than by the record type the page shows.

Recommended order:

1. Bind the host with `"verified": false`. It does not serve yet, and the TLS check refuses it.
2. The merchant creates the DNS record. Confirm it resolves to your proxy, for example with `dig +short shop.example.com`.
3. Send `"verified": true`. The next HTTPS request to the host triggers the ask, then certificate issuance. The ACME HTTP-01 or TLS-ALPN-01 challenge succeeds only when DNS already points at Caddy. Verifying earlier wastes certificate authority attempts, and Caddy backs off between retries.

## Removing a domain and its certificate

After `DELETE .../domains/{host}`, or after `verified:false`, host-routed requests on that custom domain return 404, and the TLS check answers 404 for it. Only that custom domain is affected. The shop's other verified custom domains keep working. The permanent domain of an active shop stays TLS-eligible. Requests that do not depend on the unbound host still resolve to the shop: credential-routed requests, such as Storefront API tokens and staff keys on the deployment's API host, and requests on its other domains. Caddy then neither issues nor renews a certificate for the released host. A certificate that Caddy already holds stays in Caddy's storage until it expires. Caddy may keep serving it for handshakes on the released host in the meantime. Host-routed requests on that unbound custom domain reach the engine and return 404, and `/internal/tls/ask` returns 404 for it. An active shop's permanent domain stays TLS-eligible, and credential-routed and shopless requests still resolve. To drop it immediately, delete the host's directory under `certificates/` in Caddy's data directory and reload Caddy. If the certificate's private key may have been exposed, revoke the certificate with your certificate authority's ACME tooling. Revocation is separate from releasing the domain.

Disabling a shop (`POST /admin/v1/platform/shops/{orgId}/disable`) has the same effect on all its hosts and on its permanent domain.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Handshake fails for a new host. Caddy logs that the ask was refused. | Run `curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:4318/internal/tls/ask?domain=<host>" -H "Authorization: Bearer $ARCHWAY_TLS_ASK_TOKEN"` on the proxy host. 404 means the host is not bound, not verified, or belongs to a disabled shop. 401 means the tokens differ. 503 means the engine has no token. 429 means the rate limit applies, so wait for `Retry-After`. |
| The ask returns 200, but issuance fails | DNS does not point at this proxy yet, ports 80 and 443 are not reachable for the ACME challenge, or the certificate authority's rate limit applies. Read Caddy's log for the ACME error. |
| HTTPS works, but every page is 404 | The proxy is rewriting `Host`. Check that the host is verified (`GET /admin/v1/orgs/{orgId}/domains` shows `connected`) and that the shop is active. |
| Storefront API works, but Hydrogen or UCP routes are 404 | Token routes select the shop by token. Tokenless routes need a verified host, so the host has not reached the engine. Check `Host` preservation. |
| A credential works on one host and is 404 on another | The host is verified for a different shop. A host and a credential on one request must name the same shop. |
| `cm.shop.domain_set` answers `RESERVED` | The host is under a reserved suffix: a built-in one, `ARCHWAY_RESERVED_DOMAIN_SUFFIXES`, or the canonical suffix zone. `RESERVED` is checked before `TAKEN`, so another shop's permanent domain in the canonical zone answers `RESERVED`. |
| `cm.shop.domain_set` answers `TAKEN` | Another shop has this host bound or as its permanent domain. Release it there first. |
| The ask is reachable from the internet | Add the `respond @internal 404` matcher to every site block and firewall port 4318. |
