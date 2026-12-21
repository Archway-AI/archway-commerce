---
name: verify-giftcard-holds
description: "Check concurrent gift card holds after changes to hold creation, commit, release, lock order, or ledger constraints."
---

# Verify gift card checkout holds

The model checks every order of operations within its bounds. The product owner must confirm that the rules match the intended behavior.

## What the model checks

- `SingleTerminalEntry` allows at most one closing entry per hold, either `commit` or `release`. The unique index in `db/0019_gift_card_hold_closed_once.sql` enforces this limit.
- `BalanceConservation` requires `balance + capturedSale + openHold == initialBalance` whenever no transaction holds the card lock.
- `NoUnhandledConstraintCrash` checks that neither commit nor release raises PostgreSQL error `23505` after waiting for `lockCard`.
- `NoDeadlock` checks that two checkouts can lock the same two cards without a deadlock.

## Bounds and assumptions

1. One checkout has one open hold on one card. Two callers race to close it with `finishTender`. In `src/checkout/orders.ts`, the caller passes `orderId` under the order lock. In `src/checkout/release.ts`, the caller omits `orderId` under the checkout lock.
2. Two checkouts each try to lock the same two cards through `holdTender` in `src/checkout/start.ts`.

PostgreSQL uses `READ COMMITTED` isolation. `lockCard` takes a row lock on `base.cm__gift_cards` with `FOR UPDATE`. One transaction commits or rolls back both `postGiftEntry` and the `paymentTransactions` insert.

The model excludes partial refunds across cards, card expiration between `holdTender` and `finishTender`, network retries outside PostgreSQL, and Stripe webhook authenticity.

## Run the check

```sh
node scripts/formal/giftcard-holds.ts --variant current
node --test scripts/formal/giftcard-holds.test.ts
```

Each historical variant should fail.

```sh
node scripts/formal/giftcard-holds.ts --variant pre-2ca53e86
node scripts/formal/giftcard-holds.ts --variant pre-fa4b5a5c
node scripts/formal/giftcard-holds.ts --variant unsorted-lock-order
```

## Interpret failures

Compare each step in the counterexample with the SQL statements and lock boundaries in `src/giftcards/tender.ts`. If every step matches, the trace shows a real concurrency bug. Do not weaken the invariant to make the check pass.

If an intentional change added a lock or state transition that the model lacks, update `scripts/formal/giftcard-holds.ts` to match each atomic step.
