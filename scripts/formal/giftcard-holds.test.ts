import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { checkGiftCardHoldModel } from "./giftcard-holds.ts";

const ROOT = new URL("../../", import.meta.url);

describe("formal model: gift card hold closing and lock order", () => {
  test("current design satisfies SingleTerminalEntry, BalanceConservation, NoUnhandledConstraintCrash, and NoDeadlock across all interleavings", () => {
    const report = checkGiftCardHoldModel("current");
    assert.equal(report.ok, true, JSON.stringify(report.violation, null, 2));
    assert.ok(report.statesExplored >= 20, `expected exhaustive exploration, saw ${report.statesExplored} states`);
  });

  test("replays commit 2ca53e86 bug: without db/0019 unique index and re-read, commit and release both close the hold", () => {
    const report = checkGiftCardHoldModel("pre-2ca53e86");
    assert.equal(report.ok, false);
    assert.equal(report.violation?.invariant, "SingleTerminalEntry");
  });

  test("replays commit fa4b5a5c bug: without re-read under lockCard, the waiting closer crashes with 23505", () => {
    const report = checkGiftCardHoldModel("pre-fa4b5a5c");
    assert.equal(report.ok, false);
    assert.equal(report.violation?.invariant, "NoUnhandledConstraintCrash");
  });

  test("replays AB/BA lock-order bug: without sorting card ids in holdTender, two concurrent checkouts deadlock", () => {
    const report = checkGiftCardHoldModel("unsorted-lock-order");
    assert.equal(report.ok, false);
    assert.equal(report.violation?.invariant, "NoDeadlock");
  });

  test("real source files still contain the three modeled guards (sorted locks, re-read under lockCard, closed-once unique index)", () => {
    const tender = readFileSync(new URL("src/giftcards/tender.ts", ROOT), "utf8");
    const migration = readFileSync(new URL("db/0019_gift_card_hold_closed_once.sql", ROOT), "utf8");

    assert.match(tender, /amounts\.toSorted\(/, "holdTender must sort card IDs before locking to prevent AB/BA deadlocks");
    const lockIdx = tender.indexOf("await lockCard(tx, orgId, hold.giftCardId)");
    const rereadIdx = tender.indexOf('inArray(giftCardLedger.kind, ["commit", "release"])');
    assert.ok(lockIdx > 0 && rereadIdx > lockIdx, "finishTender must re-read commit/release ledger entries AFTER lockCard");
    assert.match(migration, /CREATE UNIQUE INDEX (?:IF NOT EXISTS )?cm__gift_card_ledger_closed_once/i, "db/0019 must enforce one closing ledger entry per hold");
  });

  test("the modelled files are the ones the model was last checked against", () => {
    const modelled = {
      "src/giftcards/tender.ts": "812d73e8180fd925d9ef2abb040bc65fc4c0e787985b0737e8865a36274df079",
      "db/0019_gift_card_hold_closed_once.sql": "6a76b48bd8d525e6a393bfcd1a6902310ef1f524bdaeb705f42f21f807176636",
    };
    for (const [file, pinned] of Object.entries(modelled)) {
      const actual = createHash("sha256").update(readFileSync(new URL(file, ROOT))).digest("hex");
      assert.equal(actual, pinned,
        `${file} changed. Walk each step of scripts/formal/giftcard-holds.ts against its locks and ledger writes, update the model if a step ` +
        `moved, run every variant (.agents/skills/verify-giftcard-holds/SKILL.md), then pin ${actual} here.`);
    }
  });
});
