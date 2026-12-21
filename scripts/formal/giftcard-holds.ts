// Exhaustive finite-state model checker for gift-card checkout holds and concurrent commit/release closing.
// Models src/giftcards/tender.ts (holdTender, finishTender) and db/0019_gift_card_hold_closed_once.sql.
// Usage: node scripts/formal/giftcard-holds.ts [--variant current|pre-2ca53e86|pre-fa4b5a5c|unsorted-lock-order]

export type Variant = "current" | "pre-2ca53e86" | "pre-fa4b5a5c" | "unsorted-lock-order";

type CloserPc = "idle" | "read_open" | "locked_card" | "reread_open" | "done" | "crashed_23505";
type LockHolder = null | "commit" | "release";

type CloseModelState = {
  // Persisted Postgres state (under READ COMMITTED)
  balance: number;
  commits: number;
  releases: number;
  capturedSale: number;
  // Row lock on base.cm__gift_cards (SELECT ... FOR UPDATE in lockCard)
  cardLock: LockHolder;
  // Two concurrent transactions racing in finishTender:
  //   commit  = src/checkout/orders.ts:404 (holds order lock, orderId set)
  //   release = src/checkout/release.ts:48 (holds checkout lock, orderId undefined)
  commitPc: CloserPc;
  releasePc: CloserPc;
  // Snapshot of card balance read when lockCard returned
  commitReadBalance: number;
  releaseReadBalance: number;
};

export type TraceStep = { action: string; detail: string };

export type CheckReport = {
  variant: Variant;
  statesExplored: number;
  transitionsExplored: number;
  ok: boolean;
  violation?: {
    invariant: string;
    harm: string;
    trace: TraceStep[];
    finalState: Record<string, unknown>;
  };
};

const INITIAL_BALANCE = 100;
const HOLD_AMOUNT = 40;

function keyOfClose(s: CloseModelState): string {
  return `${s.balance}|${s.commits}|${s.releases}|${s.capturedSale}|${s.cardLock}|${s.commitPc}|${s.releasePc}|${s.commitReadBalance}|${s.releaseReadBalance}`;
}

function checkCloseInvariants(s: CloseModelState): { invariant: string; harm: string } | null {
  if (s.commitPc === "crashed_23505" || s.releasePc === "crashed_23505") {
    return {
      invariant: "NoUnhandledConstraintCrash",
      harm: "A closer waited on lockCard and then crashed on unique index cm__gift_card_ledger_closed_once instead of skipping the already-closed hold (fixed in fa4b5a5c).",
    };
  }
  if (s.commits + s.releases > 1) {
    return {
      invariant: "SingleTerminalEntry",
      harm: "The checkout's gift card hold closed more than once (both committed and released, or released twice), corrupting the ledger and balance (fixed in 2ca53e86).",
    };
  }
  const quiescent = s.cardLock === null;
  if (quiescent) {
    const heldOpen = s.commits === 0 && s.releases === 0 ? HOLD_AMOUNT : 0;
    if (s.balance + s.capturedSale + heldOpen !== INITIAL_BALANCE) {
      return {
        invariant: "BalanceConservation",
        harm: `Money was created or lost: balance (${s.balance}) + capturedSale (${s.capturedSale}) + openHold (${heldOpen}) != initialBalance (${INITIAL_BALANCE}).`,
      };
    }
  }
  return null;
}

function nextCloseSteps(s: CloseModelState, opts: { hasUniqueIndex: boolean; hasRereadUnderLock: boolean }): { step: TraceStep; next: CloseModelState }[] {
  const out: { step: TraceStep; next: CloseModelState }[] = [];

  // Committer (orders.ts:404 -> finishTender with orderId)
  if (s.commitPc === "idle") {
    const alreadyClosed = s.commits + s.releases > 0;
    out.push({
      step: { action: "CommitReadLedger", detail: alreadyClosed ? "Committer reads cm__gift_card_ledger and sees hold already closed" : "Committer reads cm__gift_card_ledger (without card lock) and sees hold open" },
      next: { ...s, commitPc: alreadyClosed ? "done" : "read_open" },
    });
  } else if (s.commitPc === "read_open" && s.cardLock === null) {
    out.push({
      step: { action: "CommitLockCard", detail: `Committer acquires FOR UPDATE lock on gift card (balance=${s.balance})` },
      next: { ...s, cardLock: "commit", commitPc: "locked_card", commitReadBalance: s.balance },
    });
  } else if (s.commitPc === "locked_card") {
    if (opts.hasRereadUnderLock) {
      const alreadyClosed = s.commits + s.releases > 0;
      out.push({
        step: { action: "CommitRereadLedger", detail: alreadyClosed ? "Committer re-reads ledger under card lock, sees hold ended, skips and releases card lock" : "Committer re-reads ledger under card lock and confirms hold is still open" },
        next: alreadyClosed ? { ...s, cardLock: null, commitPc: "done" } : { ...s, commitPc: "reread_open" },
      });
    } else {
      out.push({
        step: { action: "CommitSkipReread", detail: "Committer proceeds straight to postGiftEntry('commit') without re-reading ledger under card lock" },
        next: { ...s, commitPc: "reread_open" },
      });
    }
  } else if (s.commitPc === "reread_open") {
    if (opts.hasUniqueIndex && s.commits + s.releases > 0) {
      out.push({
        step: { action: "CommitWriteUniqueViolation", detail: "Committer inserts commit entry and hits unique index cm__gift_card_ledger_closed_once (23505)" },
        next: { ...s, cardLock: null, commitPc: "crashed_23505" },
      });
    } else {
      out.push({
        step: { action: "CommitWriteAndCommitTx", detail: `Committer writes commit(0) + sale(${HOLD_AMOUNT}), commits tx, and releases card lock` },
        next: { ...s, commits: s.commits + 1, capturedSale: s.capturedSale + HOLD_AMOUNT, balance: s.commitReadBalance, cardLock: null, commitPc: "done" },
      });
    }
  }

  // Releaser (release.ts:48 -> finishTender without orderId)
  if (s.releasePc === "idle") {
    const alreadyClosed = s.commits + s.releases > 0;
    out.push({
      step: { action: "ReleaseReadLedger", detail: alreadyClosed ? "Releaser reads cm__gift_card_ledger and sees hold already closed" : "Releaser reads cm__gift_card_ledger (without card lock) and sees hold open" },
      next: { ...s, releasePc: alreadyClosed ? "done" : "read_open" },
    });
  } else if (s.releasePc === "read_open" && s.cardLock === null) {
    out.push({
      step: { action: "ReleaseLockCard", detail: `Releaser acquires FOR UPDATE lock on gift card (balance=${s.balance})` },
      next: { ...s, cardLock: "release", releasePc: "locked_card", releaseReadBalance: s.balance },
    });
  } else if (s.releasePc === "locked_card") {
    if (opts.hasRereadUnderLock) {
      const alreadyClosed = s.commits + s.releases > 0;
      out.push({
        step: { action: "ReleaseRereadLedger", detail: alreadyClosed ? "Releaser re-reads ledger under card lock, sees hold ended, skips and releases card lock" : "Releaser re-reads ledger under card lock and confirms hold is still open" },
        next: alreadyClosed ? { ...s, cardLock: null, releasePc: "done" } : { ...s, releasePc: "reread_open" },
      });
    } else {
      out.push({
        step: { action: "ReleaseSkipReread", detail: "Releaser proceeds straight to postGiftEntry('release') without re-reading ledger under card lock" },
        next: { ...s, releasePc: "reread_open" },
      });
    }
  } else if (s.releasePc === "reread_open") {
    if (opts.hasUniqueIndex && s.commits + s.releases > 0) {
      out.push({
        step: { action: "ReleaseWriteUniqueViolation", detail: "Releaser inserts release entry and hits unique index cm__gift_card_ledger_closed_once (23505)" },
        next: { ...s, cardLock: null, releasePc: "crashed_23505" },
      });
    } else {
      out.push({
        step: { action: "ReleaseWriteAndCommitTx", detail: `Releaser writes release(+${HOLD_AMOUNT}), restores balance to ${s.releaseReadBalance + HOLD_AMOUNT}, commits tx, and releases card lock` },
        next: { ...s, releases: s.releases + 1, balance: s.releaseReadBalance + HOLD_AMOUNT, cardLock: null, releasePc: "done" },
      });
    }
  }

  return out;
}

// Two-card lock-ordering sub-model for holdTender (src/giftcards/tender.ts:22)
type TxLockPc = "start" | "got_first" | "done";
type TwoCardState = {
  lockA: null | "tx1" | "tx2";
  lockB: null | "tx1" | "tx2";
  tx1Pc: TxLockPc;
  tx2Pc: TxLockPc;
};

function checkTwoCardLockOrder(sorted: boolean): { states: number; transitions: number; deadlockTrace?: TraceStep[]; deadlockState?: TwoCardState } {
  const init: TwoCardState = { lockA: null, lockB: null, tx1Pc: "start", tx2Pc: "start" };
  const keyOf = (s: TwoCardState) => `${s.lockA}|${s.lockB}|${s.tx1Pc}|${s.tx2Pc}`;
  const seen = new Set<string>([keyOf(init)]);
  const queue: { state: TwoCardState; trace: TraceStep[] }[] = [{ state: init, trace: [] }];
  let transitions = 0;

  while (queue.length > 0) {
    const { state: s, trace } = queue.shift()!;
    if (s.tx1Pc === "done" && s.tx2Pc === "done") continue;

    const moves: { step: TraceStep; next: TwoCardState }[] = [];
    // tx1 always requests card A then card B
    if (s.tx1Pc === "start" && s.lockA === null) {
      moves.push({ step: { action: "Tx1LockA", detail: "Checkout 1 locks gift card A" }, next: { ...s, lockA: "tx1", tx1Pc: "got_first" } });
    } else if (s.tx1Pc === "got_first" && s.lockB === null) {
      moves.push({ step: { action: "Tx1LockBAndCommit", detail: "Checkout 1 locks gift card B, writes holds, and commits (releases A, B)" }, next: { ...s, lockA: null, lockB: null, tx1Pc: "done" } });
    }
    // tx2 requests A->B when sorted (holdTender toSorted), or B->A when unsorted
    if (sorted) {
      if (s.tx2Pc === "start" && s.lockA === null) {
        moves.push({ step: { action: "Tx2LockA", detail: "Checkout 2 locks gift card A (sorted order)" }, next: { ...s, lockA: "tx2", tx2Pc: "got_first" } });
      } else if (s.tx2Pc === "got_first" && s.lockB === null) {
        moves.push({ step: { action: "Tx2LockBAndCommit", detail: "Checkout 2 locks gift card B, writes holds, and commits (releases A, B)" }, next: { ...s, lockA: null, lockB: null, tx2Pc: "done" } });
      }
    } else {
      if (s.tx2Pc === "start" && s.lockB === null) {
        moves.push({ step: { action: "Tx2LockB", detail: "Checkout 2 locks gift card B (unsorted order)" }, next: { ...s, lockB: "tx2", tx2Pc: "got_first" } });
      } else if (s.tx2Pc === "got_first" && s.lockA === null) {
        moves.push({ step: { action: "Tx2LockAAndCommit", detail: "Checkout 2 locks gift card A, writes holds, and commits (releases B, A)" }, next: { ...s, lockA: null, lockB: null, tx2Pc: "done" } });
      }
    }

    if (moves.length === 0) {
      return { states: seen.size, transitions, deadlockTrace: trace, deadlockState: s };
    }
    for (const m of moves) {
      transitions++;
      const k = keyOf(m.next);
      if (!seen.has(k)) {
        seen.add(k);
        queue.push({ state: m.next, trace: [...trace, m.step] });
      }
    }
  }
  return { states: seen.size, transitions };
}

export function checkGiftCardHoldModel(variant: Variant = "current"): CheckReport {
  const opts = {
    hasUniqueIndex: variant !== "pre-2ca53e86",
    hasRereadUnderLock: variant !== "pre-2ca53e86" && variant !== "pre-fa4b5a5c",
    sortedCardLocks: variant !== "unsorted-lock-order",
  };

  // Part 1: Exhaustive BFS of concurrent commit vs release in finishTender
  const init: CloseModelState = {
    balance: INITIAL_BALANCE - HOLD_AMOUNT,
    commits: 0,
    releases: 0,
    capturedSale: 0,
    cardLock: null,
    commitPc: "idle",
    releasePc: "idle",
    commitReadBalance: INITIAL_BALANCE - HOLD_AMOUNT,
    releaseReadBalance: INITIAL_BALANCE - HOLD_AMOUNT,
  };
  const seen = new Set<string>([keyOfClose(init)]);
  const queue: { state: CloseModelState; trace: TraceStep[] }[] = [{ state: init, trace: [] }];
  let transitions = 0;

  while (queue.length > 0) {
    const { state: s, trace } = queue.shift()!;
    const broken = checkCloseInvariants(s);
    if (broken) {
      return {
        variant,
        statesExplored: seen.size,
        transitionsExplored: transitions,
        ok: false,
        violation: { ...broken, trace, finalState: s },
      };
    }
    if (s.commitPc === "done" && s.releasePc === "done") continue;

    const moves = nextCloseSteps(s, opts);
    if (moves.length === 0) {
      return {
        variant,
        statesExplored: seen.size,
        transitionsExplored: transitions,
        ok: false,
        violation: {
          invariant: "NoDeadlock",
          harm: "finishTender reached a non-terminal state with no enabled transition.",
          trace,
          finalState: s,
        },
      };
    }
    for (const m of moves) {
      transitions++;
      const k = keyOfClose(m.next);
      if (!seen.has(k)) {
        seen.add(k);
        queue.push({ state: m.next, trace: [...trace, m.step] });
      }
    }
  }

  // Part 2: Exhaustive BFS of two-card lock ordering in holdTender
  const lockCheck = checkTwoCardLockOrder(opts.sortedCardLocks);
  if (lockCheck.deadlockTrace) {
    return {
      variant,
      statesExplored: seen.size + lockCheck.states,
      transitionsExplored: transitions + lockCheck.transitions,
      ok: false,
      violation: {
        invariant: "NoDeadlock",
        harm: "Two concurrent checkouts spending the same two gift cards in different order deadlock on SELECT ... FOR UPDATE.",
        trace: lockCheck.deadlockTrace,
        finalState: lockCheck.deadlockState as Record<string, unknown>,
      },
    };
  }

  return {
    variant,
    statesExplored: seen.size + lockCheck.states,
    transitionsExplored: transitions + lockCheck.transitions,
    ok: true,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const idx = process.argv.indexOf("--variant");
  const variant = (idx >= 0 ? process.argv[idx + 1] : "current") as Variant;
  const allowed: Variant[] = ["current", "pre-2ca53e86", "pre-fa4b5a5c", "unsorted-lock-order"];
  if (!allowed.includes(variant)) {
    console.error(`Unknown --variant "${variant}". Expected one of: ${allowed.join(", ")}`);
    process.exit(2);
  }
  const report = checkGiftCardHoldModel(variant);
  console.log(`giftcard-holds (${report.variant}): ${report.ok ? "PASS" : "FAIL"} (${report.statesExplored} distinct states, ${report.transitionsExplored} transitions)`);
  if (report.violation) {
    console.error(`Broken invariant: ${report.violation.invariant}`);
    console.error(`Harm: ${report.violation.harm}`);
    console.error("Shortest counterexample:");
    report.violation.trace.forEach((step, i) => console.error(`  ${i + 1}. [${step.action}] ${step.detail}`));
    process.exit(1);
  }
}
