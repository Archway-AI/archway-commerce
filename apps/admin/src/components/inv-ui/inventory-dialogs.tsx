"use client";

import { adjustedQuantity } from "../../lib/inv/stock-change.ts";
import { useState } from "react";
import { ADJUST_REASON_OPTIONS, MOVE_REASON_OPTIONS, STATE_OPTIONS, stateLabel, stateQuantity, type StateName } from "../../lib/inv/labels.ts";
import type { Unavailable } from "../../lib/inv/types.ts";
import { FormDialog } from "./form-dialog.tsx";
import { NoticeBanner, type Notice } from "./notices.tsx";
import { input, label } from "./styles.ts";
import { useInvWrite } from "./use-invwrite.ts";
import { SimpleSelect } from "../ui/select.tsx";

/** What a dialog needs to know about one level of one item: names for the title, ids for the request, counts for the choices. */
type Adjustment = {
  inventoryAdjustmentGroup: { changes: { name: StateName; quantityAfterChange: number }[] };
};

function confirmedCounts(data: Adjustment) {
  return data?.inventoryAdjustmentGroup?.changes?.map(c => `${stateLabel(c.name)}: ${c.quantityAfterChange}`).join(", ") ?? "";
}

export type LevelTarget = {
  inventoryItemId: string;
  locationId: string;
  locationName: string;
  title: string;
  variant: string | null;
  available: number;
  onHand: number;
  unavailable: Unavailable;
  lowStockThreshold: number | null;
};

const heading = (t: LevelTarget) => `${t.title}${t.variant ? ` · ${t.variant}` : ""} at ${t.locationName}`;

/** inventoryMoveQuantities: shift units between Available and an unavailable state (damaged, quality control, safety stock, other) at one location. */
export function MoveQuantityDialog({ target, onClose, onSaved }: { target: LevelTarget | null; onClose: () => void; onSaved: (message: string) => void }) {
  return target ? <MoveForm target={target} onClose={onClose} onSaved={onSaved} /> : null;
}

function MoveForm({ target, onClose, onSaved }: { target: LevelTarget; onClose: () => void; onSaved: (message: string) => void }) {
  const { run, busy, notice } = useInvWrite();
  const [from, setFrom] = useState<StateName>("available");
  const [to, setTo] = useState<StateName>("damaged");
  const [quantity, setQuantity] = useState("1");
  const [reason, setReason] = useState<string>("correction");
  const [problem, setProblem] = useState<Notice | null>(null);


  async function submit() {
    setProblem(null);
    const n = Number(quantity);
    if (from === to) return setProblem({ kind: "error", message: "Choose two different quantities to move between." });
    if (!Number.isInteger(n) || n < 1) return setProblem({ kind: "error", message: "Enter a whole number of at least 1." });
    if (n > stateQuantity(target, from)) return setProblem({ kind: "error", message: `Only ${stateQuantity(target, from)} units are in ${stateLabel(from)}.` });
    const side = (name: StateName) => ({ locationId: target.locationId, inventoryItemId: target.inventoryItemId, name });
    const res = await run<Adjustment>("/inventory/moves", { method: "POST", body: { reason, changes: [{ quantity: n, from: side(from), to: side(to) }] } }, "Quantities moved.");
    if (res.kind === "ok") {
      onClose();
      onSaved(`Quantities moved. ${confirmedCounts(res.data)}`);
    }
  }

  return (
    <FormDialog
      open
      title="Move quantity"
      onClose={onClose}
      onSubmit={submit}
      submitLabel="Move"
      busy={busy}
      banner={<NoticeBanner notice={problem ?? notice} />}
    >
      {(
        <>
          <p className="text-sm text-muted">{heading(target)}</p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="mv-from" className={label}>
                From
              </label>
              <SimpleSelect id="mv-from" value={from} onValueChange={v => setFrom(v as StateName)} className="w-full"
                options={STATE_OPTIONS.map(s => ({ value: s.value, label: `${s.label} (${stateQuantity(target, s.value)})` }))} />
            </div>
            <div>
              <label htmlFor="mv-to" className={label}>
                To
              </label>
              <SimpleSelect id="mv-to" value={to} onValueChange={v => setTo(v as StateName)} className="w-full"
                options={STATE_OPTIONS.map(s => ({ value: s.value, label: `${s.label} (${stateQuantity(target, s.value)})` }))} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="mv-qty" className={label}>
                Quantity
              </label>
              <input id="mv-qty" type="number" min={1} step={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} className={`${input} tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`} />
            </div>
            <div>
              <label htmlFor="mv-reason" className={label}>
                Reason
              </label>
              <SimpleSelect id="mv-reason" value={reason} onValueChange={setReason} className="w-full text-sm! font-normal!"
                options={MOVE_REASON_OPTIONS} />
            </div>
          </div>
          {from !== to && Number.isSafeInteger(Number(quantity)) && Number(quantity) > 0 && Number(quantity) <= stateQuantity(target, from) && (
            <p className="text-[13px] text-muted" role="status">
              After the move, {stateQuantity(target, from) - Number(quantity)} {stateLabel(from).toLowerCase()} and {stateQuantity(target, to) + Number(quantity)} {stateLabel(to).toLowerCase()}.
            </p>
          )}
        </>
      )}
    </FormDialog>
  );
}

/** Adjust the available quantity at one location: type the change, see the new number, pick a reason. Saved as one inventoryAdjustQuantities change. */
export function AdjustQuantityDialog({ target, onClose, onSaved }: { target: LevelTarget | null; onClose: () => void; onSaved: (message: string) => void }) {
  return target ? <AdjustForm target={target} onClose={onClose} onSaved={onSaved} /> : null;
}

function AdjustForm({ target, onClose, onSaved }: { target: LevelTarget; onClose: () => void; onSaved: (message: string) => void }) {
  const { run, busy, notice } = useInvWrite();
  const [change, setChange] = useState("");
  const [reason, setReason] = useState<string>("correction");
  const [problem, setProblem] = useState<Notice | null>(null);


  const delta = Number(change);
  const after = adjustedQuantity(target.available, change);

  async function submit() {
    setProblem(null);
    if (after === null) return setProblem({ kind: "error", message: "Enter a whole number that leaves zero or more ready to sell." });
    if (delta === 0) return setProblem({ kind: "error", message: "Change the quantity first." });
    const res = await run<Adjustment>(
      "/inventory/adjustments",
      { method: "POST", body: { reason, name: "available", changes: [{ delta, inventoryItemId: target.inventoryItemId, locationId: target.locationId }] } },
      "Quantity updated.",
    );
    if (res.kind === "ok") {
      onClose();
      onSaved(`Quantity updated. ${confirmedCounts(res.data)}`);
    }
  }

  return (
    <FormDialog open title="Adjust stock" onClose={onClose} onSubmit={submit} submitLabel="Save adjustment" busy={busy} banner={<NoticeBanner notice={problem ?? notice} />}>
      {(
        <>
          <p className="text-sm text-muted">Review the current and projected quantities for {target.locationName}. {target.title}{target.variant && ` · ${target.variant}`}</p>
          <div className="grid gap-3">
            <div>
              <label htmlFor="adj-qty" className={label}>Change</label>
              <input id="adj-qty" type="number" min={-target.available} step={1} required value={change} onChange={e => setChange(e.target.value)} className={`${input} tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`} />
              <p className="mt-1 text-[13px] text-dim">At least zero must remain ready to sell.</p>
            </div>
            <div>
              <label htmlFor="adj-reason" className={label}>
                Reason
              </label>
              <SimpleSelect id="adj-reason" value={reason} onValueChange={setReason} className="w-full text-sm! font-normal!"
                options={ADJUST_REASON_OPTIONS} />
            </div>
            <dl className="space-y-2 px-3 text-sm tabular-nums [&_dt]:text-[13px] [&_dt]:text-muted">
              <div className="flex justify-between"><dt>In stock now</dt><dd>{target.onHand}</dd></div>
              <div className="flex justify-between"><dt>After adjustment</dt><dd>{after === null ? "Not known" : adjustedQuantity(target.onHand, change) ?? "Not known"}</dd></div>
            </dl>
          </div>
        </>
      )}
    </FormDialog>
  );
}

/** The low stock alert of one item at one location: the available quantity at or under which the store flags it. Empty clears it. */
export function ThresholdDialog({ target, onClose, onSaved }: { target: LevelTarget | null; onClose: () => void; onSaved: (message: string) => void }) {
  return target ? <ThresholdForm target={target} onClose={onClose} onSaved={onSaved} /> : null;
}

function ThresholdForm({ target, onClose, onSaved }: { target: LevelTarget; onClose: () => void; onSaved: (message: string) => void }) {
  const { run, busy, notice } = useInvWrite();
  const [value, setValue] = useState(target.lowStockThreshold === null ? "" : String(target.lowStockThreshold));
  const [problem, setProblem] = useState<Notice | null>(null);


  async function submit() {
    setProblem(null);
    const trimmed = value.trim();
    const n = trimmed === "" ? null : Number(trimmed);
    if (n !== null && (!Number.isInteger(n) || n < 0)) return setProblem({ kind: "error", message: "Enter a whole number, zero or more, or leave it empty." });
    const res = await run(
      `/variants/${target.inventoryItemId}/low-stock-threshold`,
      { method: "PUT", body: { locationId: target.locationId, lowStockThreshold: n } },
      n === null ? "Low stock alert removed." : "Low stock alert saved.",
    );
    if (res.kind === "ok") {
      onClose();
      onSaved(n === null ? "Low stock alert removed." : "Low stock alert saved.");
    }
  }

  return (
    <FormDialog open title="Low stock alert" onClose={onClose} onSubmit={submit} submitLabel="Save" busy={busy} banner={<NoticeBanner notice={problem ?? notice} />}>
      {(
        <>
          <p className="text-sm text-muted">{heading(target)}</p>
          <div>
            <label htmlFor="th-qty" className={label}>
              Alert when Ready to sell is at or below
            </label>
            <input id="th-qty" type="number" min={0} step={1} value={value} onChange={(e) => setValue(e.target.value)} placeholder="No alert" className={`${input} tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`} />
            <p className="mt-1 text-[13px] text-dim">Leave empty to turn the alert off. Currently {target.available} ready to sell.</p>
          </div>
        </>
      )}
    </FormDialog>
  );
}
