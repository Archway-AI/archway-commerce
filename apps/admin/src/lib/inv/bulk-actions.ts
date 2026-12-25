import type { Notice } from "../../components/inv-ui/notices.tsx";
import type { InvWriteResult } from "./client.ts";
import { actionsFor, type PurchaseOrder } from "./po-types.ts";
import type { Transfer } from "./types.ts";

export type TransferSummaryRow = Pick<Transfer, "id" | "name" | "status" | "version">;
export type PurchaseOrderSummaryRow = Pick<PurchaseOrder, "id" | "name" | "status" | "version">;

export function transferBulkEligibility<T extends TransferSummaryRow>(
  rows: readonly T[],
  selectedIds: ReadonlySet<string>,
): {
  selected: T[];
  shippable: T[];
  cancelable: T[];
  deletable: T[];
} {
  const selected = rows.filter((row) => selectedIds.has(row.id));
  return {
    selected,
    shippable: selected.filter((t) => t.status === "DRAFT"),
    cancelable: selected.filter(
      (t) => t.status === "DRAFT" || t.status === "IN_TRANSIT" || t.status === "IN_PROGRESS",
    ),
    deletable: selected.filter((t) => t.status === "DRAFT" || t.status === "CANCELED"),
  };
}

export function purchaseOrderBulkEligibility<T extends PurchaseOrderSummaryRow>(
  rows: readonly T[],
  selectedIds: ReadonlySet<string>,
): {
  selected: T[];
  orderable: T[];
  closable: T[];
  deletable: T[];
} {
  const selected = rows.filter((row) => selectedIds.has(row.id));
  return {
    selected,
    orderable: selected.filter((po) => actionsFor(po.status).order),
    closable: selected.filter((po) => actionsFor(po.status).close),
    deletable: selected.filter((po) => actionsFor(po.status).remove),
  };
}

export function summarizeBulkInvOutcome(
  entitySingular: string,
  entityPlural: string,
  verbPast: string,
  results: readonly { label: string; result: InvWriteResult<unknown> }[],
): Notice {
  const okCount = results.filter((r) => r.result.kind === "ok").length;
  const pending = results.filter(
    (r): r is { label: string; result: Extract<InvWriteResult<unknown>, { kind: "pending" }> } =>
      r.result.kind === "pending",
  );
  const conflicts = results.filter((r) => r.result.kind === "conflict");
  const errors = results.filter(
    (r): r is { label: string; result: Extract<InvWriteResult<unknown>, { kind: "error" }> } =>
      r.result.kind === "error",
  );

  const countLabel = (n: number) => `${n} ${n === 1 ? entitySingular : entityPlural}`;

  if (errors.length === 0 && conflicts.length === 0 && pending.length === 0) {
    return { kind: "ok", message: `${verbPast} ${countLabel(okCount)}.` };
  }

  if (errors.length === 0 && conflicts.length === 0 && pending.length > 0) {
    if (pending.length === 1 && okCount === 0) {
      const first = pending[0]!;
      return {
        kind: "pending",
        requestId: first.result.requestId,
      };
    }
    const parts: string[] = [];
    if (okCount > 0) parts.push(`${verbPast} ${countLabel(okCount)}.`);
    parts.push(`${countLabel(pending.length)} sent for owner approval.`);
    return { kind: "ok", message: parts.join(" ") };
  }

  const firstFailure = errors[0]
    ? `${errors[0].label}: ${errors[0].result.message}`
    : `${conflicts[0]!.label} changed since this page loaded`;
  const failCount = errors.length + conflicts.length;
  const prefixParts: string[] = [];
  if (okCount > 0) prefixParts.push(`${verbPast} ${countLabel(okCount)}.`);
  if (pending.length > 0) prefixParts.push(`${countLabel(pending.length)} awaiting approval.`);
  prefixParts.push(`${countLabel(failCount)} could not be updated (${firstFailure}).`);

  if (conflicts.length > 0 && errors.length === 0 && okCount === 0 && pending.length === 0) {
    return { kind: "conflict", message: prefixParts.join(" ") };
  }
  return { kind: "error", message: prefixParts.join(" ") };
}
