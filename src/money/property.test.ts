// PBT1: stateful property-based tests over generated money operations
// checked against an independent zero-import per-unit reference model and scripts/check-invariants.sql.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { ensureTemplate } from "../../scripts/lib/test-templates.ts";
import {
  checkConservationAndDb,
  checkLineRefundDecision,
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
import { executeWalk, formatFailureReport, generateWalk, openPbtWorld, shrinkWalk } from "./pbt-engine.ts";
import type { WalkFailure, WalkSpec } from "./pbt-engine.ts";

describe("pbt-oracle: zero-import independent reference model", () => {
  test("pbt-oracle.ts has zero import or require statements", () => {
    const src = readFileSync(new URL("./pbt-oracle.ts", import.meta.url), "utf8");
    const stripped = src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/\bimport\b/.test(stripped), false, "pbt-oracle.ts must not contain any import statement");
    assert.equal(/\brequire\s*\(/.test(stripped), false, "pbt-oracle.ts must not contain any require() call");
  });

  test("Rule 1: conservation and DB money snapshot checks", () => {
    const o = createOracle([{ unitPrice: 201n, initialQty: 2 }], 500n);
    const d0 = derive(o);
    assert.equal(d0.captured, 902n);
    assert.equal(checkConservationAndDb(d0, { capturedMinor: 902n, refundedMinor: 0n, liveRefundedMinor: 0n }), null);
    assert.equal(checkConservationAndDb(d0, { capturedMinor: 901n, refundedMinor: 0n, liveRefundedMinor: 0n })?.rule, "rule1_db_captured_mismatch");

    recordAmountRefund(o, "r1", 902n, [{ stripeRefundId: "re_1", paymentIntent: "pi_1", amount: 902n, status: "pending" }]);
    const d1 = derive(o);
    assert.equal(d1.refundedSucceeded, 0n);
    assert.equal(d1.refundedLive, 902n);
    assert.equal(checkConservationAndDb(d1, { capturedMinor: 902n, refundedMinor: 0n, liveRefundedMinor: 902n }), null);

    recordAmountRefund(o, "r2", 1n, [{ stripeRefundId: "re_2", paymentIntent: "pi_1", amount: 1n, status: "pending" }]);
    const d2 = derive(o);
    assert.equal(checkConservationAndDb(d2, { capturedMinor: 902n, refundedMinor: 0n, liveRefundedMinor: 903n })?.rule, "rule1_conservation_live");
  });

  test("Rule 2 & 3 (B1 class): cut of already-refunded units yields zero credit and cannot pay a raise", () => {
    const o = createOracle(
      [
        { unitPrice: 2000n, initialQty: 1 },
        { unitPrice: 1000n, initialQty: 4 },
      ],
      500n,
    );
    // Refund B x2, cut B 4->2, raise A 1->2 unpaid.
    recordLineRefund(o, "r1", 1, 2, "NO_RESTOCK", 2000n, [{ stripeRefundId: "re_1", paymentIntent: "pi_0", amount: 2000n, status: "succeeded" }]);
    recordEdit(o, "e1", 1, -2);
    recordEdit(o, "e2", 0, 1);

    const d = derive(o);
    assert.equal(d.unappliedCredit, 0n);
    assert.equal(d.netOwed, 2000n);
    assert.equal(d.lines[0].paidUnrefundedActiveUnitIds.length, 1);
    assert.equal(d.lines[0].unpaidActiveUnitIds.length, 1);

    // Accepting line refund of A x2 must fail Rule 2.
    const lineV = checkLineRefundDecision(d, 0, 2, "NO_RESTOCK", 201, 4000n);
    assert.equal(lineV?.rule, "rule2_unpaid_edit_unit_refunded");

    // Accepting return request of A x2 must fail Rule 2.
    const retV = checkReturnRequestDecision(d, 0, 2, 201);
    assert.equal(retV?.rule, "rule2_unpaid_edit_unit_returned");

    // Paying e2 via Stripe settles the raise so A x2 becomes refundable.
    recordEditPayment(o, "e2", 2000n, "pi_1");
    const dPaid = derive(o);
    assert.equal(dPaid.netOwed, 0n);
    assert.equal(dPaid.lines[0].paidUnrefundedActiveUnitIds.length, 2);
    assert.equal(checkLineRefundDecision(dPaid, 0, 2, "NO_RESTOCK", 201, 4000n), null);
    assert.equal(checkLineRefundDecision(dPaid, 0, 2, "NO_RESTOCK", 409, 0n)?.rule, "rule4_stuck_money_line_refund");
  });

  test("Rule 2: cut credit spent via amount refund cannot pay a subsequent raise", () => {
    const o = createOracle(
      [
        { unitPrice: 201n, initialQty: 1 },
        { unitPrice: 333n, initialQty: 2 },
      ],
      500n,
    );
    recordEdit(o, "e1", 1, -1); // +333 unapplied credit
    assert.equal(derive(o).unappliedCredit, 333n);
    recordAmountRefund(o, "a1", 333n, [{ stripeRefundId: "re_a1", paymentIntent: "pi_0", amount: 333n, status: "succeeded" }]);
    assert.equal(derive(o).unappliedCredit, 0n);
    recordEdit(o, "e2", 0, 1); // +201 raise
    const d = derive(o);
    assert.equal(d.netOwed, 201n);
    assert.equal(checkLineRefundDecision(d, 0, 2, "NO_RESTOCK", 201, 402n)?.rule, "rule2_unpaid_edit_unit_refunded");
  });

  test("Rule 3 & 5 (B2 class): failed refund after cut restores cut credit but line only has remaining active units", () => {
    const o = createOracle(
      [
        { unitPrice: 2000n, initialQty: 1 },
        { unitPrice: 1000n, initialQty: 4 },
      ],
      500n,
    );
    recordLineRefund(o, "r1", 1, 2, "NO_RESTOCK", 2000n, [{ stripeRefundId: "re_1", paymentIntent: "pi_0", amount: 2000n, status: "succeeded" }]);
    recordEdit(o, "e1", 1, -2); // cuts the 2 live-refunded units of B
    assert.equal(derive(o).unappliedCredit, 0n);

    // Refund fails -> those 2 cut units now yield 2000 credit, and 2 active units remain on B.
    assert.equal(recordStripeRefundOutcome(o, "re_1", "failed"), true);
    const dAfterFail = derive(o);
    assert.equal(dAfterFail.unappliedCredit, 2000n);
    assert.equal(dAfterFail.lines[1].activeUnitIds.length, 2);
    assert.equal(dAfterFail.lines[1].paidUnrefundedActiveUnitIds.length, 2);

    // Refund cut credit by amount, then refund the 2 active units of B one by one.
    recordAmountRefund(o, "a1", 2000n, [{ stripeRefundId: "re_a1", paymentIntent: "pi_0", amount: 2000n, status: "succeeded" }]);
    recordLineRefund(o, "r2", 1, 1, "NO_RESTOCK", 1000n, [{ stripeRefundId: "re_2", paymentIntent: "pi_0", amount: 1000n, status: "succeeded" }]);
    recordLineRefund(o, "r3", 1, 1, "NO_RESTOCK", 1000n, [{ stripeRefundId: "re_3", paymentIntent: "pi_0", amount: 1000n, status: "succeeded" }]);

    // A 3rd unit refund on a line holding 2 units must fail Rule 3.
    const v = checkLineRefundDecision(derive(o), 1, 1, "NO_RESTOCK", 201, 1000n);
    assert.equal(v?.rule, "rule3_double_or_cut_unit_refunded");
  });

  test("Rule 4: no stuck money for line refund and received return refund, and valid 409 guards", () => {
    const o = createOracle([{ unitPrice: 333n, initialQty: 3 }], 0n);
    // CANCEL 1 unit, then cut 2 units (cuts the 1 refunded + 1 paid) -> 1 active paid unrefunded, cancelledByRefund=1.
    recordLineRefund(o, "r1", 0, 1, "CANCEL", 333n, [{ stripeRefundId: "re_1", paymentIntent: "pi_0", amount: 333n, status: "succeeded" }]);
    recordEdit(o, "e1", 0, -2);
    const d = derive(o);
    // CANCEL of 1 more unit may legally 409 (active=1, cancelledByRefund=1), but NO_RESTOCK must NOT 409!
    assert.equal(checkLineRefundDecision(d, 0, 1, "CANCEL", 409, 0n), null);
    assert.equal(checkLineRefundDecision(d, 0, 1, "NO_RESTOCK", 409, 0n)?.rule, "rule4_stuck_money_line_refund");

    // Received return refund must not 409 when clean.
    const o2 = createOracle([{ unitPrice: 201n, initialQty: 2 }], 500n);
    recordReturnRequest(o2, "ret1", 0, 1);
    recordReturnApprove(o2, "ret1");
    recordReturnReceive(o2, "ret1");
    assert.equal(checkReturnRefundDecision(o2, derive(o2), "ret1", 409, 0n)?.rule, "rule4_stuck_money_return_refund");
    recordReturnRefund(o2, "rf1", "ret1", 201n, [{ stripeRefundId: "re_rf1", paymentIntent: "pi_0", amount: 201n, status: "succeeded" }]);
    // Second refund on same return must fail Rule 3.
    assert.equal(checkReturnRefundDecision(o2, derive(o2), "ret1", 201, 201n)?.rule, "rule3_return_double_refund");
  });
});

describe("PBT1: stateful money property tests", () => {
  test("random money operation walks obey oracle rules and check-invariants.sql after every step", async () => {
    const singleSeed = process.env.PBT_SEED !== undefined && process.env.PBT_SEED !== "" ? Number(process.env.PBT_SEED) : null;
    const baseSeed = process.env.PBT_BASE_SEED ? Number(process.env.PBT_BASE_SEED) : 1;
    const walkCount = singleSeed !== null ? 1 : process.env.PBT_WALKS ? Number(process.env.PBT_WALKS) : 200;
    const shouldShrink = process.env.PBT_SHRINK !== "0";
    const reportAll = process.env.PBT_REPORT_ALL === "1";
    const defaultWorkers = Math.min(6, Math.max(1, availableParallelism() - 1));
    const workerCount = Math.min(
      walkCount,
      process.env.PBT_CONCURRENCY ? Math.max(1, Number(process.env.PBT_CONCURRENCY)) : defaultWorkers,
    );

    const seeds = singleSeed !== null ? [singleSeed] : Array.from({ length: walkCount }, (_, i) => baseSeed + i);
    if (process.env.DATABASE_URL) {
      await ensureTemplate(process.env.DATABASE_URL, "plain");
    }

    const startedAt = performance.now();
    let totalSteps = 0;
    const rawFailures: { spec: WalkSpec; failure: WalkFailure }[] = [];

    if (workerCount === 1) {
      const world = await openPbtWorld("pbt0");
      try {
        for (const seed of seeds) {
          const spec = generateWalk(seed);
          const result = await executeWalk(world, spec);
          if (result.ok) {
            totalSteps += result.stepsExecuted;
          } else {
            totalSteps += result.failure.stepIndex + 1;
            rawFailures.push({ spec, failure: result.failure });
            if (!reportAll) break;
          }
        }
      } finally {
        await world.close();
      }
    } else {
      const shards: number[][] = Array.from({ length: workerCount }, () => []);
      for (let i = 0; i < seeds.length; i++) shards[i % workerCount].push(seeds[i]);
      const stopBuffer = new SharedArrayBuffer(4);
      const workerUrl = new URL("./pbt-worker.ts", import.meta.url);
      const results = await Promise.all(
        shards.map(
          (shard, workerId) =>
            new Promise<{ totalSteps: number; failures: { spec: WalkSpec; failure: WalkFailure }[] }>((resolve, reject) => {
              const w = new Worker(workerUrl, { workerData: { workerId, seeds: shard, reportAll, stopBuffer } });
              let settled = false;
              w.on("message", (msg) => {
                settled = true;
                resolve(msg);
              });
              w.on("error", (err) => {
                if (!settled) {
                  settled = true;
                  reject(err);
                }
              });
              w.on("exit", (code) => {
                if (!settled) {
                  settled = true;
                  reject(new Error(`PBT worker ${workerId} exited with code ${code}`));
                }
              });
            }),
        ),
      );
      for (const r of results) {
        totalSteps += r.totalSteps;
        rawFailures.push(...r.failures);
      }
    }

    rawFailures.sort((a, b) => a.spec.seed - b.spec.seed);

    if (!reportAll && rawFailures.length > 0) {
      const first = rawFailures[0];
      let shrunk: { spec: WalkSpec; failure: WalkFailure; trials: number } | undefined;
      if (shouldShrink) {
        const shrinkWorld = await openPbtWorld("pbtsh");
        try {
          shrunk = await shrinkWalk(shrinkWorld, first.spec, first.failure);
        } finally {
          await shrinkWorld.close();
        }
      }
      const elapsed = (performance.now() - startedAt) / 1000;
      const report = formatFailureReport(first.spec, first.failure, shrunk);
      console.error(report);
      console.error(`PBT stats: failed on seed=${first.spec.seed} after ${totalSteps} steps in ${elapsed.toFixed(2)}s (${workerCount} workers)`);
      assert.fail(report);
    }

    const byRule = new Map<string, { spec: WalkSpec; failure: WalkFailure; shrunk?: { spec: WalkSpec; failure: WalkFailure; trials: number } }[]>();
    for (const item of rawFailures) {
      const k = `${item.failure.kind}:${item.failure.rule}`;
      const list = byRule.get(k) ?? [];
      list.push(item);
      byRule.set(k, list);
    }

    if (reportAll && shouldShrink && byRule.size > 0) {
      const shrinkWorld = await openPbtWorld("pbtsh");
      try {
        for (const list of byRule.values()) {
          shrinkWorld.markDirty();
          list[0].shrunk = await shrinkWalk(shrinkWorld, list[0].spec, list[0].failure);
        }
      } finally {
        await shrinkWorld.close();
      }
    }

    const elapsedMs = performance.now() - startedAt;
    const elapsedSec = elapsedMs / 1000;
    const msPerWalk = seeds.length > 0 ? elapsedMs / seeds.length : 0;
    console.error(
      `PBT1: ${seeds.length} walks, ${totalSteps} steps, ${elapsedSec.toFixed(2)}s (${msPerWalk.toFixed(1)} ms/walk, ${workerCount} workers), ${rawFailures.length} failure(s)`,
    );

    if (rawFailures.length > 0) {
      const sections: string[] = [
        `PBT1 REPORT_ALL: ${rawFailures.length} failing walk(s) across ${seeds.length} walks (${byRule.size} distinct rule(s)):`,
      ];
      for (const [k, list] of byRule.entries()) {
        const first = list[0];
        sections.push(
          `\n--- ${k} (${list.length} occurrence(s), seeds: ${list.slice(0, 10).map((x) => x.spec.seed).join(", ")}${list.length > 10 ? ", ..." : ""}) ---`,
        );
        sections.push(formatFailureReport(first.spec, first.failure, first.shrunk));
      }
      const summary = sections.join("\n");
      console.error(summary);
      assert.fail(summary);
    }
  });
});
