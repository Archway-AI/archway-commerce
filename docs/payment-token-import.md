# Import vaulted payment methods

Use the Stripe mapping file **after** the vault transfer and customer import. This job records existing tokens locally. It never calls Stripe, collects card details or sends mail. Confirm that the file, tenant UUID and Stripe account belong to the same shop. Supply `DATABASE_URL` through the approved environment and use a private working directory.

## Prepare a UTF-8 CSV

The first seven columns below are required. The final three are optional. Header order and capitalization do not matter. Use a regular file, preserve leading zeros and quote fields containing commas.

```csv
customer_email,gateway_customer_id,gateway_payment_method_id,brand,last4,exp_month,exp_year,cardholder_name,contract_id,provider
alex@example.test,cus_Example1,pm_Example1,visa,0042,09,2030,"Alex, A.",gid://shopify/SubscriptionContract/123,stripe
```

- Only `stripe` is supported and is the default. Use `cus_` and either `pm_` or `card_` followed by 4–128 letters or digits. Supply exactly four last digits, month 1–12 and year 2000–2150.
- Email matching ignores case and surrounding whitespace. Use a known card brand or an alphanumeric label up to 40 characters. Supply one email address per row. Names are limited to 160 characters and six digits total. A blank or omitted name leaves a new card unnamed.
- Never include card numbers, security codes or credentials. Unknown, duplicated or sensitive headers, possible card numbers, invalid rows and conflicting mappings for one method reject the entire file before database work. Identical mappings count once. The importer scans every cell, including identifiers and extra columns. It normalizes Unicode and removes everything except letters and numbers for this scan. A run of 13 or more decimal digits rejects the entire file, even when the digits span punctuation or invisible characters.
- This rule also applies to valid `contract_id` values, including UUIDs with 13 or more consecutive digits after hyphen removal and IDs inside SubscriptionContract GIDs. Use another verified identifier for the same contract that passes the check. Never truncate or modify an ID to bypass the guard.

## Preview and apply

Set `EXPORTED_AT` to the exact Stripe vault snapshot export time. Both modes require `--as-of` as an ISO-8601 timestamp with UTC offset (for example `2025-06-01T12:00:00Z`) or Unix seconds. Future times are refused. New cards use this time for both `createdAt` and `updatedAt` so Stripe events after export can still update or revoke them. Using the import time could cause those events to be dropped as late.

```sh
node scripts/import-payment-tokens.ts --org "$ORG_ID" --csv mapping.csv --as-of "$EXPORTED_AT" --dry-run --link-contracts
node scripts/import-payment-tokens.ts --org "$ORG_ID" --csv mapping.csv --as-of "$EXPORTED_AT" --apply --link-contracts \
  --fallback-out recovery.json --portal-url https://shop.example.test/account/billing
```

Preview is the default. Review counts and diagnostics before applying. The header is record 1. After validating the entire CSV, the importer processes one row per transaction. It locks matching contracts in ID order before taking the payment method advisory lock. Preview rolls back each row and remembers proposed links to detect competing rows. Only `--apply` commits. If a deadlock or serialization failure interrupts apply, earlier rows remain committed. Retry the same file with the original export time. Repeated links are harmless and existing cards are never overwritten.

The importer only inserts cards. `unchanged` counts every active method with the same customer and Stripe customer, even when the CSV summary differs. Its summary, timestamps and version stay intact. The v1 `updated` count stays zero. Revoked methods count as `skippedRevoked`. Ownership conflicts and missing customers also skip the row. CLI imports are quiet. Library callers can request creation events with `emitEvents: true`.

Without linking flags the job only imports methods. Use `--link-contracts` for explicit UUIDs, numeric legacy IDs or SubscriptionContract GIDs. Only active or paused contracts can be linked. Other statuses produce `contractConflict` with detail `inactiveContract`. A missing contract, different owner, Stripe customer or payment method produces a contract conflict. The valid card can still be saved. Use `--link-unlinked-contracts` only when each untargeted card should fill **all** active or paused contracts with no method for that customer. This includes explicit linking and rejects ambiguous untargeted rows for customers with multiple methods in the file.

A new link uses the export time for the contract’s card timestamp and leaves its lifecycle timestamp and version unchanged. A newer Stripe observation blocks a link and counts as a contract conflict, even if Stripe cleared the card.

## Required after cutover — reconcile with Stripe

Before relying on imported links or sending recovery emails, compare saved methods and subscription defaults with Stripe for the same account. Check for cards detached or replaced since export. A detach delivered before the local card existed may have left no revocation record. Resolve discrepancies and regenerate the recovery report from reconciled data before using it.

## Recover missing methods

`--fallback-out` audits committed data for the whole tenant, including customers absent from the CSV. Preview reports the current state before import. Active and paused contracts with absent, missing or revoked methods are grouped by customer. Add `--portal-url` to include email drafts. Use a trusted HTTPS sign-in page shared by the shop, without credentials or personalized session links.

The JSON contains personal data. Choose a new path in a private directory. Publication is atomic with mode 0600 and refuses overwrites. Export runs after all rows finish. If it fails after commit, rerun with a new output path in preview mode. Review recipients and drafts before any separately approved send.
