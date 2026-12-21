// Independent per-unit reference model for PBT1.
// Zero imports by design: derives expectations solely from the five money rules.

export type LineSpec = {
  lineIndex: number;
  unitPrice: bigint;
  initialQty: number;
};

export type UnitRecord = {
  id: number;
  lineIndex: number;
  unitPrice: bigint;
  sourceEditId: string | null;
  cutByEditId: string | null;
};

export type EditRecord = {
  id: string;
  addedUnitIds: number[];
  cutUnitIds: number[];
};

export type RefundLegStatus = "pending" | "succeeded" | "failed";

export type RefundLeg = {
  stripeRefundId: string;
  paymentIntent: string;
  amount: bigint;
  status: RefundLegStatus;
};

export type RefundRecord = {
  id: string;
  kind: "amount" | "line" | "return";
  lineIndex?: number;
  unitIds: number[];
  returnId?: string;
  requestedAmount: bigint;
  restockType?: "NO_RESTOCK" | "CANCEL";
  legs: RefundLeg[];
};

export type ReturnRecord = {
  id: string;
  lineIndex: number;
  unitIds: number[];
  status: "requested" | "approved" | "received";
  refundedByIds: string[];
};

export type TimelineEntry =
  | { kind: "edit"; editId: string }
  | { kind: "stripe_payment"; editId: string; amount: bigint; paymentIntent: string }
  | { kind: "amount_refund"; refundId: string };

export type OracleState = {
  shippingMinor: bigint;
  initialCaptured: bigint;
  lines: LineSpec[];
  nextUnitId: number;
  units: UnitRecord[];
  edits: EditRecord[];
  refunds: RefundRecord[];
  returns: ReturnRecord[];
  timeline: TimelineEntry[];
};

export type LineDerived = {
  lineIndex: number;
  unitPrice: bigint;
  activeUnitIds: number[];
  paidActiveUnitIds: number[];
  unpaidActiveUnitIds: number[];
  liveRefundedActiveUnitIds: number[];
  paidUnrefundedActiveUnitIds: number[];
  returnedUnitIds: number[];
  paidUnrefundedActiveUnreturnedUnitIds: number[];
  cancelledByRefund: number;
  liveLineReturnCash: bigint;
  maxRefundableLineCash: bigint;
  hasPartialLegFailure: boolean;
};

export type DerivedState = {
  captured: bigint;
  refundedSucceeded: bigint;
  refundedPending: bigint;
  refundedLive: bigint;
  unappliedCredit: bigint;
  totalUnpaidDebt: bigint;
  netOwed: bigint;
  paidEditIds: Set<string>;
  unpaidEditDebt: Map<string, bigint>;
  liveRefundedUnitIds: Set<number>;
  hasPendingRefund: boolean;
  hasPartialLegFailure: boolean;
  openUnrefundedReturns: number;
  liveRefundedReturnIds: Set<string>;
  lines: LineDerived[];
};

export type OracleViolation = {
  rule: string;
  detail: string;
};

export type DbMoneySnapshot = {
  capturedMinor: bigint;
  refundedMinor: bigint;
  liveRefundedMinor: bigint;
};

export function createOracle(lines: { unitPrice: bigint; initialQty: number }[], shippingMinor: bigint): OracleState {
  const specs: LineSpec[] = lines.map((l, i) => ({ lineIndex: i, unitPrice: l.unitPrice, initialQty: l.initialQty }));
  const units: UnitRecord[] = [];
  let nextUnitId = 1;
  let initialCaptured = shippingMinor;
  for (const s of specs) {
    initialCaptured += s.unitPrice * BigInt(s.initialQty);
    for (let k = 0; k < s.initialQty; k++) {
      units.push({ id: nextUnitId++, lineIndex: s.lineIndex, unitPrice: s.unitPrice, sourceEditId: null, cutByEditId: null });
    }
  }
  return {
    shippingMinor,
    initialCaptured,
    lines: specs,
    nextUnitId,
    units,
    edits: [],
    refunds: [],
    returns: [],
    timeline: [],
  };
}

/**
 * The fence (FENCE1, decisions 1 and 4), written from the rule alone: an item refund or a return needs an order with no committed edit, no exchange (the walks make none)
 * and at most one Stripe payment; an edit needs an order with no refund by item that is not failed and no return. A refund by amount is allowed on every order and consumes no unit.
 */
export type OracleFence = { unitsFenced: boolean; editFenced: boolean };

export function fenceOf(state: OracleState): OracleFence {
  const stripePayments = 1 + new Set(state.timeline.flatMap((t) => (t.kind === "stripe_payment" ? [t.paymentIntent] : []))).size;
  const liveItemRefund = state.refunds.some((r) => (r.kind === "line" || r.kind === "return") && r.legs.some((l) => l.status !== "failed"));
  return { unitsFenced: state.edits.length > 0 || stripePayments > 1, editFenced: liveItemRefund || state.returns.length > 0 };
}

/** A fenced step must be refused: any 2xx answer is a bypass. A refusal needs no other check (the fence is why it was refused). */
export function checkFenceDecision(act: "units" | "edit", fenced: boolean, httpStatus: number): OracleViolation | null {
  if (!fenced) return null;
  if (httpStatus >= 200 && httpStatus < 300) {
    return { rule: act === "units" ? "fence_bypassed_item_refund_or_return" : "fence_bypassed_edit", detail: `a ${act === "units" ? "refund by item or return" : "edit"} was accepted (${httpStatus}) on an order the fence closes to it` };
  }
  return null;
}

/** Whatever a refund by item or a return pays, a goodwill refund before it included, the order never pays out more than it captured. */
export function checkWithinCaptured(before: DerivedState, httpStatus: number, actualAmount: bigint): OracleViolation | null {
  if (httpStatus >= 200 && httpStatus < 300 && actualAmount > before.captured - before.refundedLive) {
    return { rule: "decision4_exceeds_captured", detail: `paid ${actualAmount} with only ${before.captured - before.refundedLive} of the ${before.captured} captured left` };
  }
  return null;
}

export function derive(state: OracleState): DerivedState {
  const liveRefundAmount = new Map<string, bigint>();
  const liveRefundedUnitIds = new Set<number>();
  const liveRefundedReturnIds = new Set<string>();
  const cancelledByRefund = state.lines.map(() => 0);
  const liveLineReturnCash = state.lines.map(() => 0n);
  const lineHasPartialFailure = state.lines.map(() => false);

  let refundedSucceeded = 0n;
  let refundedPending = 0n;
  let hasPendingRefund = false;
  let hasPartialLegFailure = false;

  for (const r of state.refunds) {
    let succ = 0n;
    let pend = 0n;
    let hasFailed = false;
    let hasLive = false;
    for (const leg of r.legs) {
      if (leg.status === "succeeded") {
        succ += leg.amount;
        hasLive = true;
      } else if (leg.status === "pending") {
        pend += leg.amount;
        hasLive = true;
        hasPendingRefund = true;
      } else {
        hasFailed = true;
      }
    }
    const live = succ + pend;
    liveRefundAmount.set(r.id, live);
    refundedSucceeded += succ;
    refundedPending += pend;
    if (hasFailed && hasLive) {
      hasPartialLegFailure = true;
      if (r.lineIndex !== undefined) lineHasPartialFailure[r.lineIndex] = true;
    }
    if (live > 0n) {
      for (const uid of r.unitIds) liveRefundedUnitIds.add(uid);
      if (r.kind === "return" && r.returnId) liveRefundedReturnIds.add(r.returnId);
      if (r.kind === "line" && r.restockType === "CANCEL" && r.lineIndex !== undefined) {
        cancelledByRefund[r.lineIndex] += r.unitIds.length;
      }
      if ((r.kind === "line" || r.kind === "return") && r.lineIndex !== undefined) {
        liveLineReturnCash[r.lineIndex] += live;
      }
    }
  }

  const refundedLive = refundedSucceeded + refundedPending;
  const unitById = new Map<number, UnitRecord>();
  for (const u of state.units) unitById.set(u.id, u);
  const editById = new Map<string, EditRecord>();
  for (const e of state.edits) editById.set(e.id, e);

  let captured = state.initialCaptured;
  let unappliedCredit = 0n;
  const paidEditIds = new Set<string>();
  const unpaidEditDebt = new Map<string, bigint>();

  const settleEdits = (preferredEditId?: string): void => {
    for (const [eid, debt] of [...unpaidEditDebt.entries()]) {
      if (debt <= 0n) {
        unpaidEditDebt.delete(eid);
        paidEditIds.add(eid);
      }
    }
    let totalDebt = 0n;
    for (const d of unpaidEditDebt.values()) totalDebt += d;
    if (totalDebt > 0n && unappliedCredit >= totalDebt) {
      unappliedCredit -= totalDebt;
      for (const eid of unpaidEditDebt.keys()) paidEditIds.add(eid);
      unpaidEditDebt.clear();
      return;
    }
    if (preferredEditId && unpaidEditDebt.has(preferredEditId)) {
      const targetDebt = unpaidEditDebt.get(preferredEditId)!;
      const oldestUnpaid = unpaidEditDebt.keys().next().value;
      if (oldestUnpaid === preferredEditId && unappliedCredit >= targetDebt) {
        unappliedCredit -= targetDebt;
        unpaidEditDebt.delete(preferredEditId);
        paidEditIds.add(preferredEditId);
      }
    }
  };

  for (const entry of state.timeline) {
    if (entry.kind === "edit") {
      const edit = editById.get(entry.editId);
      if (!edit) continue;
      for (const uid of edit.cutUnitIds) {
        const u = unitById.get(uid)!;
        const isPaid = u.sourceEditId === null || paidEditIds.has(u.sourceEditId);
        if (isPaid) {
          if (!liveRefundedUnitIds.has(u.id)) unappliedCredit += u.unitPrice;
        } else if (u.sourceEditId !== null && unpaidEditDebt.has(u.sourceEditId)) {
          const prev = unpaidEditDebt.get(u.sourceEditId)!;
          unpaidEditDebt.set(u.sourceEditId, prev > u.unitPrice ? prev - u.unitPrice : 0n);
        }
      }
      if (edit.addedUnitIds.length > 0) {
        let added = 0n;
        for (const uid of edit.addedUnitIds) added += unitById.get(uid)!.unitPrice;
        unpaidEditDebt.set(edit.id, (unpaidEditDebt.get(edit.id) ?? 0n) + added);
      }
      settleEdits();
    } else if (entry.kind === "stripe_payment") {
      captured += entry.amount;
      unappliedCredit += entry.amount;
      settleEdits(entry.editId);
    } else if (entry.kind === "amount_refund") {
      const live = liveRefundAmount.get(entry.refundId) ?? 0n;
      unappliedCredit = unappliedCredit > live ? unappliedCredit - live : 0n;
    }
  }

  let totalUnpaidDebt = 0n;
  for (const d of unpaidEditDebt.values()) totalUnpaidDebt += d;
  const netOwed = totalUnpaidDebt > unappliedCredit ? totalUnpaidDebt - unappliedCredit : 0n;

  const isUnitPaid = (u: UnitRecord): boolean => u.sourceEditId === null || paidEditIds.has(u.sourceEditId);
  const openUnrefundedReturns = state.returns.filter((r) => !liveRefundedReturnIds.has(r.id)).length;

  const lines: LineDerived[] = state.lines.map((spec) => {
    const returnedUnitIds: number[] = [];
    for (const ret of state.returns) {
      if (ret.lineIndex === spec.lineIndex) {
        for (const uid of ret.unitIds) returnedUnitIds.push(uid);
      }
    }
    const returnedSet = new Set<number>(returnedUnitIds);
    const active = state.units.filter((u) => u.lineIndex === spec.lineIndex && u.cutByEditId === null);
    const paidActive = active.filter(isUnitPaid);
    const unpaidActive = active.filter((u) => !isUnitPaid(u));
    const liveRefundedActive = active.filter((u) => liveRefundedUnitIds.has(u.id));
    const paidUnrefundedActive = paidActive.filter((u) => !liveRefundedUnitIds.has(u.id));
    const paidUnrefundedActiveUnreturned = paidUnrefundedActive.filter((u) => !returnedSet.has(u.id));
    const paidCutWithLiveRefund = state.units.filter(
      (u) => u.lineIndex === spec.lineIndex && u.cutByEditId !== null && isUnitPaid(u) && liveRefundedUnitIds.has(u.id),
    );
    return {
      lineIndex: spec.lineIndex,
      unitPrice: spec.unitPrice,
      activeUnitIds: active.map((u) => u.id),
      paidActiveUnitIds: paidActive.map((u) => u.id),
      unpaidActiveUnitIds: unpaidActive.map((u) => u.id),
      liveRefundedActiveUnitIds: liveRefundedActive.map((u) => u.id),
      paidUnrefundedActiveUnitIds: paidUnrefundedActive.map((u) => u.id),
      returnedUnitIds,
      paidUnrefundedActiveUnreturnedUnitIds: paidUnrefundedActiveUnreturned.map((u) => u.id),
      cancelledByRefund: cancelledByRefund[spec.lineIndex],
      liveLineReturnCash: liveLineReturnCash[spec.lineIndex],
      maxRefundableLineCash: BigInt(paidActive.length + paidCutWithLiveRefund.length) * spec.unitPrice,
      hasPartialLegFailure: lineHasPartialFailure[spec.lineIndex],
    };
  });

  return {
    captured,
    refundedSucceeded,
    refundedPending,
    refundedLive,
    unappliedCredit,
    totalUnpaidDebt,
    netOwed,
    paidEditIds,
    unpaidEditDebt,
    liveRefundedUnitIds,
    hasPendingRefund,
    hasPartialLegFailure,
    openUnrefundedReturns,
    liveRefundedReturnIds,
    lines,
  };
}

export function recordEdit(state: OracleState, editId: string, lineIndex: number, delta: number): void {
  const spec = state.lines[lineIndex];
  const addedUnitIds: number[] = [];
  const cutUnitIds: number[] = [];

  if (delta > 0) {
    for (let k = 0; k < delta; k++) {
      const id = state.nextUnitId++;
      state.units.push({ id, lineIndex, unitPrice: spec.unitPrice, sourceEditId: editId, cutByEditId: null });
      addedUnitIds.push(id);
    }
  } else if (delta < 0) {
    const d = derive(state);
    const line = d.lines[lineIndex];
    const returnedSet = new Set<number>(line.returnedUnitIds);
    const active = state.units.filter((u) => u.lineIndex === lineIndex && u.cutByEditId === null);
    const unpaid = active.filter((u) => u.sourceEditId !== null && !d.paidEditIds.has(u.sourceEditId)).reverse();
    const liveRef = active.filter((u) => (u.sourceEditId === null || d.paidEditIds.has(u.sourceEditId)) && d.liveRefundedUnitIds.has(u.id));
    const paidUnrefUnret = active.filter(
      (u) => (u.sourceEditId === null || d.paidEditIds.has(u.sourceEditId)) && !d.liveRefundedUnitIds.has(u.id) && !returnedSet.has(u.id),
    );
    const paidUnrefRet = active.filter(
      (u) => (u.sourceEditId === null || d.paidEditIds.has(u.sourceEditId)) && !d.liveRefundedUnitIds.has(u.id) && returnedSet.has(u.id),
    );
    const ordered = [...unpaid, ...liveRef, ...paidUnrefUnret, ...paidUnrefRet];
    const toCut = ordered.slice(0, -delta);
    for (const u of toCut) {
      u.cutByEditId = editId;
      cutUnitIds.push(u.id);
    }
  }

  state.edits.push({ id: editId, addedUnitIds, cutUnitIds });
  state.timeline.push({ kind: "edit", editId });
}

export function recordEditPayment(state: OracleState, editId: string, amount: bigint, paymentIntent: string): void {
  state.timeline.push({ kind: "stripe_payment", editId, amount, paymentIntent });
}

export function recordAmountRefund(state: OracleState, refundId: string, requestedAmount: bigint, legs: RefundLeg[]): void {
  state.refunds.push({ id: refundId, kind: "amount", unitIds: [], requestedAmount, legs });
  state.timeline.push({ kind: "amount_refund", refundId });
}

export function recordLineRefund(
  state: OracleState,
  refundId: string,
  lineIndex: number,
  quantity: number,
  restockType: "NO_RESTOCK" | "CANCEL",
  requestedAmount: bigint,
  legs: RefundLeg[],
): void {
  const d = derive(state);
  const line = d.lines[lineIndex];
  const unret = line.paidUnrefundedActiveUnreturnedUnitIds;
  const unretSet = new Set<number>(unret);
  const restPaid = line.paidUnrefundedActiveUnitIds.filter((id) => !unretSet.has(id));
  const restActive = line.activeUnitIds.filter((id) => !d.liveRefundedUnitIds.has(id) && !unretSet.has(id) && !restPaid.includes(id));
  const unitIds = [...unret, ...restPaid, ...restActive].slice(0, quantity);
  state.refunds.push({ id: refundId, kind: "line", lineIndex, unitIds, requestedAmount, restockType, legs });
}

export function recordReturnRequest(state: OracleState, returnId: string, lineIndex: number, quantity: number): void {
  const d = derive(state);
  const line = d.lines[lineIndex];
  const returnedSet = new Set<number>(line.returnedUnitIds);
  const paidUnrefUnret = line.paidUnrefundedActiveUnreturnedUnitIds;
  const paidOtherUnret = line.paidActiveUnitIds.filter((id) => !returnedSet.has(id) && !paidUnrefUnret.includes(id));
  const unpaidUnret = line.unpaidActiveUnitIds.filter((id) => !returnedSet.has(id));
  const unitIds = [...paidUnrefUnret, ...paidOtherUnret, ...unpaidUnret].slice(0, quantity);
  state.returns.push({ id: returnId, lineIndex, unitIds, status: "requested", refundedByIds: [] });
}

export function recordReturnApprove(state: OracleState, returnId: string): void {
  const ret = state.returns.find((r) => r.id === returnId);
  if (ret) ret.status = "approved";
}

export function recordReturnReceive(state: OracleState, returnId: string): void {
  const ret = state.returns.find((r) => r.id === returnId);
  if (ret) ret.status = "received";
}

export function recordReturnRefund(state: OracleState, refundId: string, returnId: string, actualAmount: bigint, legs: RefundLeg[]): void {
  const ret = state.returns.find((r) => r.id === returnId);
  if (!ret) return;
  const d = derive(state);
  const unitPrice = state.lines[ret.lineIndex].unitPrice;
  const unrefunded = ret.unitIds.filter((uid) => !d.liveRefundedUnitIds.has(uid));
  const maxByAmount = unitPrice > 0n ? Number(actualAmount / unitPrice) : unrefunded.length;
  const unitIds = unrefunded.slice(0, Math.min(unrefunded.length, Math.max(maxByAmount, 0)));
  state.refunds.push({ id: refundId, kind: "return", lineIndex: ret.lineIndex, unitIds, returnId, requestedAmount: actualAmount, legs });
  ret.refundedByIds.push(refundId);
}

export function recordStripeRefundOutcome(state: OracleState, stripeRefundId: string, status: "succeeded" | "failed"): boolean {
  for (const r of state.refunds) {
    for (const leg of r.legs) {
      if (leg.stripeRefundId === stripeRefundId) {
        leg.status = status;
        return true;
      }
    }
  }
  return false;
}

export function checkLineRefundDecision(
  before: DerivedState,
  lineIndex: number,
  quantity: number,
  restockType: "NO_RESTOCK" | "CANCEL",
  httpStatus: number,
  actualAmount: bigint,
): OracleViolation | null {
  const line = before.lines[lineIndex];
  const expectedAmount = line.unitPrice * BigInt(quantity);
  const paidUnref = line.paidUnrefundedActiveUnitIds.length;
  const remainingCaptured = before.captured - before.refundedLive;

  if (httpStatus >= 200 && httpStatus < 300) {
    if (actualAmount > expectedAmount) {
      return {
        rule: "rule3_over_refund",
        detail: `line ${lineIndex} refund of ${quantity} units paid ${actualAmount} > expected ${expectedAmount}`,
      };
    }
    if (line.hasPartialLegFailure) {
      if (line.liveLineReturnCash + actualAmount > line.maxRefundableLineCash) {
        return {
          rule: "rule3_double_refund",
          detail: `line ${lineIndex} live line/return cash ${line.liveLineReturnCash + actualAmount} > paid value ${line.maxRefundableLineCash}`,
        };
      }
      return null;
    }
    if (quantity > paidUnref) {
      const unrefundedActive = line.activeUnitIds.length - line.liveRefundedActiveUnitIds.length;
      if (quantity <= unrefundedActive && line.unpaidActiveUnitIds.length > 0) {
        return {
          rule: "rule2_unpaid_edit_unit_refunded",
          detail: `line ${lineIndex} refunded ${quantity} units when only ${paidUnref} paid unrefunded active units exist (${line.unpaidActiveUnitIds.length} unpaid, netOwed=${before.netOwed})`,
        };
      }
      return {
        rule: "rule3_double_or_cut_unit_refunded",
        detail: `line ${lineIndex} refunded ${quantity} units when only ${paidUnref} paid unrefunded active units exist (active=${line.activeUnitIds.length}, liveRefunded=${line.liveRefundedActiveUnitIds.length})`,
      };
    }
    return null;
  }

  if (httpStatus === 409) {
    const clean =
      before.netOwed === 0n &&
      !before.hasPendingRefund &&
      before.openUnrefundedReturns === 0 &&
      !before.hasPartialLegFailure;
    const cancelOk = restockType !== "CANCEL" || quantity <= line.activeUnitIds.length - line.cancelledByRefund;
    if (clean && quantity >= 1 && quantity <= paidUnref && cancelOk && expectedAmount <= remainingCaptured) {
      return {
        rule: "rule4_stuck_money_line_refund",
        detail: `line ${lineIndex} ${restockType} refund of ${quantity} units (${expectedAmount}) returned 409 despite ${paidUnref} paid unrefunded active units, netOwed=0, no pending/returns, remainingCaptured=${remainingCaptured}`,
      };
    }
  }
  return null;
}

export function checkReturnRequestDecision(
  before: DerivedState,
  lineIndex: number,
  quantity: number,
  httpStatus: number,
): OracleViolation | null {
  const line = before.lines[lineIndex];
  const expectedAmount = line.unitPrice * BigInt(quantity);
  const remainingCaptured = before.captured - before.refundedLive;
  const alreadyReturned = line.returnedUnitIds.length;
  const paidActive = line.paidActiveUnitIds.length;

  if (httpStatus >= 200 && httpStatus < 300) {
    if (alreadyReturned + quantity > paidActive) {
      if (line.unpaidActiveUnitIds.length > 0) {
        return {
          rule: "rule2_unpaid_edit_unit_returned",
          detail: `line ${lineIndex} return of ${quantity} units (alreadyReturned=${alreadyReturned}) exceeds paidActive=${paidActive} (unpaidActive=${line.unpaidActiveUnitIds.length}, netOwed=${before.netOwed})`,
        };
      }
      return {
        rule: "rule3_return_exceeds_paid_units",
        detail: `line ${lineIndex} return of ${quantity} units (alreadyReturned=${alreadyReturned}) exceeds paidActive=${paidActive}`,
      };
    }
    const avail = line.paidUnrefundedActiveUnreturnedUnitIds.length;
    if (!line.hasPartialLegFailure && quantity > avail) {
      return {
        rule: "rule3_double_or_cut_unit_returned",
        detail: `line ${lineIndex} return of ${quantity} units exceeds paidUnrefundedUnreturned=${avail} (liveRefundedActive=${line.liveRefundedActiveUnitIds.length}, alreadyReturned=${alreadyReturned})`,
      };
    }
    return null;
  }

  if (httpStatus === 409) {
    const clean =
      before.netOwed === 0n &&
      !before.hasPendingRefund &&
      before.openUnrefundedReturns === 0 &&
      !before.hasPartialLegFailure;
    const avail = line.paidUnrefundedActiveUnreturnedUnitIds.length;
    const cancelOk = quantity <= line.activeUnitIds.length - line.cancelledByRefund;
    if (clean && quantity >= 1 && quantity <= avail && cancelOk && expectedAmount <= remainingCaptured) {
      return {
        rule: "rule4_stuck_money_return_request",
        detail: `line ${lineIndex} return request of ${quantity} units returned 409 despite ${avail} paid unrefunded unreturned active units, netOwed=0, no pending/returns, remainingCaptured=${remainingCaptured}`,
      };
    }
  }
  return null;
}

export function checkReturnRefundDecision(
  state: OracleState,
  before: DerivedState,
  returnId: string,
  httpStatus: number,
  actualAmount: bigint,
): OracleViolation | null {
  const ret = state.returns.find((r) => r.id === returnId);
  if (!ret) return null;
  const line = before.lines[ret.lineIndex];
  const fullValue = line.unitPrice * BigInt(ret.unitIds.length);
  const alreadyRefunded = before.liveRefundedReturnIds.has(ret.id);
  const paidSet = new Set<number>(line.paidActiveUnitIds);
  const paidUnrefSet = new Set<number>(line.paidUnrefundedActiveUnitIds);
  const paidCountInRet = ret.unitIds.filter((uid) => paidSet.has(uid)).length;
  const allRetPaidUnref = ret.unitIds.every((uid) => paidUnrefSet.has(uid));
  const remainingCaptured = before.captured - before.refundedLive;

  if (httpStatus >= 200 && httpStatus < 300) {
    if (alreadyRefunded) {
      return {
        rule: "rule3_return_double_refund",
        detail: `return ${ret.id} on line ${ret.lineIndex} refunded again (${actualAmount}) while already live-refunded`,
      };
    }
    if (actualAmount > fullValue) {
      return {
        rule: "rule3_return_over_refund",
        detail: `return ${ret.id} on line ${ret.lineIndex} refunded ${actualAmount} > return value ${fullValue}`,
      };
    }
    if (actualAmount > BigInt(paidCountInRet) * line.unitPrice) {
      return {
        rule: "rule2_unpaid_edit_unit_return_refund",
        detail: `return ${ret.id} on line ${ret.lineIndex} refunded ${actualAmount} > paid return units value ${BigInt(paidCountInRet) * line.unitPrice}`,
      };
    }
    if (line.hasPartialLegFailure) {
      if (line.liveLineReturnCash + actualAmount > line.maxRefundableLineCash) {
        return {
          rule: "rule3_return_exceeds_line_paid",
          detail: `return ${ret.id} on line ${ret.lineIndex} live line/return cash ${line.liveLineReturnCash + actualAmount} > paid value ${line.maxRefundableLineCash}`,
        };
      }
      return null;
    }
    const maxUnrefValue = BigInt(line.paidUnrefundedActiveUnitIds.length) * line.unitPrice;
    if (actualAmount > maxUnrefValue) {
      return {
        rule: "rule3_return_exceeds_unrefunded_units",
        detail: `return ${ret.id} on line ${ret.lineIndex} refunded ${actualAmount} > remaining paid unrefunded value ${maxUnrefValue}`,
      };
    }
    return null;
  }

  if (httpStatus === 409) {
    const clean = before.netOwed === 0n && !before.hasPendingRefund && !before.hasPartialLegFailure;
    if (clean && ret.status === "received" && !alreadyRefunded && allRetPaidUnref && fullValue <= remainingCaptured) {
      return {
        rule: "rule4_stuck_money_return_refund",
        detail: `received return ${ret.id} on line ${ret.lineIndex} (${fullValue}) returned 409 despite netOwed=0, no pending refunds, all units paid/unrefunded, remainingCaptured=${remainingCaptured}`,
      };
    }
  }
  return null;
}

export function checkConservationAndDb(derived: DerivedState, db: DbMoneySnapshot): OracleViolation | null {
  if (derived.refundedSucceeded > derived.captured) {
    return {
      rule: "rule1_conservation_succeeded",
      detail: `succeeded refunded ${derived.refundedSucceeded} > captured ${derived.captured}`,
    };
  }
  if (derived.refundedLive > derived.captured) {
    return {
      rule: "rule1_conservation_live",
      detail: `live refunded (succeeded+pending) ${derived.refundedLive} > captured ${derived.captured}`,
    };
  }
  if (db.capturedMinor !== derived.captured) {
    return {
      rule: "rule1_db_captured_mismatch",
      detail: `DB captured_minor=${db.capturedMinor} != oracle captured=${derived.captured}`,
    };
  }
  if (db.refundedMinor !== derived.refundedSucceeded) {
    return {
      rule: "rule1_db_refunded_mismatch",
      detail: `DB refunded_minor=${db.refundedMinor} != oracle refundedSucceeded=${derived.refundedSucceeded}`,
    };
  }
  if (db.liveRefundedMinor !== derived.refundedLive) {
    return {
      rule: "rule1_db_live_refunded_mismatch",
      detail: `DB live refunds=${db.liveRefundedMinor} != oracle refundedLive=${derived.refundedLive}`,
    };
  }
  for (const line of derived.lines) {
    if (line.liveLineReturnCash > line.maxRefundableLineCash) {
      return {
        rule: "rule3_line_cash_exceeds_paid",
        detail: `line ${line.lineIndex} live line+return cash ${line.liveLineReturnCash} > paid value ${line.maxRefundableLineCash}`,
      };
    }
  }
  return null;
}
