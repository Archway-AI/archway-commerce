// Stateful property-based test engine for PBT1:
// seeded generator, real HTTP + Postgres runner, SQL invariant checker, and delta-debugging shrinker.
import { createHash, randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import type { UUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type pg from "pg";
import { adminRoutes } from "../admin/routes.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { ADMIN_TOKEN } from "../customer/test-support.ts";
import { createDb } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { inventoryLevels, locations, orders, orgs, products, shops, variants } from "../db/schema.ts";
import "../events/shopify/orders.ts";
import { StubFulfillmentProvider } from "../fulfillment/stub.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { seedKey } from "../governance/test-support.ts";
import { onServerError } from "../ops/http.ts";
import { setLogSink } from "../ops/log.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import {
  checkConservationAndDb,
  checkFenceDecision,
  checkLineRefundDecision,
  checkWithinCaptured,
  fenceOf,
  checkReturnRefundDecision,
  checkReturnRequestDecision,
  createOracle,
  derive,
  recordAmountRefund,
  recordEdit,
  recordEditPayment,
  recordLineRefund,
  recordReturnApprove,
  recordReturnReceive,
  recordReturnRefund,
  recordReturnRequest,
  recordStripeRefundOutcome,
} from "./pbt-oracle.ts";
import type { OracleState, RefundLeg } from "./pbt-oracle.ts";

type Json = Record<string, any>;

const INVARIANTS_SQL = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
const ODD_PRICES = [201, 333, 507] as const;
const SHIPPING_OPTIONS = [500, 203, 0] as const;
const DEFAULT_WALKS_PER_DB = 50;

let activeLogSuppressors = 0;
let restoreGlobalLog: (() => void) | null = null;
function acquireSilentLogs(): () => void {
  if (activeLogSuppressors === 0) restoreGlobalLog = setLogSink(() => {});
  activeLogSuppressors++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeLogSuppressors--;
    if (activeLogSuppressors === 0 && restoreGlobalLog) {
      restoreGlobalLog();
      restoreGlobalLog = null;
    }
  };
}

// ---- Deterministic PRNG ----

export class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }
  weighted<T>(entries: readonly [T, number][]): T {
    const total = entries.reduce((sum, [, w]) => sum + w, 0);
    let r = this.next() * total;
    for (const [val, w] of entries) {
      r -= w;
      if (r <= 0) return val;
    }
    return entries[entries.length - 1][0];
  }
}

// ---- Walk & Step Data Shapes ----

export type WalkLineSpec = {
  unitPrice: number;
  initialQty: number;
};

export type StepOp =
  | { id: number; kind: "edit_direct"; lineIndex: number; delta: number }
  | { id: number; kind: "edit_session"; lineIndex: number; delta: number }
  | { id: number; kind: "pay_edit"; editStepId: number }
  | { id: number; kind: "refund_amount"; amountMinor: number; stripeStatus: "succeeded" | "pending" }
  | { id: number; kind: "refund_line"; lineIndex: number; quantity: number; restockType: "NO_RESTOCK" | "CANCEL"; stripeStatus: "succeeded" | "pending" }
  | { id: number; kind: "return_request"; lineIndex: number; quantity: number }
  | { id: number; kind: "return_approve"; returnStepId: number }
  | { id: number; kind: "return_receive"; returnStepId: number }
  | { id: number; kind: "return_refund"; returnStepId: number; stripeStatus: "succeeded" | "pending" }
  | { id: number; kind: "stripe_refund_event"; refundStepId: number; legIndex: number; eventType: "refund.updated" | "refund.failed" };

export type WalkSpec = {
  seed: number;
  shippingMinor: number;
  lines: WalkLineSpec[];
  steps: StepOp[];
};

export type StepTrace = {
  stepId: number;
  summary: string;
  outcome: string;
};

export type WalkFailure = {
  kind: "oracle" | "sql_invariant" | "http_error";
  rule: string;
  detail: string;
  stepIndex: number;
  trace: StepTrace[];
};

export type WalkResult =
  | { ok: true; stepsExecuted: number; trace: StepTrace[] }
  | { ok: false; failure: WalkFailure };

// ---- Stateful Weighted Random Generator ----

export function generateWalk(seed: number): WalkSpec {
  const rng = new Rng(seed);
  const lineCount = rng.int(2, 3);
  const pricePool = [...ODD_PRICES];
  for (let i = pricePool.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [pricePool[i], pricePool[j]] = [pricePool[j], pricePool[i]];
  }
  const lines: WalkLineSpec[] = [];
  for (let i = 0; i < lineCount; i++) {
    const unitPrice = rng.chance(0.8) ? pricePool[i] : rng.pick(ODD_PRICES);
    lines.push({ unitPrice, initialQty: rng.int(1, 4) });
  }
  const shippingMinor = rng.pick(SHIPPING_OPTIONS);
  const stepCount = rng.int(4, 12);

  // Lightweight shadow state purely to bias random generation toward reachable operations across all five rules.
  const qty = lines.map((l) => l.initialQty);
  const lineRefundedApprox = lines.map(() => 0);
  const lineHasUnpaidRaise = lines.map(() => false);
  const lineHadCutAfterRefund = lines.map(() => false);
  const lineHadFailedAfterCut = lines.map(() => false);
  const openReturns: { stepId: number; lineIndex: number; qty: number; stage: "requested" | "approved" | "received" | "refunded" }[] = [];
  const unpaidEdits: { stepId: number; lineIndex: number }[] = [];
  const refundsMade: { stepId: number; kind: "line" | "amount" | "return"; lineIndex?: number; status: "pending" | "succeeded" | "failed"; absorbedByCut: boolean }[] = [];
  let approxCutCredit = 0;
  let approxCaptured = shippingMinor + lines.reduce((s, l) => s + l.unitPrice * l.initialQty, 0);
  let approxRefunded = 0;

  const steps: StepOp[] = [];
  for (let id = 0; id < stepCount; id++) {
    const activeLines = qty.map((q, i) => (q > 0 ? i : -1)).filter((i) => i >= 0);
    const liveRefunds = refundsMade.filter((r) => r.status !== "failed");
    const pendingRefunds = refundsMade.filter((r) => r.status === "pending");
    const absorbedLiveRefunds = liveRefunds.filter((r) => r.absorbedByCut);
    const advancableReturns = openReturns.filter((r) => r.stage !== "refunded");
    const linesWithRefunded = activeLines.filter((i) => lineRefundedApprox[i] > 0);
    const linesWithUnpaid = activeLines.filter((i) => lineHasUnpaidRaise[i]);
    const linesWithFailedAfterCut = activeLines.filter((i) => lineHadFailedAfterCut[i]);
    const anyCutAfterRefund = lineHadCutAfterRefund.some(Boolean);

    type Choice =
      | "edit_cut"
      | "edit_raise"
      | "pay_edit"
      | "refund_line"
      | "refund_amount"
      | "return_request"
      | "return_advance"
      | "stripe_event";

    const weights: [Choice, number][] = [];
    if (activeLines.length > 0) weights.push(["edit_cut", linesWithRefunded.length > 0 ? 28 : 18]);
    weights.push(["edit_raise", anyCutAfterRefund ? 28 : 18]);
    if (unpaidEdits.length > 0) weights.push(["pay_edit", 16]);
    if (activeLines.length > 0) {
      const refWeight = linesWithUnpaid.length > 0 || linesWithFailedAfterCut.length > 0 ? 38 : 26;
      weights.push(["refund_line", refWeight]);
    }
    weights.push(["refund_amount", approxCutCredit > 0 ? 20 : 8]);
    if (activeLines.length > 0 && openReturns.length < 3) {
      weights.push(["return_request", linesWithUnpaid.length > 0 ? 22 : 14]);
    }
    if (advancableReturns.length > 0) weights.push(["return_advance", 30]);
    if (liveRefunds.length > 0) {
      const evWeight = absorbedLiveRefunds.length > 0 ? 32 : pendingRefunds.length > 0 ? 24 : 16;
      weights.push(["stripe_event", evWeight]);
    }

    const choice = rng.weighted(weights);

    if (choice === "edit_cut") {
      // Bias toward lines with prior line refunds so cuts interact with refunds, and keep >=1 unit most of the time so walks continue.
      const lineIndex = linesWithRefunded.length > 0 && rng.chance(0.7) ? rng.pick(linesWithRefunded) : rng.pick(activeLines);
      const maxCut = qty[lineIndex];
      let cut: number;
      if (maxCut >= 2 && rng.chance(0.85)) {
        const cap = maxCut - 1;
        cut = lineRefundedApprox[lineIndex] > 0 && rng.chance(0.7)
          ? Math.min(cap, lineRefundedApprox[lineIndex])
          : rng.int(1, cap);
      } else {
        cut = rng.int(1, maxCut);
      }
      const kind = rng.chance(0.5) ? "edit_direct" : "edit_session";
      steps.push({ id, kind, lineIndex, delta: -cut });
      qty[lineIndex] -= cut;
      const absorbed = Math.min(cut, lineRefundedApprox[lineIndex]);
      if (absorbed > 0) {
        lineHadCutAfterRefund[lineIndex] = true;
        for (const r of liveRefunds) {
          if (r.kind === "line" && r.lineIndex === lineIndex) r.absorbedByCut = true;
        }
      }
      const unrefCut = Math.max(0, cut - lineRefundedApprox[lineIndex]);
      lineRefundedApprox[lineIndex] = Math.max(0, lineRefundedApprox[lineIndex] - cut);
      approxCutCredit += unrefCut * lines[lineIndex].unitPrice;
    } else if (choice === "edit_raise") {
      // When another line was cut after a refund, prefer raising a different line to probe cross-line credit rules.
      const otherLines = qty.map((q, i) => (q < 6 && !lineHadCutAfterRefund[i] ? i : -1)).filter((i) => i >= 0);
      const candidates = qty.map((q, i) => (q < 6 ? i : -1)).filter((i) => i >= 0);
      const lineIndex =
        anyCutAfterRefund && otherLines.length > 0 && rng.chance(0.75)
          ? rng.pick(otherLines)
          : candidates.length > 0
            ? rng.pick(candidates)
            : rng.int(0, lineCount - 1);
      const raise = rng.int(1, 2);
      const kind = rng.chance(0.5) ? "edit_direct" : "edit_session";
      steps.push({ id, kind, lineIndex, delta: raise });
      qty[lineIndex] += raise;
      unpaidEdits.push({ stepId: id, lineIndex });
      const cost = raise * lines[lineIndex].unitPrice;
      if (approxCutCredit >= cost) {
        approxCutCredit -= cost;
      } else {
        lineHasUnpaidRaise[lineIndex] = true;
      }
    } else if (choice === "pay_edit") {
      const picked = rng.chance(0.75) ? unpaidEdits[unpaidEdits.length - 1] : rng.pick(unpaidEdits);
      steps.push({ id, kind: "pay_edit", editStepId: picked.stepId });
      unpaidEdits.length = 0;
      lineHasUnpaidRaise.fill(false);
      approxCaptured += lines[picked.lineIndex].unitPrice;
    } else if (choice === "refund_line") {
      // Probe unpaid raises (Rule 2), lines after failed absorbed refunds (Rule 3 & 5), or general active lines.
      let lineIndex: number;
      if (linesWithFailedAfterCut.length > 0 && rng.chance(0.65)) {
        lineIndex = rng.pick(linesWithFailedAfterCut);
      } else if (linesWithUnpaid.length > 0 && rng.chance(0.55)) {
        lineIndex = rng.pick(linesWithUnpaid);
      } else {
        lineIndex = rng.pick(activeLines);
      }
      const q = qty[lineIndex];
      let quantity: number;
      if (lineHasUnpaidRaise[lineIndex] && rng.chance(0.7)) {
        quantity = q;
      } else if (lineHadFailedAfterCut[lineIndex] && rng.chance(0.6)) {
        quantity = rng.chance(0.5) ? 1 : q;
      } else {
        quantity = rng.chance(0.45) ? 1 : rng.chance(0.5) ? q : rng.int(1, q);
      }
      const restockType = rng.chance(0.7) ? "NO_RESTOCK" : "CANCEL";
      const stripeStatus = rng.chance(0.65) ? "succeeded" : "pending";
      steps.push({ id, kind: "refund_line", lineIndex, quantity, restockType, stripeStatus });
      lineRefundedApprox[lineIndex] += quantity;
      refundsMade.push({ stepId: id, kind: "line", lineIndex, status: stripeStatus, absorbedByCut: false });
      approxRefunded += quantity * lines[lineIndex].unitPrice;
    } else if (choice === "refund_amount") {
      const remaining = Math.max(1, approxCaptured - approxRefunded);
      let amountMinor: number;
      if (approxCutCredit > 0 && rng.chance(0.75)) {
        amountMinor = approxCutCredit;
        approxCutCredit = 0;
      } else if (rng.chance(0.4)) {
        amountMinor = rng.pick(lines).unitPrice;
      } else if (shippingMinor > 0 && rng.chance(0.3)) {
        amountMinor = shippingMinor;
      } else {
        amountMinor = rng.int(1, remaining);
      }
      const stripeStatus = rng.chance(0.7) ? "succeeded" : "pending";
      steps.push({ id, kind: "refund_amount", amountMinor, stripeStatus });
      refundsMade.push({ stepId: id, kind: "amount", status: stripeStatus, absorbedByCut: false });
      approxRefunded += amountMinor;
    } else if (choice === "return_request") {
      const lineIndex =
        linesWithUnpaid.length > 0 && rng.chance(0.55)
          ? rng.pick(linesWithUnpaid)
          : linesWithFailedAfterCut.length > 0 && rng.chance(0.55)
            ? rng.pick(linesWithFailedAfterCut)
            : rng.pick(activeLines);
      const q = qty[lineIndex];
      const quantity = lineHasUnpaidRaise[lineIndex] && rng.chance(0.7) ? q : rng.chance(0.5) ? 1 : rng.int(1, q);
      steps.push({ id, kind: "return_request", lineIndex, quantity });
      openReturns.push({ stepId: id, lineIndex, qty: quantity, stage: "requested" });
    } else if (choice === "return_advance") {
      const ret = rng.pick(advancableReturns);
      if (ret.stage === "requested") {
        steps.push({ id, kind: "return_approve", returnStepId: ret.stepId });
        ret.stage = "approved";
      } else if (ret.stage === "approved") {
        steps.push({ id, kind: "return_receive", returnStepId: ret.stepId });
        ret.stage = "received";
      } else {
        const stripeStatus = rng.chance(0.7) ? "succeeded" : "pending";
        steps.push({ id, kind: "return_refund", returnStepId: ret.stepId, stripeStatus });
        ret.stage = "refunded";
        refundsMade.push({ stepId: id, kind: "return", lineIndex: ret.lineIndex, status: stripeStatus, absorbedByCut: false });
        approxRefunded += ret.qty * lines[ret.lineIndex].unitPrice;
      }
    } else {
      // stripe_event: prefer failing a refund that a cut absorbed or settling/failing a pending refund.
      const target =
        absorbedLiveRefunds.length > 0 && rng.chance(0.65)
          ? rng.pick(absorbedLiveRefunds)
          : pendingRefunds.length > 0 && rng.chance(0.65)
            ? rng.pick(pendingRefunds)
            : rng.pick(liveRefunds);
      const eventType: "refund.updated" | "refund.failed" =
        target.absorbedByCut
          ? "refund.failed"
          : target.status === "pending"
            ? rng.chance(0.5)
              ? "refund.updated"
              : "refund.failed"
            : "refund.failed";
      const legIndex = rng.chance(0.85) ? 0 : 1;
      steps.push({ id, kind: "stripe_refund_event", refundStepId: target.stepId, legIndex, eventType });
      if (legIndex === 0) {
        target.status = eventType === "refund.failed" ? "failed" : "succeeded";
        if (eventType === "refund.failed" && target.absorbedByCut && target.lineIndex !== undefined) {
          lineHadFailedAfterCut[target.lineIndex] = true;
          approxCutCredit += lines[target.lineIndex].unitPrice;
        }
      }
    }
  }

  return { seed, shippingMinor, lines, steps };
}

// ---- Real HTTP + Postgres World ----

type PbtVariant = { id: UUID; gid: string; title: string };

export type WalkEnv = {
  db: Db;
  pool: pg.Pool;
  orgId: string;
  locationId: UUID;
  variants: PbtVariant[];
  app: Hono;
  stripe: FakeStripe;
  shopCtx: { orgId: string; db: Db; country: string; language: null };
  checkSqlInvariants: () => Promise<{ invariant: string; ref: string; detail: string }[]>;
  markDirty: () => void;
};

export type PbtWorld = {
  prepareWalk: (spec: WalkSpec) => Promise<WalkEnv>;
  markDirty: () => void;
  close: () => Promise<void>;
};

let dbCreateQueue: Promise<unknown> = Promise.resolve();
async function testDatabaseWithRetry(tag: string): ReturnType<typeof testDatabase> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await testDatabase(tag);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // Postgres 55006 (object_in_use): another worker thread is copying the same template DB at this instant.
      if (code === "55006" && attempt < 20) {
        await new Promise((resolve) => setTimeout(resolve, 100 + attempt * 50));
        continue;
      }
      throw error;
    }
  }
}
function serializedTestDatabase(tag: string): ReturnType<typeof testDatabase> {
  const next = dbCreateQueue.then(() => testDatabaseWithRetry(tag), () => testDatabaseWithRetry(tag));
  dbCreateQueue = next.catch(() => {});
  return next;
}

export async function openPbtWorld(tag: string, maxWalksPerDb = DEFAULT_WALKS_PER_DB): Promise<PbtWorld> {
  const releaseLogs = acquireSilentLogs();
  let dbHandle: Awaited<ReturnType<typeof testDatabase>> | null = null;
  let fastConn: ReturnType<typeof createDb> | null = null;
  let invClient: pg.PoolClient | null = null;
  let app: Hono | null = null;
  let stripe: FakeStripe | null = null;
  let walksInDb = 0;
  let dirty = false;
  let closed = false;

  const dropCurrent = async () => {
    app = null;
    stripe = null;
    if (invClient) {
      invClient.release();
      invClient = null;
    }
    if (fastConn) {
      const fc = fastConn;
      fastConn = null;
      await fc.pool.end();
    }
    if (dbHandle) {
      const h = dbHandle;
      dbHandle = null;
      await h.drop();
    }
    walksInDb = 0;
    dirty = false;
  };

  const ensureDb = async () => {
    if (dbHandle && fastConn && app && stripe && !dirty && walksInDb < maxWalksPerDb) return;
    await dropCurrent();
    dbHandle = await serializedTestDatabase(tag);
    const { rows } = await dbHandle.pool.query<{ current_database: string }>("SELECT current_database()");
    const dbName = rows[0].current_database;
    await dbHandle.pool.query(`ALTER DATABASE "${dbName}" SET synchronous_commit = off`);
    await dbHandle.pool.query(`ALTER DATABASE "${dbName}" SET jit = off`);
    fastConn = createDb(dbHandle.url, 6);
    invClient = await fastConn.pool.connect();
    await invClient.query("SET plan_cache_mode = force_generic_plan");

    stripe = new FakeStripe();
    const stub = new StubFulfillmentProvider();
    const checkout = fakeDeps(stripe);
    const runtime = runtimeFor(fastConn.db, standaloneGovernance(fastConn.db), {
      stripe,
      checkout,
      fulfillment: { stub },
    });
    app = new Hono();
    app.onError(onServerError);
    app.route("/", checkoutRoutes(fastConn.db, checkout));
    app.route("/", webhookRoutes(fastConn.db, checkout));
    app.route("/", adminRoutes(fastConn.db, { runtime }));
  };

  const prepareWalk = async (spec: WalkSpec): Promise<WalkEnv> => {
    await ensureDb();
    walksInDb++;
    const conn = fastConn!;
    const ic = invClient!;
    const currentStripe = stripe!;
    const currentApp = app!;
    currentStripe.sessions.clear();
    currentStripe.sessionCalls.length = 0;
    currentStripe.refundCalls.length = 0;
    currentStripe.refundStatus = "succeeded";

    const orgId = randomUUID();
    const locationId = randomUUIDv7();
    const productId = randomUUIDv7();

    await conn.db.insert(orgs).values({ id: orgId, name: "PBT org" });
    await conn.db.insert(shops).values({
      orgId,
      name: "PBT shop",
      currency: "CAD",
      country: "CA",
      taxMode: "none",
      storefrontTokenSha256: createHash("sha256").update(randomBytes(8)).digest("hex"),
      flatShippingMinor: BigInt(spec.shippingMinor),
    });
    await conn.db.insert(locations).values({ orgId, id: locationId, name: "Warehouse", isDefault: true });
    await conn.db.insert(products).values({ orgId, id: productId, legacyId: 100n, handle: "pbt-item", title: "PBT Item" });

    const variantList: PbtVariant[] = [];
    const variantRows: (typeof variants.$inferInsert)[] = [];
    const levelRows: (typeof inventoryLevels.$inferInsert)[] = [];
    for (let i = 0; i < Math.max(2, spec.lines.length); i++) {
      const id = randomUUIDv7();
      const legacyId = BigInt(11 + i);
      const title = `V${i}`;
      const price = spec.lines[i]?.unitPrice ?? ODD_PRICES[i % ODD_PRICES.length];
      variantRows.push({
        orgId,
        id,
        legacyId,
        productId,
        title,
        position: i + 1,
        priceMinor: BigInt(price),
        currency: "CAD",
      });
      levelRows.push({ orgId, variantId: id, locationId, onHand: 1000 });
      variantList.push({ id, gid: `gid://shopify/ProductVariant/${legacyId}`, title });
    }
    await conn.db.insert(variants).values(variantRows);
    await conn.db.insert(inventoryLevels).values(levelRows);
    await conn.pool.query(
      "INSERT INTO base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) SELECT org_id, gen_random_uuid(), variant_id, location_id, on_hand, 'seed' FROM base.cm__inventory_levels WHERE org_id = $1 AND on_hand <> 0",
      [orgId],
    );
    await seedKey(conn.db, orgId, ADMIN_TOKEN);

    const checkSqlInvariants = async () => {
      const res = await ic.query<{ invariant: string; ref: string; detail: string }>({
        name: "pbt_invariants",
        text: INVARIANTS_SQL,
      });
      return res.rows;
    };

    return {
      db: conn.db as Db,
      pool: conn.pool,
      orgId,
      locationId,
      variants: variantList,
      app: currentApp,
      stripe: currentStripe,
      shopCtx: { orgId, db: conn.db as Db, country: "CA", language: null },
      checkSqlInvariants,
      markDirty: () => {
        dirty = true;
      },
    };
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await dropCurrent();
    } finally {
      releaseLogs();
    }
  };

  return {
    prepareWalk,
    markDirty: () => {
      dirty = true;
    },
    close,
  };
}

// ---- Walk Executor ----

export function formatStep(op: StepOp): string {
  switch (op.kind) {
    case "edit_direct":
      return `[#${op.id}] edit_direct(L${op.lineIndex}, delta=${op.delta > 0 ? `+${op.delta}` : op.delta})`;
    case "edit_session":
      return `[#${op.id}] edit_session(L${op.lineIndex}, delta=${op.delta > 0 ? `+${op.delta}` : op.delta})`;
    case "pay_edit":
      return `[#${op.id}] pay_edit(edit=#${op.editStepId})`;
    case "refund_amount":
      return `[#${op.id}] refund_amount(${op.amountMinor}, ${op.stripeStatus})`;
    case "refund_line":
      return `[#${op.id}] refund_line(L${op.lineIndex}, qty=${op.quantity}, ${op.restockType}, ${op.stripeStatus})`;
    case "return_request":
      return `[#${op.id}] return_request(L${op.lineIndex}, qty=${op.quantity})`;
    case "return_approve":
      return `[#${op.id}] return_approve(ret=#${op.returnStepId})`;
    case "return_receive":
      return `[#${op.id}] return_receive(ret=#${op.returnStepId})`;
    case "return_refund":
      return `[#${op.id}] return_refund(ret=#${op.returnStepId}, ${op.stripeStatus})`;
    case "stripe_refund_event":
      return `[#${op.id}] stripe_refund_event(ref=#${op.refundStepId}, leg=${op.legIndex}, ${op.eventType})`;
  }
}

export async function executeWalk(world: PbtWorld, spec: WalkSpec): Promise<WalkResult> {
  const env = await world.prepareWalk(spec);
  const { app, stripe, shopCtx, locationId, orgId, db, pool, variants: envVariants } = env;
  const shopLike = {
    orgId,
    ctx: shopCtx,
    locationId,
    A: envVariants[0],
    B: envVariants[1],
  };

  const admin = async (method: string, path: string, body?: unknown, key?: string): Promise<{ status: number; json: Json }> => {
    const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
        ...(key ? { "idempotency-key": key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Json = {};
    try {
      json = text ? (JSON.parse(text) as Json) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };

  // Place initial order through real checkout + Stripe webhook.
  const cartLines = spec.lines.map((l, i) => ({ variant: envVariants[i], quantity: l.initialQty }));
  const started = await beginCheckout(app, shopLike, stripe, cartLines, [], "buyer@example.com");
  const initialPi = `pi_pbt_${spec.seed}_0`;
  const placedEvent = stripeEvent(
    "checkout.session.completed",
    sessionObject({
      checkoutId: started.checkout.id,
      orgId,
      sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor),
      paymentStatus: "paid",
      email: "buyer@example.com",
      paymentIntent: initialPi,
    }),
  );
  const placedRes = await deliver(app, orgId, placedEvent);
  if (placedRes.status !== 200) {
    env.markDirty();
    return {
      ok: false,
      failure: {
        kind: "http_error",
        rule: "place_order_webhook",
        detail: `checkout.session.completed returned ${placedRes.status}`,
        stepIndex: -1,
        trace: [],
      },
    };
  }
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.orgId, orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));

  const lineRows = (
    await pool.query<{ id: string; variant_id: string }>(
      "SELECT id, variant_id FROM base.cm__order_lines WHERE org_id = $1 AND order_id = $2",
      [orgId, order.id],
    )
  ).rows;
  const lineIdByVariant = new Map(lineRows.map((r) => [r.variant_id, r.id]));
  const lineIds = spec.lines.map((_, i) => lineIdByVariant.get(envVariants[i].id)!);

  const oracle: OracleState = createOracle(
    spec.lines.map((l) => ({ unitPrice: BigInt(l.unitPrice), initialQty: l.initialQty })),
    BigInt(spec.shippingMinor),
  );

  const editIdByStep = new Map<number, string>();
  const returnIdByStep = new Map<number, string>();
  const legsByStep = new Map<number, (RefundLeg & { metadata: Record<string, string> })[]>();
  const trace: StepTrace[] = [];
  let piSeq = 0;

  const readDbMoney = async () => {
    const { rows } = await pool.query<{ captured_minor: string; refunded_minor: string; live_refunded_minor: string }>(
      `SELECT o.captured_minor::text, o.refunded_minor::text,
         COALESCE((SELECT SUM(r.amount_minor) FROM base.cm__refunds r
                   WHERE r.org_id = o.org_id AND r.order_id = o.id AND r.status IN ('succeeded', 'pending')), 0)::text AS live_refunded_minor
       FROM base.cm__orders o WHERE o.org_id = $1 AND o.id = $2`,
      [orgId, order.id],
    );
    return {
      capturedMinor: BigInt(rows[0].captured_minor),
      refundedMinor: BigInt(rows[0].refunded_minor),
      liveRefundedMinor: BigInt(rows[0].live_refunded_minor),
    };
  };

  const checkPostStep = async (stepIndex: number): Promise<WalkFailure | null> => {
    const dbSnap = await readDbMoney();
    const cons = checkConservationAndDb(derive(oracle), dbSnap);
    if (cons) {
      env.markDirty();
      return { kind: "oracle", rule: cons.rule, detail: cons.detail, stepIndex, trace };
    }
    const rows = await env.checkSqlInvariants();
    if (rows.length > 0) {
      env.markDirty();
      const first = rows[0];
      return {
        kind: "sql_invariant",
        rule: first.invariant,
        detail: rows.map((r) => `${r.invariant} (${r.ref}): ${r.detail}`).join("; "),
        stepIndex,
        trace,
      };
    }
    return null;
  };

  const initErr = await checkPostStep(-1);
  if (initErr) return { ok: false, failure: initErr };

  for (let i = 0; i < spec.steps.length; i++) {
    const op = spec.steps[i];
    const summary = formatStep(op);

    if (op.kind === "edit_direct") {
      if (op.lineIndex >= lineIds.length) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(line_oob)" });
        continue;
      }
      const curQty = derive(oracle).lines[op.lineIndex].activeUnitIds.length;
      const targetQty = Math.max(0, curQty + op.delta);
      if (targetQty === curQty) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(noop)" });
        continue;
      }
      const editFenced = fenceOf(oracle).editFenced;
      const res = await admin("POST", `/orders/${order.number}/edits`, {
        by: "pbt",
        changes: [{ op: "set_quantity", lineId: lineIds[op.lineIndex], quantity: targetQty }],
      });
      if (res.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status} ${JSON.stringify(res.json)}` });
        return { ok: false, failure: { kind: "http_error", rule: "edit_direct_5xx", detail: JSON.stringify(res.json), stepIndex: i, trace } };
      }
      const editBypass = checkFenceDecision("edit", editFenced, res.status);
      if (editBypass) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status} (fence bypassed)` });
        return { ok: false, failure: { kind: "oracle", rule: editBypass.rule, detail: editBypass.detail, stepIndex: i, trace } };
      }
      if (res.status === 201) {
        const editId = res.json.edit.id as string;
        editIdByStep.set(op.id, editId);
        recordEdit(oracle, editId, op.lineIndex, targetQty - curQty);
        trace.push({ stepId: op.id, summary, outcome: `201 (${curQty}->${targetQty})` });
      } else {
        trace.push({ stepId: op.id, summary, outcome: `${res.status} refused` });
      }
    } else if (op.kind === "edit_session") {
      if (op.lineIndex >= lineIds.length) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(line_oob)" });
        continue;
      }
      const curQty = derive(oracle).lines[op.lineIndex].activeUnitIds.length;
      const targetQty = Math.max(0, curQty + op.delta);
      if (targetQty === curQty) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(noop)" });
        continue;
      }
      const sessionFenced = fenceOf(oracle).editFenced;
      const begin = await admin("POST", `/orders/${order.number}/edit-sessions`, { by: "pbt" });
      const beginBypass = checkFenceDecision("edit", sessionFenced, begin.status);
      if (beginBypass) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `begin ${begin.status} (fence bypassed)` });
        return { ok: false, failure: { kind: "oracle", rule: beginBypass.rule, detail: beginBypass.detail, stepIndex: i, trace } };
      }
      if (begin.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `begin ${begin.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "edit_session_begin_5xx", detail: JSON.stringify(begin.json), stepIndex: i, trace } };
      }
      if (begin.status !== 201) {
        trace.push({ stepId: op.id, summary, outcome: `begin ${begin.status} refused` });
      } else {
        const sid = begin.json.calculatedOrder.id as string;
        const setRes = await admin("PUT", `/edit-sessions/${sid}/line-items/${lineIds[op.lineIndex]}/quantity`, { quantity: targetQty });
        if (setRes.status >= 500) {
          env.markDirty();
          trace.push({ stepId: op.id, summary, outcome: `set_qty ${setRes.status}` });
          return { ok: false, failure: { kind: "http_error", rule: "edit_session_set_qty_5xx", detail: JSON.stringify(setRes.json), stepIndex: i, trace } };
        }
        if (setRes.status !== 200) {
          await admin("POST", `/edit-sessions/${sid}/discard`, {});
          trace.push({ stepId: op.id, summary, outcome: `set_qty ${setRes.status} refused` });
        } else {
          const commit = await admin("POST", `/edit-sessions/${sid}/commit`, { by: "pbt", collectBalance: "later" });
          if (commit.status >= 500) {
            env.markDirty();
            trace.push({ stepId: op.id, summary, outcome: `commit ${commit.status}` });
            return { ok: false, failure: { kind: "http_error", rule: "edit_session_commit_5xx", detail: JSON.stringify(commit.json), stepIndex: i, trace } };
          }
          const commitBypass = checkFenceDecision("edit", sessionFenced, commit.status);
          if (commitBypass) {
            env.markDirty();
            trace.push({ stepId: op.id, summary, outcome: `commit ${commit.status} (fence bypassed)` });
            return { ok: false, failure: { kind: "oracle", rule: commitBypass.rule, detail: commitBypass.detail, stepIndex: i, trace } };
          }
          if (commit.status === 201) {
            const editId = commit.json.orderEdit.id as string;
            editIdByStep.set(op.id, editId);
            recordEdit(oracle, editId, op.lineIndex, targetQty - curQty);
            trace.push({ stepId: op.id, summary, outcome: `201 (${curQty}->${targetQty})` });
          } else {
            await admin("POST", `/edit-sessions/${sid}/discard`, {});
            trace.push({ stepId: op.id, summary, outcome: `commit ${commit.status} refused` });
          }
        }
      }
    } else if (op.kind === "pay_edit") {
      const editId = editIdByStep.get(op.editStepId);
      if (!editId) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(no_edit)" });
        continue;
      }
      const linkRes = await admin("POST", `/order-edits/${editId}/payment-link`, {}, randomUUID());
      if (linkRes.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `link ${linkRes.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "pay_edit_5xx", detail: JSON.stringify(linkRes.json), stepIndex: i, trace } };
      }
      if (linkRes.status === 201) {
        const paymentUrl = String(linkRes.json.paymentUrl ?? "");
        const match = [...stripe.sessions.entries()].find(([sid]) => paymentUrl.endsWith(sid));
        if (!match) {
          return { ok: false, failure: { kind: "http_error", rule: "pay_edit_missing_session", detail: `no session for ${paymentUrl}`, stepIndex: i, trace } };
        }
        const [sessionId, session] = match;
        const lineItems = (session.params.line_items ?? []) as { price_data?: { unit_amount?: number }; quantity?: number }[];
        const amountTotal = lineItems.reduce((s, li) => s + Number(li.price_data?.unit_amount ?? 0) * Number(li.quantity ?? 1), 0);
        const pi = `pi_pbt_${spec.seed}_e${++piSeq}`;
        const paidEvent = stripeEvent("checkout.session.completed", {
          id: sessionId,
          object: "checkout.session",
          metadata: session.params.metadata,
          payment_status: "paid",
          status: "complete",
          amount_total: amountTotal,
          currency: "cad",
          payment_intent: pi,
        });
        const wh = await deliver(app, orgId, paidEvent);
        if (wh.status !== 200) {
          trace.push({ stepId: op.id, summary, outcome: `webhook ${wh.status}` });
          return { ok: false, failure: { kind: "http_error", rule: "pay_edit_webhook_error", detail: `status ${wh.status}`, stepIndex: i, trace } };
        }
        recordEditPayment(oracle, editId, BigInt(amountTotal), pi);
        trace.push({ stepId: op.id, summary, outcome: `201 paid=${amountTotal} (${pi})` });
      } else {
        trace.push({ stepId: op.id, summary, outcome: `${linkRes.status} refused` });
      }
    } else if (op.kind === "refund_amount") {
      if (op.amountMinor <= 0) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(nonpos)" });
        continue;
      }
      const beforeCalls = stripe.refundCalls.length;
      stripe.refundStatus = op.stripeStatus;
      let res: { status: number; json: Json };
      try {
        res = await admin("POST", `/orders/${order.number}/refunds`, { amountMinor: op.amountMinor, reason: "pbt" }, randomUUID());
      } finally {
        stripe.refundStatus = "succeeded";
      }
      if (res.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "refund_amount_5xx", detail: JSON.stringify(res.json), stepIndex: i, trace } };
      }
      const legs = stripe.refundCalls.slice(beforeCalls).map((c) => ({
        stripeRefundId: c.id,
        paymentIntent: String(c.params.payment_intent),
        amount: BigInt(c.params.amount!),
        status: op.stripeStatus,
        metadata: Object.fromEntries(Object.entries(c.params.metadata ?? {}).map(([k, v]) => [k, String(v)])),
      }));
      if (res.status === 201) {
        legsByStep.set(op.id, legs);
        recordAmountRefund(oracle, `ref_${op.id}`, BigInt(op.amountMinor), legs);
        trace.push({ stepId: op.id, summary, outcome: `201 legs=[${legs.map((l) => `${l.stripeRefundId}:${l.amount}`).join(",")}]` });
      } else {
        trace.push({ stepId: op.id, summary, outcome: `${res.status} refused` });
      }
    } else if (op.kind === "refund_line") {
      if (op.lineIndex >= lineIds.length || op.quantity <= 0) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(invalid)" });
        continue;
      }
      const before = derive(oracle);
      const unitsFenced = fenceOf(oracle).unitsFenced;
      const beforeCalls = stripe.refundCalls.length;
      stripe.refundStatus = op.stripeStatus;
      let res: { status: number; json: Json };
      try {
        res = await admin(
          "POST",
          `/orders/${order.number}/refunds`,
          { refundLineItems: [{ lineItemId: lineIds[op.lineIndex], quantity: op.quantity, restockType: op.restockType }], note: "pbt" },
          randomUUID(),
        );
      } finally {
        stripe.refundStatus = "succeeded";
      }
      if (res.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "refund_line_5xx", detail: JSON.stringify(res.json), stepIndex: i, trace } };
      }
      const legs = stripe.refundCalls.slice(beforeCalls).map((c) => ({
        stripeRefundId: c.id,
        paymentIntent: String(c.params.payment_intent),
        amount: BigInt(c.params.amount!),
        status: op.stripeStatus,
        metadata: Object.fromEntries(Object.entries(c.params.metadata ?? {}).map(([k, v]) => [k, String(v)])),
      }));
      const actualAmount = legs.reduce((s, l) => s + l.amount, 0n);
      trace.push({
        stepId: op.id,
        summary,
        outcome: res.status === 201
          ? `201 amt=${actualAmount} legs=[${legs.map((l) => `${l.stripeRefundId}:${l.amount}`).join(",")}]`
          : `${res.status} ${String(res.json.error ?? res.json.message ?? "refused")}`,
      });
      const fenceHit = checkFenceDecision("units", unitsFenced, res.status);
      if (fenceHit) {
        env.markDirty();
        return { ok: false, failure: { kind: "oracle", rule: fenceHit.rule, detail: fenceHit.detail, stepIndex: i, trace } };
      }
      const violation = unitsFenced ? null : (checkLineRefundDecision(before, op.lineIndex, op.quantity, op.restockType, res.status, actualAmount) ?? checkWithinCaptured(before, res.status, actualAmount));
      if (violation) {
        if (res.status !== 409 && (await env.checkSqlInvariants()).length > 0) env.markDirty();
        return { ok: false, failure: { kind: "oracle", rule: violation.rule, detail: violation.detail, stepIndex: i, trace } };
      }
      if (res.status === 201 && !unitsFenced) {
        legsByStep.set(op.id, legs);
        recordLineRefund(oracle, `ref_${op.id}`, op.lineIndex, op.quantity, op.restockType, actualAmount, legs);
      }
    } else if (op.kind === "return_request") {
      if (op.lineIndex >= lineIds.length || op.quantity <= 0) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(invalid)" });
        continue;
      }
      const before = derive(oracle);
      const unitsFenced = fenceOf(oracle).unitsFenced;
      const res = await admin("POST", `/orders/${order.number}/returns`, {
        returnLineItems: [{ lineItemId: lineIds[op.lineIndex], quantity: op.quantity, returnReason: "OTHER" }],
      });
      if (res.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "return_request_5xx", detail: JSON.stringify(res.json), stepIndex: i, trace } };
      }
      trace.push({
        stepId: op.id,
        summary,
        outcome: res.status === 201 ? `201 id=${res.json.return.id}` : `${res.status} ${String(res.json.error ?? JSON.stringify(res.json.userErrors ?? "refused"))}`,
      });
      const fenceHit = checkFenceDecision("units", unitsFenced, res.status);
      if (fenceHit) {
        env.markDirty();
        return { ok: false, failure: { kind: "oracle", rule: fenceHit.rule, detail: fenceHit.detail, stepIndex: i, trace } };
      }
      const violation = unitsFenced ? null : checkReturnRequestDecision(before, op.lineIndex, op.quantity, res.status);
      if (violation) {
        if (res.status !== 409 && (await env.checkSqlInvariants()).length > 0) env.markDirty();
        return { ok: false, failure: { kind: "oracle", rule: violation.rule, detail: violation.detail, stepIndex: i, trace } };
      }
      if (res.status === 201 && !unitsFenced) {
        const returnId = res.json.return.id as string;
        returnIdByStep.set(op.id, returnId);
        recordReturnRequest(oracle, returnId, op.lineIndex, op.quantity);
      }
    } else if (op.kind === "return_approve") {
      const returnId = returnIdByStep.get(op.returnStepId);
      if (!returnId) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(no_return)" });
        continue;
      }
      const res = await admin("POST", `/returns/${returnId}/approve`, {});
      if (res.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "return_approve_5xx", detail: JSON.stringify(res.json), stepIndex: i, trace } };
      }
      if (res.status === 200) {
        recordReturnApprove(oracle, returnId);
        trace.push({ stepId: op.id, summary, outcome: "200 approved" });
      } else {
        trace.push({ stepId: op.id, summary, outcome: `${res.status} refused` });
      }
    } else if (op.kind === "return_receive") {
      const returnId = returnIdByStep.get(op.returnStepId);
      if (!returnId) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(no_return)" });
        continue;
      }
      const detail = await admin("GET", `/returns/${returnId}`);
      if (detail.status !== 200) {
        trace.push({ stepId: op.id, summary, outcome: `get ${detail.status}` });
        continue;
      }
      const retObj = (detail.json.return ?? detail.json) as Json;
      const items = ((retObj.returnLineItems ?? []) as Json[])
        .filter((l) => Number(l.unprocessedQuantity ?? 0) > 0)
        .map((l) => ({ returnLineItemId: l.id, quantity: Number(l.unprocessedQuantity) }));
      if (items.length === 0) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(already_received)" });
        continue;
      }
      const res = await admin("POST", `/returns/${returnId}/receive`, { expectedVersion: retObj.version, returnLineItems: items });
      if (res.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "return_receive_5xx", detail: JSON.stringify(res.json), stepIndex: i, trace } };
      }
      if (res.status === 200) {
        recordReturnReceive(oracle, returnId);
        trace.push({ stepId: op.id, summary, outcome: "200 received" });
      } else {
        trace.push({ stepId: op.id, summary, outcome: `${res.status} refused` });
      }
    } else if (op.kind === "return_refund") {
      const returnId = returnIdByStep.get(op.returnStepId);
      if (!returnId) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(no_return)" });
        continue;
      }
      const before = derive(oracle);
      const unitsFenced = fenceOf(oracle).unitsFenced;
      const beforeCalls = stripe.refundCalls.length;
      stripe.refundStatus = op.stripeStatus;
      let res: { status: number; json: Json };
      try {
        res = await admin("POST", `/returns/${returnId}/refund`, {}, randomUUID());
      } finally {
        stripe.refundStatus = "succeeded";
      }
      if (res.status >= 500) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `${res.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "return_refund_5xx", detail: JSON.stringify(res.json), stepIndex: i, trace } };
      }
      const legs = stripe.refundCalls.slice(beforeCalls).map((c) => ({
        stripeRefundId: c.id,
        paymentIntent: String(c.params.payment_intent),
        amount: BigInt(c.params.amount!),
        status: op.stripeStatus,
        metadata: Object.fromEntries(Object.entries(c.params.metadata ?? {}).map(([k, v]) => [k, String(v)])),
      }));
      const actualAmount = legs.reduce((s, l) => s + l.amount, 0n);
      trace.push({
        stepId: op.id,
        summary,
        outcome: res.status === 201
          ? `201 amt=${actualAmount} legs=[${legs.map((l) => `${l.stripeRefundId}:${l.amount}`).join(",")}]`
          : `${res.status} ${String(res.json.error ?? JSON.stringify(res.json.userErrors ?? "refused"))}`,
      });
      const fenceHit = checkFenceDecision("units", unitsFenced, res.status);
      if (fenceHit) {
        env.markDirty();
        return { ok: false, failure: { kind: "oracle", rule: fenceHit.rule, detail: fenceHit.detail, stepIndex: i, trace } };
      }
      const violation = unitsFenced ? null : (checkReturnRefundDecision(oracle, before, returnId, res.status, actualAmount) ?? checkWithinCaptured(before, res.status, actualAmount));
      if (violation) {
        if (res.status !== 409 && (await env.checkSqlInvariants()).length > 0) env.markDirty();
        return { ok: false, failure: { kind: "oracle", rule: violation.rule, detail: violation.detail, stepIndex: i, trace } };
      }
      if (res.status === 201 && !unitsFenced) {
        legsByStep.set(op.id, legs);
        recordReturnRefund(oracle, `ref_${op.id}`, returnId, actualAmount, legs);
      }
    } else if (op.kind === "stripe_refund_event") {
      const legs = legsByStep.get(op.refundStepId);
      if (!legs || op.legIndex >= legs.length) {
        trace.push({ stepId: op.id, summary, outcome: "skipped(no_leg)" });
        continue;
      }
      const leg = legs[op.legIndex];
      if (leg.status === "failed") {
        trace.push({ stepId: op.id, summary, outcome: "skipped(already_failed)" });
        continue;
      }
      const targetStatus = op.eventType === "refund.failed" ? "failed" : "succeeded";
      if (leg.status === targetStatus) {
        trace.push({ stepId: op.id, summary, outcome: `skipped(already_${targetStatus})` });
        continue;
      }
      const ev = stripeEvent(op.eventType, {
        id: leg.stripeRefundId,
        object: "refund",
        payment_intent: leg.paymentIntent,
        status: targetStatus,
        amount: Number(leg.amount),
        currency: "cad",
        metadata: leg.metadata,
      });
      const wh = await deliver(app, orgId, ev);
      if (wh.status !== 200) {
        env.markDirty();
        trace.push({ stepId: op.id, summary, outcome: `webhook ${wh.status}` });
        return { ok: false, failure: { kind: "http_error", rule: "stripe_refund_event_error", detail: `status ${wh.status}`, stepIndex: i, trace } };
      }
      recordStripeRefundOutcome(oracle, leg.stripeRefundId, targetStatus);
      trace.push({ stepId: op.id, summary, outcome: `200 ${leg.stripeRefundId}->${targetStatus}` });
    }

    const postErr = await checkPostStep(i);
    if (postErr) return { ok: false, failure: postErr };
  }

  return { ok: true, stepsExecuted: spec.steps.length, trace };
}

// ---- Shrinker ----

function failureKey(f: WalkFailure): string {
  return `${f.kind}:${f.rule}`;
}

function referencesStep(op: StepOp, stepId: number): boolean {
  if (op.kind === "pay_edit") return op.editStepId === stepId;
  if (op.kind === "return_approve" || op.kind === "return_receive" || op.kind === "return_refund") return op.returnStepId === stepId;
  if (op.kind === "stripe_refund_event") return op.refundStepId === stepId;
  return false;
}

export async function shrinkWalk(
  world: PbtWorld,
  original: WalkSpec,
  initialFailure: WalkFailure,
  maxTrials = 60,
): Promise<{ spec: WalkSpec; failure: WalkFailure; trials: number }> {
  const targetKey = failureKey(initialFailure);
  let bestSpec: WalkSpec = {
    ...original,
    lines: original.lines.map((l) => ({ ...l })),
    steps: original.steps.slice(0, initialFailure.stepIndex + 1).map((s) => ({ ...s })),
  };
  let bestFailure = initialFailure;
  let trials = 0;

  const tryCandidate = async (candidate: WalkSpec): Promise<boolean> => {
    if (trials >= maxTrials) return false;
    trials++;
    const res = await executeWalk(world, candidate);
    if (!res.ok && failureKey(res.failure) === targetKey) {
      bestSpec = {
        ...candidate,
        steps: candidate.steps.slice(0, res.failure.stepIndex + 1),
      };
      bestFailure = res.failure;
      return true;
    }
    return false;
  };

  // Phase 1: Drop steps (including cascading dependents of removed steps), greedily until fixed point.
  let improved = true;
  while (improved && trials < maxTrials && bestSpec.steps.length > 1) {
    improved = false;
    // Try halving prefix chunks first for fast reduction on longer walks.
    if (bestSpec.steps.length >= 6) {
      const mid = Math.floor(bestSpec.steps.length / 2);
      if (await tryCandidate({ ...bestSpec, steps: bestSpec.steps.slice(mid) })) {
        improved = true;
        continue;
      }
    }
    for (let idx = 0; idx < bestSpec.steps.length && trials < maxTrials; idx++) {
      const removed = bestSpec.steps[idx];
      const nextSteps = bestSpec.steps.filter((s, j) => j !== idx && !referencesStep(s, removed.id));
      if (nextSteps.length === 0 || nextSteps.length === bestSpec.steps.length) continue;
      if (await tryCandidate({ ...bestSpec, steps: nextSteps })) {
        improved = true;
        break;
      }
    }
  }

  // Phase 2: Shrink shipping to 0, drop unused lines, and shrink quantities/deltas/amounts.
  if (bestSpec.shippingMinor > 0 && trials < maxTrials) {
    await tryCandidate({ ...bestSpec, shippingMinor: 0 });
  }

  // Shrink initial quantities toward 1.
  for (let li = 0; li < bestSpec.lines.length && trials < maxTrials; li++) {
    while (bestSpec.lines[li].initialQty > 1 && trials < maxTrials) {
      const nextLines = bestSpec.lines.map((l, idx) => (idx === li ? { ...l, initialQty: l.initialQty - 1 } : l));
      if (!(await tryCandidate({ ...bestSpec, lines: nextLines }))) break;
    }
  }

  // Shrink per-step magnitudes (deltas closer to 0, quantities toward 1, amountMinor halved).
  for (let si = 0; si < bestSpec.steps.length && trials < maxTrials; si++) {
    const op = bestSpec.steps[si];
    if ((op.kind === "edit_direct" || op.kind === "edit_session") && Math.abs(op.delta) > 1) {
      const nextDelta = op.delta > 0 ? op.delta - 1 : op.delta + 1;
      const nextSteps = bestSpec.steps.map((s, idx) => (idx === si ? { ...op, delta: nextDelta } : s));
      await tryCandidate({ ...bestSpec, steps: nextSteps });
    } else if ((op.kind === "refund_line" || op.kind === "return_request") && op.quantity > 1) {
      const nextSteps = bestSpec.steps.map((s, idx) => (idx === si ? { ...op, quantity: op.quantity - 1 } : s));
      await tryCandidate({ ...bestSpec, steps: nextSteps });
    } else if (op.kind === "refund_amount" && op.amountMinor > 100) {
      const nextSteps = bestSpec.steps.map((s, idx) => (idx === si ? { ...op, amountMinor: Math.floor(op.amountMinor / 2) } : s));
      await tryCandidate({ ...bestSpec, steps: nextSteps });
    }
  }

  return { spec: bestSpec, failure: bestFailure, trials };
}

export function formatFailureReport(spec: WalkSpec, failure: WalkFailure, shrunk?: { spec: WalkSpec; failure: WalkFailure; trials: number }): string {
  const showSpec = shrunk ? shrunk.spec : spec;
  const showFailure = shrunk ? shrunk.failure : failure;
  const lineSummary = showSpec.lines.map((l, i) => `L${i}=${l.unitPrice}x${l.initialQty}`).join(", ");
  const header = [
    `PBT FAILURE [${showFailure.kind}:${showFailure.rule}] (seed=${spec.seed})`,
    `  Detail: ${showFailure.detail}`,
    `  Order: ${lineSummary}, shipping=${showSpec.shippingMinor}`,
    shrunk ? `  Shrunk: ${spec.steps.length} -> ${shrunk.spec.steps.length} steps (${shrunk.trials} shrink trials)` : `  Steps: ${spec.steps.length}`,
    `  Sequence:`,
    ...showFailure.trace.map((t, idx) => `    ${idx + 1}. ${t.summary} -> ${t.outcome}`),
    `  Replay: PBT_SEED=${spec.seed} pnpm test:pbt`,
  ];
  return header.join("\n");
}
