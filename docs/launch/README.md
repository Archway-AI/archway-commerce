# Live-money launch: one-page summary

Full checklist: [live-money-checklist.md](live-money-checklist.md). Original baseline 6 Dec 2026 at `08c40b0`; updated **24 Dec 2026** through `db/0900`.

**Where we are.** Production self-hosted Compose (`deploy/production/docker-compose.production.yml`), managed PostgreSQL 18 with forced tenant RLS (`NOBYPASSRLS`), S3-compatible media storage with private-bucket isolation, per-shop encrypted credentials (`ARCHWAY_SECRETS_KEY`), dispute webhooks & evidence submission, Resend/SES bounce & complaint suppression, checkout policy links, and external/on-host health pollers (`scripts/prod-health-check.ts`, `scripts/health-poll.ts`, `src/ops/alerts.ts`) are all implemented. Live payments remain intentionally gated (`ARCHWAY_ALLOW_LIVE_PAYMENTS=0`) until an operator enables them on an approved live store.

## Remaining live-money gates (per store)

| | Gate | Who | Section |
| --- | --- | --- | --- |
| B2 | Stripe live account, live keys (`rk_live_` / `sk_live_`), live webhook endpoint & secret, and explicit decision to set `ARCHWAY_ALLOW_LIVE_PAYMENTS=1` | Store operator | 1 |
| B3 | Tax: decide whether the store collects tax; if yes, verify jurisdictions and prove live Stripe Tax refund reversal on the smoke order | Store operator | 2 |
| B4 | Alert destination: configure `ARCHWAY_OPS_ALERT_WEBHOOK_URL` or Slack alert credentials on the production pollers and confirm test alert receipt | Store operator | 7, 8 |

Also required before taking real customer money on any store: real merchant legal pages (§9), PCI SAQ-A vs SAQ-A-EP confirmation (§3), Resend domain DNS records & bounce webhook registration (§4), and one live $1 smoke purchase + refund (§12).

## Resolved since the 6 Dec 2026 baseline

- **B1 (Production deployment & durable storage):** Shipped production Docker Compose stack, managed PostgreSQL 18 forced RLS activation scripts, S3 private/public media storage, and scheduled store backups (`db/0897`).
- **Multi-shop payment & webhook isolation:** Per-shop encrypted credentials (`cm__shop_secrets`, `ARCHWAY_SECRETS_KEY`), multi-provider payments, Smart Multi-MID routing, and TAX-02 tax-inclusive pricing.
- **Disputes, email bounces, tax codes & checkout policies:** Shipped dispute ingestion + evidence submission (`db/0864`), per-product tax codes (`db/0883`), Resend/SES suppression webhooks (`db/0884`), and checkout policy links next to Pay (§9.2).
- **Monitoring & alerting:** Shipped `.github/workflows/prod-health-poll.yml`, on-host `scripts/health-poll.ts`, and zero-PII rate-limited alerting (`src/ops/alerts.ts`).

## Order of work for a new live store

1. Complete the operator decisions in section 14 (payment methods, tax mode, SAQ scope, hostnames, alert recipient).
2. Configure Stripe live account, payouts, statement descriptor, live webhook, and Apple Pay domain (§1).
3. Verify Resend sending DNS records (SPF/DKIM/DMARC) and register the Resend bounce/complaint webhook (§4).
4. Wire the live alert destination on the production health pollers and verify a test alert (§7).
5. Load real catalog and merchant legal policies, then run the $1 smoke purchase + full refund (including Stripe Tax reversal if enabled) (§12).
