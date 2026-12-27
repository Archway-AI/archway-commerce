# Customers admin: what is built, and where it differs from Shopify

Routes are under `/admin/v1/orgs/:orgId`. Every write is a governed action (`src/governance/actions.ts`): an `Idempotency-Key` replays the first
answer, every row carries `org_id`, and a customer of another shop answers 404. Refusals are `{ error, userErrors: [{ field, message, code }] }`.
Admin GraphQL does not exist in this base, so the Shopify mutations are REST routes with the same input shapes.

| Item | Route | Action (level) | Outbox topic |
|---|---|---|---|
| Create, edit | `POST /customers`, `PATCH /customers/:id` | `cm.customer.create`, `cm.customer.update` | `customers/create`, `customers/update` |
| Address book | `POST/PATCH/DELETE /customers/:id/addresses[/:addressId]`, `PUT .../default-address` | `cm.customer.address_*` (2) | `customer_addresses/create\|update\|delete` |
| SMS consent | `PUT /customers/:id/sms-marketing-consent` | `cm.customer.sms_consent_update` (2) | `customers/sms_marketing_consent_update` (`customers_marketing_consent/update` on Shopify webhooks) |
| Tax exemptions | `POST/DELETE /customers/:id/tax-exemptions`, `GET /tax-exemptions` | `cm.customer.tax_exemptions_add\|remove` (2) | `customers/update` |
| Invite | `POST /customers/:id/send-invite` | `cm.customer.send_invite` (1) | `customer_invites/create`, `customers/update` |
| Merge | `POST /customers/merge`, `GET /customers/merge-preview`, `GET /customer-merge-requests/:jobId` | `cm.customer.merge` (1, approval) | `customers/merge`, `customers/delete`, `customers/update` |
| Timeline | `GET /customers/:id/timeline`, `POST /customers/:id/comments` | `cm.customer.comment_add` (2) | `customers/comment_added` |
| Store credit | `GET /customers/:id/store-credit`, `POST .../store-credit/credit\|debit` | `cm.customer.store_credit_credit\|debit` (2, over 49.99 to 1, money) | `store_credit/credit`, `store_credit/debit` |

Level 1 means a person approves (the owner key approves its own request). Level 2 means the action runs and is reported.
Migrations 0608 to 0614 belong to this lane.

## Departures from Shopify

- **Email is required.** A customer without an email (phone only) cannot be created. Orders and sign-in key on the email.
- **No customer metafields.** Merge has none to move.
- **Account state** is computed, not stored: ENABLED when the customer signed in with a verified email, INVITED when an invitation is on record, otherwise
  DISABLED. DECLINED never happens, because the invitation has no decline link.
- **Invitation email** goes through the shop's own email path (`src/email/deliver.ts`, topic `customer_invites/create`), to the customer's own address, from the
  shop's sender, and only if the recipient allow-list permits it. With no sender configured the invitation is recorded (`email_status = not_configured`) and no mail is queued. The answer says
  `emailQueued: false`. Only `email.subject` and `email.customMessage` are taken; `to`, `from`, `bcc` and `body` are refused.
- **SMS consent** has states SUBSCRIBED, UNSUBSCRIBED and PENDING and opt-in levels SINGLE_OPT_IN, CONFIRMED_OPT_IN and UNKNOWN. A customer needs an E.164 phone. Nothing sends a text.
- **Merge**
  - The kept customer follows Shopify's documented order: the email override; an ENABLED account; subscribed email consent; an INVITED account; `customerTwoId`.
  - It keeps its own email and consent. Consent is never widened: the other customer's consent rows move across as history only.
  - Orders, draft orders, subscription contracts, addresses (identical ones are dropped), staff comments, privacy requests and store-credit rows move. Tags are the union; the region tax exemptions are the union; `taxExempt` is the kept customer's.
  - Blockers: a redacted customer, an unfinished privacy request, an unsent gift card email, subscription contracts on both, a note that differs on both with no `overrideFields.note`, and more than 250 tags with no `overrideFields.tags`.
  - Gift cards are not tied to a customer here, so Shopify's gift card blocker only covers the pending gift card email. Shopify's `COMPANY_CONTACT`, `CUSTOMER_PAYMENT_METHODS`, `MULTIPASS_IDENTIFIER` and `DELETED_AT` cannot happen in this engine.
  - It runs in one transaction, so the job is `COMPLETED` at once; there is no `IN_PROGRESS` or `FAILED`.
  - The sign-ins of the deleted customer end, and a cart it had verified becomes a guest cart.
  - Merge contract, checked on 2026-12-07 against shopify.dev (Admin GraphQL 2026-10 pages for `customerMerge`, `customerMergePreview`, `customerMergeJobStatus`, `CustomerMergeErrorCode`, `CustomerMergeRequestStatus`, `CustomerMergeError` and the preview field objects; the `customers/merge` payload from the Admin REST webhook reference page): the merge answer is `{job: {id, done}, resultingCustomerId}` with userErrors `{field, message, code}` using Shopify's codes; the preview is `{resultingCustomerId, customerMergeErrors, defaultFields, alternateFields, blockingFields}` with Shopify's field names (lists of orders, draft orders, discounts and gift cards are counts); the job status is `{jobId (the UUID), status, resultingCustomerId, customerMergeErrors}`; the webhook payload is `{admin_graphql_api_customer_kept_id, admin_graphql_api_customer_deleted_id, admin_graphql_api_job_id, status, errors}`. The webhook page only shows the failed example (job id null); the completed payload is built from the same keys with `status: "completed"` and `errors: []`, which the page does not show. The `customers/delete` payload was not re-checked.
  - Shopify's `CustomerMergeErrorFieldType` includes `STORE_CREDIT`: Shopify refuses to merge customers that have store credit. Here a merge moves the ledger rows to the kept customer and adds the balances (see the store credit section), so `STORE_CREDIT` is never returned. This is a deliberate departure. The `customerMergePreview` connection fields (`orders`, `giftCards` and so on) and `MERGE_IN_PROGRESS`, `COMPANY_CONTACT`, `CUSTOMER_PAYMENT_METHODS`, `MULTIPASS_IDENTIFIER`, `DELETED_AT` are not produced either, because this engine has no such state.
- **Phone and consent.** Consent to texts is for one number. Changing or removing the phone number (a profile edit, or a merge that takes the other customer's number) ends a standing SMS consent: an UNSUBSCRIBED row is written and the new number needs its own consent.
- **Retries.** The planners check the shape of a request and that the customer exists in this shop (a missing, other-shop or erased customer is refused at once, so it never sits in the approval list); a retry with the same `Idempotency-Key` after a merge or a redaction passes that check and is answered with the first result.
- **Chained merges.** When customer A was merged into B and B is later merged into C, the merge record of A now names C as the kept customer (so a redaction of C reaches A's events). The first job's status therefore reports C. A retry of a send-invite after the customer was merged answers 404, because a merge removes the removed customer's invites.
- **The address holder at write time determines ownership (migrations 0622 and 0623).** `cm__customer_emails` records, per customer and address, from when to when the customer held it. A trigger on `cm__customers` writes it in the transaction that changes the email, so only an executed create, change or merge counts: a refused or failed update (a 409) leaves nothing, and an address named only in a failed request is not the person's. Labels resolve a structured email to the holder when the row was written, not today's holder: the trigger at the moment of the write, the backfill at the row's `created_at`, so an upgraded database labels old rows by who held the address then. Each row also records an owner (`subject_owner_id`): the one customer it is about by its own references (a customer id, then an order, a draft, a record of an order), else the holder of its address then, else none. Erasure wipes every personal field of a row the person owns (a draft for them with another customer's contact address loses its name, street and note in the request, receipt and event too); from a row they only share with its owner (their address is in someone else's row) it removes only their own values, and a receipt of such a request that holds their address keeps only the redaction marker. An address matches a row only if the person held it when the row was written, or if nobody did and the person was the next to hold it (a draft or cart made with an address before the account that holds it existed; the person's own erasure takes it, their data export never lists it); a row written after they gave the address up, or an address nobody ever held, is no one's. Suppression (`cm__redacted_emails`) covers only the address they hold when erased (and merged-away addresses nobody else holds): an address they gave up earlier is never blocked. Rows about the shop itself (its details and settings, staff preferences, keys, webhooks, locations, delivery zones, the webhook-removed notice: `cm_about_shop` in 0623) are told apart by their kind, not by comparing with today's shop addresses: they label no one, carry no addresses and are never erased. A customer whose address is also a shop or staff address is a customer like any other: rows recorded as theirs are erased and the address is suppressed; the shop rows stay. An address the shop used earlier is not given to the next customer who takes it. The history of an erased customer is deleted with them. A reassigned draft's create-time request, receipt and event belong to whoever owned the draft then, so erasing that customer still removes them (the reassigned draft itself and every later row are the new customer's). **Carts and drafts record their holder (migration 0622).** When a cart's `buyer_email` or a draft's `email` is written or changed (compared lower case and trimmed), a trigger records `email_written_at` and `email_holder_id`, the customer who held that address at that moment. Erasure takes a cart or draft by that recorded holder; one written when nobody held the address follows the prospect rule below at `email_written_at`, not at `created_at`, so a cart or draft opened before a handover and given the address after it is the new holder's. A draft given to another customer by id takes that customer's address; completing a draft whose address was erased and is held by no live customer is refused (409). A storefront checkout does not check the erased addresses yet. **Erasure and a writer at the same moment.** Erasure locks the drafts and carts it takes as it reads them and repeats the ownership test where it wipes them, so one that a writer gives to another customer meanwhile is left alone; a draft written for a customer by id shares that customer's row lock, so giving a draft to a customer whose erasure is running waits for it and is then refused (409). The four writers that hold a draft row and a customer row take the customers first, in id order, and the draft after: erasure (the customer, then the drafts that are theirs), a merge (both customers in id order, then their drafts), an update of a draft (a share lock on the customer it names and the one the draft had), and a completion (a key-share lock on the draft's customer and on the holder of the draft's address, the customer the order is made for), so none of them holds a draft while waiting for a customer another holds. Creating a draft shares the customer it names before it inserts the row, and deleting one takes only the draft. Erasures go one at a time per shop (an advisory lock at the top of the erasure, taken before any row, that no writer takes), so two erasures whose records name each other (a draft of one carries the other's address) cannot deadlock. **Nothing is stamped with a person while their erasure runs.** Every writer that puts an address on a draft or cart, or that records a governed request naming a person, takes the customer row of the address's holder (and of any customer it names) with a key-share lock, in id order, before the row it writes (`lockHolders` and `lockCustomersOf`, src/customer/holders.ts): a create or update of a draft, the cart write (and a cart bound to a customer by a session), the request ledger's insert, the importer's customer lookup. The erasure holds the customer row from its start to its commit, so the writer either commits before the erasure reads (and is erased with the rest) or waits and writes after it, when nobody holds the address and the row is stamped with nobody. A writer waits at most the row-lock timeout (5 s, then a 500). If the address changes hands while a writer waits for the lock, it answers 409 and the request is sent again. A governed draft write (create or update) reads its stored parameters again after it has the locks, so what an erasure scrubbed while it waited is not written back; when the erasure took the parameters whole it does not run: it fails with a 409 and writes nothing. An outcome that arrives for a request naming an erased customer (the write ran, the erasure ran, then the outcome was stored) keeps its status and not its body. A leftover from before this rule that is still stamped with an erased person is swept by erasing them again (by their id, which changes nothing else), and is never nobody's: the data export and another person's erasure do not take it. Assigning a customer to a draft or binding a customer to a cart stamps the row with that customer, so a repeat erasure of the previous holder does not take the new owner's address. **The erasure lock:** an erasure waits for the one ahead of it for 10 s (`ERASURE_LOCK_WAIT_MS`), longer than a row lock; when that runs out it answers a retryable 409 ("another erasure of this shop is still running; nothing was changed"), the request stays approved and unclaimed (it is not failed, and its outcome is not unknown), and sending the same request again runs it. Rows they only share with another customer lose their ids but not an address the history no longer holds. Rows they only share with another customer lose their ids but not an address the history no longer holds. A completion whose draft was erased after it read it (the erasure takes the address off the draft and does not move its version) is refused with a 409 and makes no order. A shared request's parameters are scrubbed by who held an address when the request was made, its outcome, result and queued Base report by who held it when they were written, and each receipt by who held it when the receipt was appended. Labels are resolved at the moment the row is written (the trigger reads `clock_timestamp()`), and what an update adds is resolved at the update. One chosen departure from the plain rule: an address nobody held when a row was written still reaches the customer who held it NEXT, because a prospect's draft or cart written before their account exists has to go with them.
- **Erasure finds copies by the subject recorded at write time (migration 0623).** `cm__gov_requests` and `cm__outbox` carry `subject_customer_ids` (a trigger sets it when a row is written, from the customer ids, order and draft ids and emails its parameters, outcome or payload name). Erasure reads that array for the customer and every customer merged into them, so a request made under an old email, or an event with no customer id in it (a draft's), is still found. Erasure finds a row by an address through `subject_emails` (the same triggers keep the row's structured email values there, lower case), and both columns have GIN indexes, so the lookups are separate indexed queries, not one scan of every row's text (on 200k outbox rows and 100k requests an erasure takes about 0.1 s, from 0.4 s before). The address match applies only to rows with no subject label; there is no text scan. Erasure sets `subject_emails` again after it scrubs a row, so an erased address does not stay in that column. The backfill labels a row whose text names a surviving id, legacy id or current email. It cannot label a row that names only an address the customer no longer has and nothing else, or a row whose parameters an earlier erasure had already replaced. Erasure also: covers drafts by customer id, by email (any case) or by the order they became; scrubs every outbox event about the person, their orders or their drafts by owner rule, for a customer with no orders too, with camelCase and snake_case keys alike (`customer_note` included); nulls stored webhook delivery bodies for those events (a retry renders the scrubbed payload); scrubs queued Base outcomes before they are sent; and replaces approver notes, receipt notes, refund reasons, gift card notes and custom draft line titles. Matching is exact and structured: an address is matched by equality (case-insensitive, trimmed) in an email field (`email`, or a key ending in `_email`, snake_case or camelCase), never as a substring and never in free text such as a note. The erased person's addresses are the current one, the merged-away ones, the ones in their own write history (their `customers/*` events and `cm.customer.create` and `update` requests) and the ones their orders carry, less any address another customer holds now. A draft is wiped only when it belongs to the erased customer, or belongs to nobody and carries one of those addresses or became one of their orders; a draft reassigned to another customer is theirs. A row recorded for another customer is never matched by address. A row recorded for the erased customer and another (a reassignment, a transfer) loses only the erased person's own values: their addresses in email fields and their customer record; its stored webhook body is dropped only if it holds one of their addresses as a value, and its pending email is not cancelled. A held request that names an order by number (`idOrNumber`) is recorded as the order's customer's. Receipts may only change to the redacted markers (`{"redacted": true}` for `detail`, `[redacted]` for `note`).
- **Merged-away emails and redaction.** The merge record keeps the removed customer's email until the kept customer is erased (migration 0616). The erasure adds it to the redacted emails, scrubs it from carts, login codes and provider payloads, and clears the column. Two limits: a merge made before migration 0616 has no stored email and cannot be backfilled, so redaction cannot reach that email; and the stored `removed_email` is held data about the person, but the privacy data-request export does not list it as such. An email that a live account holds again (a new account made after the merge) is left out of the erasure, because that account is another record.
- **Known limits.** A merge that commits between a paid checkout's customer lookup and its order insert makes that order insert fail on the foreign key; the payment webhook is retried, and the retry creates a customer for that email. A pending sign-in code
  for the merged-away customer's email creates a fresh customer for that email when used. Migration 0613 builds an outbox index without `CONCURRENTLY` (the migration runner uses one transaction); on a very large outbox run it in a quiet period.
- **Store credit topics** `store_credit/credit` and `store_credit/debit` are Archway's own names. Shopify has no webhook for them.
- **Store credit currency.** Set `creditAmount.currencyCode` or `debitAmount.currencyCode` to adjust a customer's account in that currency. Omit the code to use the shop currency. Only the current shop currency can open a new account. Other currencies without a ledger for this customer return `MISMATCHING_CURRENCY`.

## Which tax exemption the checkout honours

Only the boolean `taxExempt` flag, and only when all of these hold (`src/pricing/load.ts`): the cart is bound to a verified sign-in session, the customer has `taxExempt = true`,
and the shop's tax mode is `stripe_tax`. Then the cart is priced with tax mode `none` and the paid order must belong to the same customer. Draft orders also zero the tax for a `taxExempt` customer (`src/orders/drafts.ts`).
In a shop that types its tax by hand (tax mode `none`), an exempt draft holds tax 0 and keeps no other figure. An update that ends the exemption (the
draft's `taxExempt` set to false, or the draft given to a customer who is not exempt) must send `taxMinor`, 0 included. Without it the update is
refused with 409 and nothing is saved, so the draft never drops back to tax 0 silently.

The per-region list (`US_TX_RESELLER_EXEMPTION`, `CA_BC_RESELLER_EXEMPTION`, `EU_REVERSE_CHARGE_EXEMPTION_RULE`, and the other Shopify values) is **recorded and shown only**. It changes no price.
Making a region exemption change the tax for a destination in that region needs a Stripe Tax change (a customer tax-exempt status or a tax ID on the Stripe customer, per destination),
which this lane did not build.

## Store credit is a ledger

`cm__store_credit_entries` holds signed rows: a credit is positive and may expire; a debit is negative and is written as one row for each credit it takes from (`credit_id`). There is no balance column.
A debit takes from the oldest credit that has not expired when it is written. What is left of a credit is its amount plus the debit rows that name it, and the balance is what is left of the credits that have not expired now.
Nothing depends on the order or the clock time of the rows, so a merge can move a customer's rows to another customer without changing either balance, even after a credit expires.
A database trigger refuses any edit, delete or truncate of a row. The one allowed change is the owner of a row, which a merge uses (the same holds for consent history rows).
A debit is checked inside a transaction that holds the customer row lock, so two debits cannot spend the same credit. The governance request (`request_id`) says who asked, who approved and why.

### An erased customer's store credit

The rows stay when a customer is erased. A row holds a kind, an amount, a currency, an expiry and ids, and no personal data; the books need them, and an erasure that removed them would change the shop's liability. The erased customer cannot use the balance: the credit and debit actions refuse a redacted customer with 404, checkout does not redeem store credit, and the sign-in that would reach it is gone. Whether the shop owes the person the balance back, and how, is a decision for the owner and is not built (a person-only action that zeroes the balance with a closing row is the follow-up if the owner wants one). The reason text of a credit lives in the governed request's parameters, which the erasure replaces.

Not built, for a later lane: an agent key has no running limit on store credit it may add (each amount over 49.99 waits for a person, but many small ones do not). A cap per key and day would close it.

### Redeeming store credit at checkout

Checkout supports redeeming spendable store credit (`db/0873`, `src/customer/store-credit-tender.ts`, `src/checkout/store-credit.ts`):

1. **Hold, commit, release lifecycle:** When checkout starts with `use_store_credit` enabled, `holdStoreCreditTender` locks the customer row, reserves non-expired lots in `cm__store_credit_holds` (with frozen lot allocations), and prevents concurrent checkouts or admin debits from double-spending held credit. When the order settles, `finishStoreCreditTender` writes debit entries into `cm__store_credit_entries` (`request_id = checkout:<checkoutId>`) and records a succeeded `store_credit` row in `cm__payment_transactions`. Expiry, failure, or supersession releases the hold.
2. **Verified signed-in customer session only:** Store credit is only offered and redeemed when the cart carries an active, non-revoked, non-expired `verified_session_id` for a non-redacted `verified_customer_id`. Guest emails never access store credit.
3. **Expiry and refunds:** Frozen lot allocations preserve credit that was valid when checkout started even if a lot expires before settlement. Refunding an order paid with store credit credits the customer's store credit ledger back (`expires_at = null`) unless the customer has been erased.
4. **Stripe reduction and zero-balance path:** Partial store credit reduces the Stripe Checkout amount via the tender coupon (respecting Stripe's minimum charge). When store credit (alone or with gift cards) covers 100% of the order total, checkout places the order directly through `placeFreeOrder` without creating a Stripe session.
5. **Customer redaction:** Existing `cm__store_credit_entries` ledger rows remain for accounting (no personal data); pending holds in `cm__store_credit_holds` are released when the customer is erased.
6. **Order payment record and timeline:** Committed store credit writes a `store_credit` transaction in `cm__payment_transactions`, populates `orders.store_credit_minor`, and appears on the order detail payment summary, timeline, and thank-you page.

## Customer segments

Each organization shares its saved definitions. Under `/admin/v1/orgs/{orgId}/customer-segments`, use GET to list segments and POST to create one. GET, PATCH and DELETE on `/{segmentId}` address one definition. PATCH and DELETE require the last observed `expectedVersion`. A stale write returns 409. Successful changes emit `customer_segments/create`, `customer_segments/update` or `customer_segments/delete` with the segment ID and version.

A create request can look like this.

```json
{
  "name": "Repeat subscribers",
  "queryAst": {
    "combinator": "all",
    "predicates": [
      { "field": "email_marketing_state", "op": "eq", "value": "subscribed" },
      { "field": "orders_count", "op": "gte", "value": 2 }
    ]
  }
}
```

Groups use `all` or `any`, with up to four group levels and 20 predicates in total. POST the `queryAst` field alone to `/preview` or GET `/{segmentId}/members` to evaluate a saved definition. Both return `customers` and `total`. Use `first` (1–100, default 25) and `offset` (default 0) to page through matches.

Order counts and spend exclude cancelled orders. Spend sums order totals in shop currency. Missing conversions make spend unknown, so neither threshold matches. Use integer strings for minor amounts beyond the safe JSON integer range. Email consent records distinguish subscribed, explicitly unsubscribed and no decision. The accepted email state `pending` has no matching records in the current consent model.

Erased customers are excluded. Agent keys without `customer_pii` receive hidden definitions and blank personal fields. Name, email and country predicates cannot match for these keys.

## The hosted account portal (`/account`)

Shoppers get server-rendered account pages, so a headless storefront does not have to build them. The code is in
`src/customer/account-portal.ts` and `account-portal-pages.ts`. The routes are mounted by `customerRoutes`.

| Page | Routes |
|---|---|
| Sign in with an emailed six-digit code | `GET /account/login`, `POST /account/login/email`, `POST /account/login/code`, `POST /account/logout` |
| Overview and order history | `GET /account` (`?after=` shows older orders) |
| Order detail, receipt, return link, buy again | `GET /account/orders/:number`, `POST /account/orders/:number/reorder` |
| Address book | `GET/POST /account/addresses`, `POST /account/addresses/:id/update\|delete\|default` |
| Profile (name, phone, email marketing) | `GET/POST /account/profile` |
| Store credit ledger | `GET /account/store-credit` |
| Subscriptions | `GET /account/subscriptions`, `POST /account/subscriptions/:id/pause\|resume\|skip` |

- **Settings.** The portal needs `ARCHWAY_CUSTOMER_SECRET`. Without it, every page answers 503. Sign-in emails use the shop's email settings.
  The "Back to the shop" links use the storefront URL.
- **Shop.** The shop is the verified host's shop, else `?orgId=`, else the shop named in the session cookie. Each is only a hint. The portal
  binds the shop with `bindOrg` before it reads anything, so tenant RLS applies. If the shop's `customerAccounts` setting is `DISABLED`,
  every page answers 404.
- **Session.** A session is a row in `cm__customer_tokens` with client `archway-account-portal`. The browser holds a sealed cookie
  `archway_account` that names the row. The cookie is HttpOnly, SameSite=Lax, path `/account`, and Secure on https. It lasts 12 hours.
  Every request checks the row. A sign-out, a revoked session, an erased customer or a cookie from another shop ends the session at once.
- **Limits and forms.** Sign-in uses the sign-in server's code store and its limits: 20 sends and 20 wrong codes per caller in 10 minutes,
  plus the per-address code limits. A POST from another site answers 403 before anything is read.
- **Page safety.** Pages have no script. Every value is HTML-escaped. Responses send the checkout's strict CSP, `Cache-Control: no-store`
  and `Referrer-Policy: no-referrer`.
- **Writes.** Address and profile changes use the same code as the Customer Account API, so they send the same outbox events. A marketing
  change goes through `recordEmailConsent`. Subscription changes are the Customer Account API's governed mutations. Another customer's
  order, address or subscription answers 404.
- **Buy again.** It makes a new cart with the order's variants that still exist on active products, then redirects to the checkout. A sold-out
  or removed item is left out and named. If nothing is left, the order page answers 409 and no cart is made.

## Not built

Customer metafields, company contacts, payment method writes, a decline link for invitations, and a way to delete a staff comment.

A subscriber's saved cards are read only. Stripe's `payment_method.attached`, `.updated` and `.detached` events keep them, for the Stripe customer of a subscription contract. The Admin GraphQL API shows them as `Customer.paymentMethods`. Each change sends `customer_payment_methods/create`, `/update` or `/revoke`.
