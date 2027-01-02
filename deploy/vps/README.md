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

Choose the name and lowercase handle before running this once in a private terminal. Caddy blocks public platform and internal routes, so call the engine from its own container with `scripts/create-shop.ts`.

```bash
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml exec -T app \
  node scripts/create-shop.ts --api-url http://127.0.0.1:4318 --name "My shop" --handle my-shop
```

On a host running Node 26 directly with `ARCHWAY_PLATFORM_ADMIN_KEY` exported, run `node scripts/create-shop.ts --api-url http://127.0.0.1:4318 --name "My shop" --handle my-shop`.

Save the `orgId`, owner `staffKey`, and storefront tokens in your password manager. The engine returns the credentials only once. Sign in at your HTTPS admin hostname with the `cmk_...` owner key.

For an existing shop, mint a separate owner key with its organization UUID.

```bash
read -rp "Shop UUID " ORG_ID
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml exec -T app node scripts/gov-keys.ts create \
  --org "$ORG_ID" --kind person --role owner --display "Shop owner"
```

Configure [shop settings and secrets](../../docs/multi-shop.md#settings-and-secrets) and [durable media storage](../../docs/media.md) before accepting uploads. The stack leaves live payments and experimental adapters off by default.

## 5. Day-2 operations

Follow the [self-hosting Day-2 operations guide](../../docs/self-hosting.md#day-2-operations) for [backups and tenant export](../../docs/self-hosting.md#backups-and-tenant-export), [upgrades and rollback](../../docs/self-hosting.md#upgrades-and-rollback), and [troubleshooting](../../docs/self-hosting.md#troubleshooting). On this VPS stack, pass `--env-file .env -f deploy/vps/docker-compose.caddy.yml` to every Compose command.

```bash
# Pull updated pinned images, run db-init migrations, and verify tenant RLS
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml pull
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml up -d --wait
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml exec -T app node scripts/runtime-proof.ts

# Check scheduler health
docker compose --env-file .env -f deploy/vps/docker-compose.caddy.yml exec -T cron node scripts/docker-cron.ts --check-health
```
