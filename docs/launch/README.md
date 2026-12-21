# Live-money launch: one-page summary

Full checklist: [live-money-checklist.md](live-money-checklist.md). Base `m1/v1` at `08c40b0`. Written 6 Dec 2026 from code and docs only. Nothing was run against Stripe, Vercel, Neon or Doppler.

**Where we are.** The engine runs only as a Vercel preview, in Stripe test mode. The server will not start with a live Stripe key unless `ARCHWAY_ALLOW_LIVE_STRIPE=1` (`src/checkout/config.ts:33`). There is no production Vercel deployment, no production database and no `prd` Doppler config. Nothing watches production.

## The four blockers

| | Blocker | Who | Section |
| --- | --- | --- | --- |
| B1 | No production deployment: Vercel project, domains and DNS, Neon database, `prd` secrets, five crons verified | Mike (consoles), us | 4, 5, 6, 8 |
| B2 | Stripe live account, live keys, live webhook endpoint and secret, and the decision to set `ARCHWAY_ALLOW_LIVE_STRIPE` | Mike | 1 |
| B3 | Tax: decide whether the store collects it; if yes, registrations, then prove the refund reversal live | Mike, us | 2 |
| B4 | Monitoring: error tracking, a health poller on `/internal/ops/health`, webhook and outbox alerts (the reconcile is scheduled, daily; the poller must watch its two fields) | us, Mike | 7, 8 |

Also required before real money: real legal pages (9), a PCI questionnaire answer (3), email domain records for Resend (4), and the smoke purchase and refund (12).

## Order of work

1. Mike answers the decisions in section 14 (20 lines; most are one sentence).
2. Mike: Stripe activation, payout bank, statement descriptor, live webhook, Apple Pay domain (section 1).
3. Mike: production Vercel, domains, Neon, Doppler `prd`, Resend DNS (sections 4 to 6).
4. Us: production start-up check, monitoring (the scheduled reconcile is built; wire its alert), dispute handling (section 15).
5. Us and Mike: migrate production without `--seed`, restore drill, load the real catalog and policies.
6. Both: the smoke purchase and refund (section 12). Roll back with the table in section 12 if any check fails.

## Engineering gaps found

Single env-based Stripe key and webhook secret for every org (conflicts with the multi-shop rules); no `charge.dispute.*` handling; no Stripe Tax reversal call and no per-product tax code; no required-env start-up check; no outbox age measure; no email bounce handling. Details in section 15.

## Not checked

The storefront repository (`archway-shop`), the Neon migration plan file, `.github/scripts/preview-cron.sh`, live Stripe behaviour, and every command in the "Verify" columns.
