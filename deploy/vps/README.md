# Run Archway Commerce on one VPS with Caddy

Allow about five minutes once DNS resolves. Start with an Ubuntu or Debian VPS from Hetzner, DigitalOcean or Linode. Install Docker Engine with the Compose v2 plugin, OpenSSL and curl. Run the commands in Bash from a fresh checkout of this repository.

## 1. Point two names at the server

Create DNS A records for the engine and admin that point directly to the VPS IPv4 address. Allow inbound TCP ports 80 and 443 for Caddy. Keep SSH access for administration. Leave the database and application ports closed. This setup trusts one proxy hop, so disable any CDN proxy.

## 2. Generate the environment once

Enter your two distinct hostnames without schemes or paths and an email address for certificate registration. The block refuses to overwrite an existing `.env`.

```bash
umask 077
read -rp "Engine hostname (api.example.org) " COMMERCE_DOMAIN
read -rp "Admin hostname (admin.example.org) " ADMIN_DOMAIN
read -rp "Certificate contact email " ACME_EMAIL
(
  set -eC -o pipefail
  {
    printf 'COMMERCE_DOMAIN=%s\nADMIN_DOMAIN=%s\nACME_EMAIL=%s\n' "$COMMERCE_DOMAIN" "$ADMIN_DOMAIN" "$ACME_EMAIL"
    for key in POSTGRES_PASSWORD POSTGRES_APP_PASSWORD CRON_SECRET ADMIN_SESSION_SECRET ARCHWAY_WEBHOOK_KEY ARCHWAY_CUSTOMER_SECRET; do
      printf '%s=' "$key"
      openssl rand -hex 32
    done
    printf 'ARCHWAY_SECRETS_KEY='
    openssl rand -base64 32
    printf 'ARCHWAY_PLATFORM_ADMIN_KEY=cmplat_'
    openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
  } > .env
)
```

Keep an encrypted backup of `.env` separate from your PostgreSQL backups. Losing `ARCHWAY_SECRETS_KEY` prevents recovery of encrypted shop credentials.

## 3. Start and verify

```bash
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml up -d --wait
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml exec -T app node scripts/runtime-proof.ts
curl -fsS "https://$COMMERCE_DOMAIN/health"
curl -fsS "https://$ADMIN_DOMAIN/api/health"
```

The `db-init` service applies migrations and forces tenant row-level security. The proof checks the runtime login and isolation between two temporary shops. It exits silently on success. Caddy can take a minute to obtain certificates after Compose returns. If either HTTPS check fails, inspect `docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml logs caddy` and check DNS.

## 4. Create the shop and first owner

Choose the name and lowercase handle before running this once in a private terminal. Caddy blocks public platform and internal routes, so call the engine from its own container.

```bash
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml exec -T app node --input-type=module <<'JS'
const shop = { name: "My shop", handle: "my-shop" }
const response = await fetch("http://127.0.0.1:4318/admin/v1/platform/shops", {
  method: "POST",
  headers: {
    authorization: "Bearer " + process.env.ARCHWAY_PLATFORM_ADMIN_KEY,
    "content-type": "application/json",
    "idempotency-key": "create-" + shop.handle
  },
  body: JSON.stringify(shop)
})
if (!response.ok) throw new Error("Shop creation failed with HTTP " + response.status)
console.log(await response.json())
JS
```

Save the `orgId`, owner `staffKey` and storefront tokens in your password manager. The engine returns the credentials only once. Sign in at your HTTPS admin hostname with the `cmk_...` owner key.

For an existing shop, mint a separate owner key with its organization UUID.

```bash
read -rp "Shop UUID " ORG_ID
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml exec -T app node scripts/gov-keys.ts create \
  --org "$ORG_ID" --kind person --role owner --display "Shop owner"
```

Configure [shop settings and secrets](../../docs/multi-shop.md#settings-and-secrets) and [durable media storage](../../docs/media.md) before accepting uploads. The stack leaves live payments and experimental adapters off by default.
