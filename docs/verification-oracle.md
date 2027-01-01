# Verification oracle: anonymize a Shopify export, replay it, compare penny for penny

Before Stage 2 sign-off, an ANONYMIZED copy of the real Shopify store is replayed through the engine. The engine's numbers are then compared with the numbers Shopify itself reported in the same export. This page covers how to run it, where the files live, the privacy rules, and what each part compares.

The tools live in `scripts/verify/oracle/` and run through `pnpm verify`:

| Command | What it does |
| --- | --- |
| `pnpm verify anonymize --in <raw-dir> --out <anon-dir> [--salt-file f] [--renumber] [--catalog-review]` | Keeps only keep-list values (ids, dates, amounts, enums, codes, catalog), tokenizes every other string whole, checks coverage, personal-data paths, facts and its own output, and writes nothing unless all four are clean. |
| `pnpm verify oracle --money` | Checks every order's total, tax, discount, shipping, refunded amount, net payment and current total. Runs `scripts/check-invariants.ts` and the ledger rules. |
| `pnpm verify oracle --analytics` | Compares gross, net and total sales per day and per month from `src/reports` with the same figures computed from the export. |
| `pnpm verify oracle --catalog` | Checks products, variants and metafields, then collection filters through the real Storefront GraphQL endpoint. |
| `pnpm verify oracle --customers` | Checks orders count, total spent, tags, consent and addresses. Then erases one customer through the engine and checks that no money or report number moved. |
| `pnpm verify oracle --self-test` | Needs no database. Shows that anonymization keeps every number and that the comparison reports a planted one-cent difference as exactly one row. |
| `node scripts/verify/oracle/synthetic.ts <dir>` | Writes the synthetic export the tests use: 40 orders, fake people. |

Options for `oracle`: `--fixtures <anon-dir>`, `--shop-tz <iana>`, `--out <dir>`, `--keep-db` and `--verbose`. Several parts can run in one call (`--money --analytics`). Each part gets its own throwaway database, `commerce_t_verify_oracle_<runid>_<part>`, on the server in `DATABASE_URL`. That server must be loopback, as for every verify suite. The database is dropped at the end, also on failure. Each run writes `VERDICT.json` and `REPORT.md` with the existing verdict code. It also writes one `oracle-<part>.json` with every difference row, and the importer's report.

Exit codes:

- 0: pass.
- 1: fail or incomplete.
- 2: usage error, or a refusal (an output path inside git, a live Stripe key, fixtures that are not a clean anonymizer output).

A run is `incomplete` in three cases:

- The fixtures are missing.
- A part is skipped. Today that means the ledger rules before PR #54, or bundles in the export.
- A comparison counted zero things.

`incomplete` never passes.

## Where fixtures live (never in git)

This public repository commits **7 generated gift-card cart fixtures** under `conformance/fixtures/` (built by `conformance/cart/build-gift-card-fixtures.py`), the MIT Storefront query corpus in `conformance/storefront-queries.json` (zero recorded Shopify responses), and 23 hand-written Customer Account fixtures in `conformance/customer-account/`. Recorded Shopify responses and anonymized merchant exports stay outside this repository in an optional companion oracle directory configured with `ARCHWAY_ORACLE_DIR`.

- Set `ARCHWAY_ORACLE_DIR` to a directory outside every git checkout. When `ARCHWAY_ORACLE_DIR` is unset, `defaultFixtureRoot()` (`scripts/verify/oracle/paths.ts`) falls back to `~/private-oracle/`. The oracle's default `--fixtures` path is `<root>/anon`.
- Every command that writes checks its output path first (`scripts/verify/oracle/paths.ts`). The check fails closed. It refuses with exit 2 when the path:
  - is the repository or under it;
  - has a `.git` entry (file or directory) in itself or any parent, is inside a `.git` directory, or is inside a bare repository (`HEAD`, `objects` and `refs` side by side). This is found by walking the parents, without calling git;
  - is called a work tree or git directory by `git rev-parse` (with `GIT_DIR`, `GIT_WORK_TREE`, `GIT_CEILING_DIRECTORIES` and similar variables removed);
  - gets any answer from git other than "not a git repository", for example git is missing or refuses an unsafe owner;
  - goes through a symlink into any of those.

  The refusal message names the path, never the content. Note: some hosts have a stray `/tmp/.git` directory; on those hosts the guard refuses all of `/tmp`. The tests use `scratchBase()`, which falls back to `~/.cache/archway-oracle-tmp` when the system temporary directory is refused.
- `pnpm verify anonymize` also refuses an output directory that is not empty, one that holds a `salt.key`, or one named `*.private`. Each run gets a new directory.

## Privacy rules: an allowlist that judges key and shape together

Version 6 of the anonymizer (`scripts/verify/oracle/anonymize.ts`) reads `*.jsonl` bulk files and `*.json` files. It reports and skips a macOS `.DS_Store`. Other files, such as CSV files, fail the run.

**What is supported:** the importer and the oracle read only the bulk JSONL (`*.jsonl`) export, so that is the only format whose business data survives anonymization faithfully. `*.json` files (Shopify REST) are anonymized only so a stray one cannot leak: a REST array of records keeps the REST fields on the keep-list, but a wrapped response such as `{"customers": [...]}` is one record whose wrapper key is not a field name, so everything in it, ids included, is tokenized. REST `option1` to `option3` and nested variants and line items lose their SKU and titles unless the value is in the catalog.

**Where the lists come from.** `scripts/verify/oracle/importer-reader.test.ts` reads `src/importer/bulk.ts` and fails when a field name, type name or upper-case value the importer reads is missing from the anonymizer's lists. It also checks that each Shopify sort order in the collection importer's map survives anonymization unchanged. The canary test compares the business objects the importer reads before and after anonymization.

**Every value is replaced, whole, by a token unless its KEY and its SHAPE together put it on the keep-list.** A shape alone is never enough: a date under "Child birthday" is not a date to keep, digits under `userId` are not an id, and "evelyn" under `status` is not an enum. A token is `<KIND>_<16 hex>`, the first 64 bits of an HMAC-SHA256 of the value under the run's salt. An email stays an email (`email_<16 hex>@example.invalid`) and a phone stays an E.164 number (`+1555` and 10 digits), because the importer refuses anything else. A discount code becomes `CODE_<16 HEX>`, the same token whatever its case, so the order and the code node still agree.

The keep-list (`keepReason` in `anonymize.ts`; every key list is closed, compared case-insensitively without underscores):

| Kept | Key | Shape |
| --- | --- | --- |
| Ids | `id`, `__parentId`, `admin_graphql_api_id`, `legacyResourceId`, `owner_id`, `checkout_id`, `order_id`, `product_id`, `variant_id`, `customer_id`, `location_id`, `line_item_id`, `refund_id`, `fulfillment_id`, `inventory_item_id`, `resourceId`, `appId`; a numeric `source_name` (an app's id); a product's taxonomy category gid | `gid://shopify/<Type>/<n>` or digits |
| Dates | `createdAt`, `updatedAt`, `processedAt`, `cancelledAt`, `closedAt`, `happenedAt`, `consentUpdatedAt`, `marketingUpdatedAt`, `startsAt`, `endsAt`, `publishedAt`, `sendNotificationAt`, `expiresOn`, `expiresAt`, and a few more `…At` keys (and their `_at` REST forms) | ISO date or timestamp |
| Amounts | money keys: `amount`, `price`, `compareAtPrice`, `rate`, `percentage`, `weight`, `total_price`, `subtotal_price`, `total_tax`, `total_discounts`, `total_spent` and the like | decimal or digits |
| Counts | `quantity` (and its variants), `inventoryQuantity`, `position`, `numberOfOrders`, `orders_count`, `usageLimit`, `usesPerOrderLimit`, `grams` | digits |
| Enums | `displayFinancialStatus`/`financial_status`, `displayFulfillmentStatus`/`fulfillment_status`, `kind`, `status`, `inventoryPolicy`, `marketingState`, `marketingOptInLevel`, `state`, `gateway`, `restockType`, `returnReason`, `sourceName`, `source`, `type`, `sortOrder`, `discountClasses`, `interval`, rule `column`/`relation`, `target`, `owner_resource`, `cancelReason`, weight units | one of **Shopify's exact values for that key**, all upper case (GraphQL) or all lower case (REST) |
| Customer SMS consent states | `state` under `smsMarketingConsent` | `NEVER_SUBSCRIBED`, `PENDING`, `REDACTED`, `SUBSCRIBED`, `UNSUBSCRIBED`, or the legacy `NOT_SUBSCRIBED` |
| Type names | `__typename` | a known Shopify type name, including every type the importer reads; any other is tokenized and named `?` in the report |
| Gateways | `gateway` | Shopify's own (`shopify_payments`, `manual`, `gift_card`, `paypal`, `shop_cash`, `shop_pay`, `shopify_installments`, ...) and its manual methods `Cash on Delivery (COD)`, `Bank Deposit`, `Money Order`; any other gateway becomes the same token every time |
| Codes | currency, country, province, locale, `ianaTimezone` | 3 letters, 2 letters, 1 to 3, `en-US`, `Area/City` |
| Catalog | on product, variant and collection records: title, handle, vendor, product type, SKU, barcode, name, option names and values; on a line item or a catalog reference: the same keys, only when that exact value is in the export's own catalog; a smart collection rule `condition` equal to a catalog value | any |
| Order names | `name` on an order, a draft order, or a reference to one | `#1001` |
| Metafield types | `Metafield.type` and `MetaobjectDefinition.fieldDefinitions[].type.name` | an exact, case-sensitive match in the closed list of Shopify's 113 documented metafield types. `Metafield.type` also accepts the legacy names `string`, `integer`, and `json_string`. |
| Metafields | `namespace`; `key` on a product, variant or collection, and on any other owner only from a closed list (`tier`, `segment`, `loyalty_points`, ...); `value` by its type (below) | an identifier for `namespace` and `key`. Value shapes are described below. |
| JSON numbers | the id, amount and count keys above, an order's own `number` | any number; **every other JSON number is tokenized** |
| Booleans | any key outside the opaque containers below | true or false |

Dropped: date of birth and address coordinates.

**Smart collection rules:** a condition is judged by its column and relation. A plain number on `VARIANT_PRICE`, `VARIANT_COMPARE_AT_PRICE`, `VARIANT_WEIGHT` or `VARIANT_INVENTORY` is kept (no leading zero, at most 7 digits before the point, so a phone or a date is tokenized), and `true`/`false` on `IS_PRICE_REDUCED`. Every kept condition is listed by `--catalog-review`. A `CONTAINS`, `NOT_CONTAINS`, `STARTS_WITH` or `ENDS_WITH` condition on `TITLE`, `VENDOR`, `TYPE` or `VARIANT_TITLE` is kept when it is part of a kept catalog value. `EQUALS` on a catalog value is kept only on those four columns; the match is case-insensitive, as the engine compares with `lower()` (`TITLE EQUALS story mug` is kept for the product "Story Mug"). A `TAG` condition is always tokenized exactly like the tag, even when it equals a product type or an option value, so it still names the same tag. A `PRODUCT_METAFIELD_DEFINITION` or `VARIANT_METAFIELD_DEFINITION` condition is tokenized like the text metafield value; a plain number or `true`/`false` there is kept.

**Known limit:** a `TAG` rule with `CONTAINS`, `NOT_CONTAINS`, `STARTS_WITH` or `ENDS_WITH` cannot survive anonymization. Each tag becomes one whole token, so a part of a tag matches nothing (or, for `NOT_CONTAINS`, everything). Such a collection gets different members in the anonymized copy, and the catalog part reports difference rows for it (10 extra rows were measured on one such rule). Read those rows as this limit, not as an engine bug. The same holds for part-matches on a metafield-definition column.

**Online store content:** page, blog, article, menu and metaobject handles, and a metaobject's `type`, become a lowercase slug token `h-<16 hex>` that the engine's handle and type rules accept, the same for the same value everywhere (a blog and its article's blog reference agree). A metaobject field definition's type is kept from the closed list of field types; a metaobject field's value is rewritten by its type, like a metafield's. A path becomes `/URL_<hex>` and an absolute URL `https://anon.invalid/URL_<hex>`, judged before the email test, so a redirect target with `@` in its query stays a link. `fidelity.test.ts` imports the synthetic and canary exports raw and anonymized and requires the same records to import and the same catalog difference rows.

Inventory: a location's name and an inventory level's variant option names and values are tokenized (they are not read for any comparison).

Metafield namespaces on an owner that is not a product, variant or collection are kept only from Shopify's own (`custom`, `shopify`, `global`, `shopify--discovery--...`); any other becomes a token. A shop's `ianaTimezone` is kept only when it is a real time zone.

Enum values are compared in ASCII only, so `paıd` (dotless i) is not `PAID` and is tokenized.

**Metafield values, by type.** On a product, variant or collection: integers, decimals, booleans, colours, money, weight, dimension, volume, rating and reference gids are kept. For other values of supported types, `date` becomes `2000-01-01`, `date_time` `2000-01-01T00:00:00Z`, `url` `https://anon.invalid/URL_<hex>`, `json` `{"anon":"<token>"}`, rich text a one-paragraph document holding a token, `link` a token text and URL, text a token, numbers and measurements on other owners a fixed zero value, and `list.*` types are rewritten item by item. A reference on an owner that is not a product, variant or collection becomes a token, which the engine would refuse; the importer reads metafields only on products. For types such as `battery_energy_capacity` and `antenna_gain`, the anonymizer keeps the type name and replaces the JSON value with a plain `TEXT_` token, and the engine rejects those types (`src/content/values.ts`).

For each legacy metafield type, the anonymizer keeps the original type name and applies the value rules for the equivalent modern type. The equivalents are `single_line_text_field` for `string`, `number_integer` for `integer`, and `json` for `json_string`.

A URL path (`/pages/...`) becomes a path token `/URL_<hex>`, so a redirect or a menu link still starts with `/`.

**Opaque:** inside `customAttributes`, `properties`, `note_attributes`, `attributes`, `paymentDetails` and `gatewayDetails` nothing is kept: every string, number and boolean is tokenized. `receipt` and `receiptJson` are replaced whole by one token. Anything kept inside one of these, or in a metafield value whose owner is not a product, variant or collection, fails the run.

**Object keys:** a key that is not a Shopify field name (`scripts/verify/oracle/schema-keys.ts`) becomes a `KEY_<16 hex>` token, everything under it is tokenized, and report paths show it as `?`. A key can be data too, for example a personalization field named after a child.

Everything else is tokenized. A phone becomes a fictional `+1555` number of E.164 shape. Real Shopify phones are E.164 already; a raw phone the engine refuses (not E.164) becomes a valid token, so that customer or order imports in the anonymized copy and not in the raw one, and the customers part can differ between the two copies. That includes names, emails, phones, addresses, notes, tags, line-item properties and note attributes (names and values, `_` names included), return notes, gift card messages and codes, metafield text values (product ones too), authorization codes, tracking numbers and companies, every URL (path included), `token`, `cart_token` and `checkout_token`, tax and shipping line titles, discount codes and titles, and the shop name. A gift card's last characters become 4 hex characters, because the importer needs exactly 4 (`src/importer/bulk.ts:410`).

There is no second pass: every field on the tokenize side is replaced whole, and keep-list fields are never rewritten. A customer named Rose leaves the handle `rose-gold-necklace` and the SKU `ROSE-GOLD-01` alone. A zip `10234` leaves order `#10234` alone. A last name Sale leaves the transaction kind `SALE` alone. A store whose tags include `kids`, `custom`, `SALE` or `PAID` no longer fails the run; the tags themselves are tokenized, like every tag. The tests pin all of these.

Before anything is written, every run checks four things. If any check fails, the run exits 1 and **writes nothing**:

- **Coverage:** every leaf path of the input must have a status: kept, tokenized or dropped. `anonymize-report.json` lists every path with its counts.
- **Nothing kept where nothing may be kept:** the opaque containers and personal metafield values above.
- **Facts:** every keep-list value of the input (`businessFacts`) must be unchanged in the output.
- **Leak scan:** this reads the output on its own. Every string must be token-shaped or pass the keep-list (key and shape) itself. Every object key must be a Shopify field name or a `KEY_` token. A JSON number outside the number keys fails, and so does a collected email, phone or name in a kept id, date, amount or order-name field. A kept metafield value of 7 to 15 digits also fails if its digits match all or the last ten digits of a phone the anonymizer tokenized. The scan reports field paths and counts, never values.

On success the anonymizer writes the data files, then `anonymize-report.json`, then `MANIFEST.json` last. The manifest holds the anonymizer version, every file's sha256 and record count, and the report's sha256. The report's `catalogReview` holds counts only (it travels with the fixtures); the lists are printed only to the terminal by `--catalog-review`: `flagged` (every kept catalog string equal to or containing, case-insensitively, a tokenized name, a value from line-item properties, attributes or a note, or any value tokenized on a personal record or its metafields; a remembered whole value of 4+ characters also matches as a substring), `metafields` (kept metafield values as `namespace.key = value`) and `metafieldKeys` (kept keys by owner), `metafieldNamespaces` and `conditions` (kept smart collection conditions); the report must have every top-level key the anonymizer writes (`schema` 2, `anonymizerVersion`, `renumber`, `salt`, `files`, `records`, `coverage`, `coverageComplete`, `catalogReview`, `businessFacts`, `leakScan`) and exactly these seven review keys, each a whole number from 0 to 1,000,000 (every other count in the report is a whole number from 0 to 999,999,999); besides every distinct kept catalog string with its count, and the ones equal to a tokenized name, email or phone (`equalToAName`).

**Salt:** 32 random bytes, written outside the output directory into a sibling directory `<out>.private/salt.key` (directory mode 0700, file mode 0600). Pass `--salt-file <file>` to reuse a salt so two runs agree; that file may not be inside `--out`. The salt is never printed. Never copy it with the anonymized files: with it, a guessed value can be checked against a token. Beware that `cp -R anon*` also copies `anon.private/`. Copy `anon/` by its exact name.

**The oracle's gate:** `pnpm verify oracle` refuses with exit 2 before it creates its output directory or any database, unless the fixtures directory:

- is not a `.private` directory, and every entry in it is a regular file listed in `MANIFEST.json` (no symlink, subdirectory, `.git`, unlisted file of any name or extension, or salt);
- has a version 7 `MANIFEST.json`, and every listed file and the report match their sha256;
- has a report that says clean (leak scan, coverage and facts);
- **passes the leak scan again, run by the gate on the data files themselves.** A raw file swapped in with a recomputed manifest fails here;
- holds no file named like a salt (`salt.key`, `*.salt.key`, `*.private`, any case), even one `MANIFEST.json` lists;
- has a report that holds only counts, booleans, known labels, known type names and coverage paths of Shopify field names (`reportScan`, run on the whole report; a report edited to add a name is refused even with its hash recomputed);
- has no `.DS_Store`. The anonymizer never writes one and its content cannot be checked, so the gate refuses any `.DS_Store` in the fixtures directory with "delete it" (Finder recreates it when the folder is opened, so delete it just before the run). A `.DS_Store` in the raw export is still ignored.

The oracle refuses older manifests. Regenerate anonymized fixtures made before version 7.

**What the gate protects against: accidents, not an adversary.** Some keep-list shapes can hold a phone number by design: digits under `customerId`, `legacyResourceId` or `amount` (a count key keeps at most 7 digits, never negative; on a product, variant or inventory record, `inventoryQuantity` and a stock level's `quantities[].quantity` keep at most 9 digits and may be negative (Shopify sends oversold stock as negative), since 1,000,000 and more is a common "unlimited stock" value), and an order name such as `#5551234567`. The anonymizer never puts a person's value there, but the gate's leak scan does not have the anonymizer's list of tokenized names, so it would accept a crafted raw file made only of those shapes. The manifest and the leak scan catch a raw or edited file by mistake; they do not stop someone who sets out to defeat them.

The gate's reasons name files, field paths and counts, never content. Difference rows and notes name customers by the export's id; a catalog difference row shows a metafield value only as a short sha256 digest, in the row and in the filter key. `REPORT.md` shows no tail of the import log, because the importer quotes values it refuses; that log stays in `logs/`.

## Adding the real export: a checklist for a person

1. Request the export from Shopify. Use bulk operations for orders (with line items, refunds, transactions, fulfillments, shipping lines, returns and agreements), customers, products (with variants and metafields), collections, discounts and gift cards. Save the shop's timezone and currency as `shop.json`, a `Shop` record with `ianaTimezone` and `currencyCode`.
2. Put the raw files in `<root>/raw/` (for example `$ARCHWAY_ORACLE_DIR/raw/`) on a trusted local workstation outside every git checkout. Never copy raw exports to a shared server or into any repository.
3. **You, a person, run** `pnpm verify anonymize --in <root>/raw --out <root>/anon --catalog-review` from the repository on that local workstation. Never ask an agent to run it: it prints raw catalog strings to the terminal. It writes nothing. It prints every catalog string that would be kept as it is, with counts, every kept metafield key and value, every kept metafield namespace, and every kept smart collection condition (numbers included), and flags catalog strings that may hold a customer's value: equal to or containing, as a whole word, a customer's name, a line-item property value, a word of a note, or any text from a customer, order, draft order or their metafields (two-letter names included); containing such a value of 4+ characters anywhere; or, for a name written without spaces (Chinese, Japanese, Korean, Thai), containing it anywhere. The flags help you look; they do not find every name. A name split differently, misspelled or transliterated is not flagged, so read the whole list. Two known misses: a Chinese name split across `lastName` 王 and `firstName` 芳 with no `displayName` is not flagged inside 王芳的杯子 (each part is one character), and a name inside a CJK sentence, such as the note 送给李娜, does not flag 李娜的杯子 (the note is remembered whole, and CJK has no spaces to split words on).
4. **Review that list. This is the one risk the tool cannot close on its own.** Personalization apps often create a hidden product or variant per order, with the child's name as the variant title or option value ("Book for Ottoline", option "Ottoline"). Catalog strings are kept so the catalog comparisons work, so such a name would travel. Read every flagged line, and skim the rest: a name that never appeared in a customer field cannot be flagged. If you see one, stop: remove or rename those products in a copy of the raw export, or extend the keep-list rules with a test, and run step 3 again.
5. Run `pnpm verify anonymize --in <root>/raw --out <root>/anon`. If it exits 1, nothing was written: read the paths it lists, fix the keep-list or the export, add a test, and run again. On success, read `anonymize-report.json`: check that every `coverage` path marked `kept` is an id, date, amount, count, enum, code or catalog field. The run already fails when anything is kept inside properties, attributes, receipts or personal metafields.
6. Only then run the oracle: `pnpm verify oracle --money --analytics --catalog --customers --fixtures <root>/anon`. It refuses fixtures that fail the gate. Then read `REPORT.md`. It holds tokens, ids, numbers and the catalog strings the export keeps (product handles, and option values in the collection filter keys, for example a variant option "Wilhelmina" if one is kept); metafield values appear only as a short sha256 digest. So treat it like the catalog review: it is fine to share once the catalog review was clean.
7. Keep `<root>/anon.private/` (the salt) with the raw export, never with the anonymized copy. Delete the raw export when sign-off is done.

## What each part compares

All parts load the fixtures through the engine's importer: `scripts/import-shopify/cli.ts import --bulk ...` against `src/server.ts`, the path a merchant's import takes. They read the engine only through its public interfaces. Each part seeds a throwaway shop. The import child receives that shop's admin key in the environment variable `ARCHWAY_ADMIN_TOKEN`, its documented input. The key is never written to a file, and `VERDICT.json` redacts it. The comparisons run inside the oracle's own process and need no variable.

- **money:** for every order, `GET /admin/v1/orgs/:org/orders/:number` against the export:
  - `totalPriceSet` against `totals.totalMinor`, `totalTaxSet` against `taxMinor`, `totalDiscountsSet` against `discountMinor`, `totalShippingPriceSet` against `shippingMinor`.
  - `totalRefundedSet` against `refundedMinor`.
  - `netPaymentSet` against `capturedMinor - refundedMinor`.
  - `currentTotalPriceSet` against `currentTotalMinor`.

  Each difference is one row: order name, field, Shopify, engine, difference. An order the engine lacks is one row. Then it runs `scripts/check-invariants.ts`, which must report 0 violations. Then it runs `base.cm_money_rule_rows(null, null)` when the database has it, which must return 0 rows. When the database does not have it, that part is `skipped: ledger rules not present` and the run is incomplete.
- **analytics:** `GET /reports/sales` (`src/reports/reports.ts`) with `interval=day` and `interval=month`, over the export's date range, in the shop timezone. It is compared with the same metrics computed from the export's rows (`salesEvents` in `scripts/verify/oracle/model.ts`), using the Shopify semantics below.
- **catalog:** every product through `GET /products?handle=`: imported, variant count, variant prices, metafield values. Then for every collection, one query per filter set through the Storefront GraphQL endpoint (`collection.products(filters:)`): none, availability true and false, two price bands, every option value, every product metafield value, and one combination. The handles must equal an independent filter over the export (`filterCollection`). Bundles are a skipped part: `src/importer/bulk.ts` reads no bundle components.
- **customers:** every customer through `GET /customers?q=<email>&includeStats=true` and `GET /customers/:id`. It compares `numberOfOrders` against `ordersCount`, `amountSpent` against `totalSpentMinor`, tags, email marketing state against `acceptsMarketing`, and the address count (deduplicated as the importer does). Then the erasure check:
  - It picks the customer tagged `oracle-erase`, else the one with the most orders. Tags are tokenized, so on anonymized fixtures it is the one with the most orders.
  - It snapshots every order's money fields and the sales report (day and total).
  - It erases the customer through `POST /customers/:id/privacy/redact`. When the engine answers 409 because an order is still to ship, it sends again with `force: true`, the operator's answer.
  - It snapshots again and requires every number to be unchanged. The customer must read as redacted and their orders must no longer carry the email. Then the invariants must report 0 violations.

### The Shopify sales semantics the oracle encodes

- A sale is an order that is neither cancelled nor voided. It is dated by `processedAt` in the shop timezone, so day boundaries move with daylight saving time.
- Gross sales is unit price × quantity, less any tax the price includes (`taxesIncluded`). Discounts are the line discount allocations. Shipping and taxes are the order's, with shipping tax counted as tax.
- **Gift card lines are not sales.** A gift card sale is deferred revenue, a liability. Redeeming the card is a payment, so the redeeming order's lines are ordinary sales.
- **A line an order edit added is sold on the edit's `happenedAt`** (an `OrderEditAgreement`), not on the order date.
- **A refund is dated by its own `createdAt`**, not by the order date. Its line subtotals are returns. Its line and shipping tax come off taxes, and its refunded shipping comes off shipping. A refund that names no lines is all returns. A refund is an order's child row or an entry in the order's own `refunds` list, as a bulk export nests it.
- **A return fee is its own figure** (`return_fees`), on the refund's `createdAt`. Shopify's sales report says return fees are "the value that you charge your customers for returning goods ... This doesn't include the returned item value", and adds fees to total sales. The fee of a refund with a RETURN line that paid something is what its RETURN lines and shipping name (with their tax when tax is added on top) less `totalRefundedSet`. A refund that paid nothing is an even exchange (#1027). The refund's returns, taxes and shipping are still what it names. An engine report without `return_fees` reads as 0.
- **A return with exchange and no refund**, on the return's `createdAt`: the returned lines are a return and the exchange lines are a gross sale, each with its tax. Net is zero for an even exchange.
- Net sales = gross − discounts − returns. Total sales = net + shipping + taxes + return fees.
- "zsh lines" (zero-sum rows): the term appears nowhere in this repository (searched `docs/`, `src/` and the whole tree on 2026-12-10), so the oracle does not guess at it.

## The export shapes this oracle assumes

All of them are Shopify Admin GraphQL bulk-operation JSONL: one object per line, and children carry `__parentId`. That is the shape `src/importer/bulk.ts` reads (`readBulkLines`, `src/importer/bulk.ts:44`, children at `:58`), and `scripts/import-shopify/cli.ts --bulk` hands it to `readInputs` (`src/importer/files.ts:13`, bulk files at `:25`).

| Record | Fields the oracle relies on | Where the importer reads them |
| --- | --- | --- |
| `Product` and `ProductVariant` children | `handle`, `title`, `status`, `isGiftCard`; variant `price`, `sku`, `inventoryQuantity`, `inventoryPolicy`, `selectedOptions`, `inventoryItem.tracked` | `src/importer/bulk.ts:92-119` (variants `:96-107`) |
| `Metafield` children of a product | `namespace`, `key`, `type`, `value` | `src/importer/bulk.ts:117` |
| `Collection` | `handle`, `products` (handles) | `src/importer/bulk.ts:370-380` |
| `Customer` | `email`, `firstName`, `lastName`, `phone`, `defaultAddress`, `addresses`, `tags`, `note`, `emailMarketingConsent.marketingState` | `src/importer/bulk.ts:122-139` |
| `Order` | `name`, `number`, `email`, `currencyCode`, `processedAt`, `displayFinancialStatus`, `taxesIncluded`, `cancelledAt`, `totalPriceSet`, `totalTaxSet`, `totalDiscountsSet`, `totalShippingPriceSet`, `discountCodes`, `shippingAddress`, `billingAddress` | `src/importer/bulk.ts:142-217` (totals `:147` and `:209`, status `:182`, number `:213-215`) |
| `LineItem` children | `title`, `variantTitle`, `sku`, `quantity`, `originalUnitPriceSet`, `discountAllocations`, `taxLines`, `isGiftCard` | `src/importer/bulk.ts:154-166` |
| `Refund` children | `totalRefundedSet`, `createdAt`, `note`; `refundLineItems` (`lineItem`, `quantity`, `restockType`, `subtotalSet`, `totalTaxSet`) and `refundShippingLines` (`subtotalAmountSet`, `taxAmountSet`), read by `refundDetail` | `src/importer/bulk.ts:181` |
| `Fulfillment` children | `status`, `trackingInfo`, `fulfillmentLineItems` | `src/importer/bulk.ts:168-178` |
| `ShippingLine` and `OrderTransaction` children | `originalPriceSet`, `taxLines`; `kind`, `status`, `gateway`, `amountSet`, `paymentId` | `src/importer/bulk.ts:185-197` |
| `DiscountCodeNode` | `codeDiscount` with `codes` | `src/importer/bulk.ts:236-329` (codes `:304`) |
| `GiftCard` | `lastCharacters` or `maskedCode`, `initialValue`, `balance`, `note` | `src/importer/bulk.ts:409-419` |

These records and fields are Shopify's own, but the importer does not read them. The oracle reads them only to compare:

- `Order.currentTotalPriceSet`, `netPaymentSet` and `totalRefundedSet`.
- `Customer.numberOfOrders` and `amountSpent`.
- `Return` (with `returnLineItems` and `exchangeLineItems`).
- `OrderEditAgreement` (with `happenedAt` and `sales`).
- `LineItem.customAttributes`.
- `ProductVariant.productVariantComponents`.
- `DraftOrder`, which the importer skips as an unsupported record type (`src/importer/bulk.ts:79-81`).
- `shop.json` (`ianaTimezone`, `currencyCode`).

The synthetic export (`scripts/verify/oracle/synthetic.ts`) uses these shapes. A real export must be checked against them before its oracle results are trusted.

## What the synthetic run found (2026-12-10, engine at `2d60c21a` plus this tooling)

These are differences between the engine and Shopify's numbers, not tooling errors. Each is a candidate for Stage 2 work.

- **money:** the tax-included order (#1002) imports with tax 0 where Shopify says 933. `importOrder` derives tax as total − (gross − discount + shipping) (`src/importer/writes.ts:221`). The bulk record carries the tax (`totalTaxSet`, `taxLines`, read at `src/importer/bulk.ts:208`), but an order row has no included-tax amount and `db/0001_core.sql:541` requires total = subtotal − discount + shipping + tax. Storing 933 would need a change to how orders store tax (src/orders, src/money). `src/importer/tax-included.test.ts` holds the case as a todo. The engine's current total ignores refunds, so a refunded order has `currentTotalMinor` = the original total where Shopify's `currentTotalPriceSet` is net of refunds (#1003, #1004, #1017).
- **analytics:**
  - The engine counts a gift card sale as gross sales. Fixed (`src/reports/reports.ts`, tests in `src/reports/gift-card-sales.test.ts` and `src/collect/mq7b-analytics.test.ts`):
    - A line whose product is a gift card is out of gross sales, discounts and units in sales over time, by channel, by discount and by product. The order ledger takes what it was sold for off what was charged, so the reconciliation holds.
    - Its share of the order's discount (a card sold below face value: Shopify's gift card discount) is out of discounts too. In sales by discount, each order's gift card discount is split over its discounts by the running-sum rule, so a code's row agrees with the totals. `rows_reconcile` checks that the rows' discounts add up to the totals' discounts.
    - A refund line on a gift card line is no return: its amount, less its tax, is out of returns, out of the quantity returned, out of sales by product, and off the ledger's refunded figure. A refund that names no lines (an amount only) cannot be split, so all of it still counts as a return.
    - The briefing (`src/collect/metrics.ts`) leaves gift card lines out the same way, with the same SQL (`giftCardSoldOf`, `giftCardReturnedOf`), so it still equals total sales.
    - An imported line is a gift card only when the importer links it to the gift card product (by SKU, `src/importer/writes.ts`). The importer does not read `LineItem.isGiftCard`.
  - Gift cards, recorded and not fixed:
    - The pricing engine (`crates/pricing`, protected) can discount a gift card line: a 10% code puts 2.50 of its 3.50 on a 25.00 card (`src/reports/gift-card-sales.test.ts`). The review reports it can tax one too; that was not checked here. Shopify does neither. The tax on a gift card line stays in taxes, on the sale and on its refund.
    - An order of gift cards only still counts in orders and in average order value. Whether Shopify counts it there is open.
    - Redeeming a card is a payment, not a sale reversal, so the reports never take it off sales: the redeeming order's lines are ordinary sales at their full value.
  - It sells an edit's added line on the order date.
  - It counts a whole refund, tax and shipping included, as returns, because the importer carries only the refund's total.
  - It does not see a return with exchange.
  - It counts a tax-included price as gross with no tax.
- **catalog and customers:** no differences on the synthetic export. Bundles were not compared.
