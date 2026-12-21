"use client";

import { useState } from "react";
import { ADJUST_REASON_OPTIONS, MOVE_REASON_OPTIONS, STATE_OPTIONS, stateLabel, stateQuantity, type StateName } from "../../lib/inv/labels.ts";
import type { Unavailable } from "../../lib/inv/types.ts";
import { FormDialog } from "./form-dialog.tsx";
import { NoticeBanner, type Notice } from "./notices.tsx";
import { input, label } from "./styles.ts";
import { useInvWrite } from "./use-invwrite.ts";
import { NativeSelect } from "../ui/native-select.tsx";

/** What a dialog needs to know about one level of one item: names for the title, ids for the request, counts for the choices. */
export type LevelTarget = {
  inventoryItemId: string;
  locationId: string;
  locationName: string;
  title: string;
  variant: string | null;
  available: number;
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
    const res = await run("/inventory/moves", { method: "POST", body: { reason, changes: [{ quantity: n, from: side(from), to: side(to) }] } }, "Quantities moved.");
    if (res.kind === "ok") {
      onClose();
      onSaved("Quantities moved.");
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
              <NativeSelect id="mv-from" value={from} onChange={(e) => setFrom(e.target.value as StateName)} className={input}>
                {STATE_OPTIONS.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label} ({stateQuantity(target, s.value)})
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div>
              <label htmlFor="mv-to" className={label}>
                To
              </label>
              <NativeSelect id="mv-to" value={to} onChange={(e) => setTo(e.target.value as StateName)} className={input}>
                {STATE_OPTIONS.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label} ({stateQuantity(target, s.value)})
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="mv-qty" className={label}>
                Quantity
              </label>
              <input id="mv-qty" type="number" min={1} step={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} className={`${input} tabular-nums`} />
            </div>
            <div>
              <label htmlFor="mv-reason" className={label}>
                Reason
              </label>
              <NativeSelect id="mv-reason" value={reason} onChange={(e) => setReason(e.target.value)} className={input}>
                {MOVE_REASON_OPTIONS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>
        </>
      )}
    </FormDialog>
  );
}

/** Set the available quantity at one location: type the new number, see the change, pick a reason. Saved as one inventoryAdjustQuantities change. */
export function AdjustQuantityDialog({ target, onClose, onSaved }: { target: LevelTarget | null; onClose: () => void; onSaved: (message: string) => void }) {
  return target ? <AdjustForm target={target} onClose={onClose} onSaved={onSaved} /> : null;
}

function AdjustForm({ target, onClose, onSaved }: { target: LevelTarget; onClose: () => void; onSaved: (message: string) => void }) {
  const { run, busy, notice } = useInvWrite();
  const [next, setNext] = useState(String(target.available));
  const [reason, setReason] = useState<string>("correction");
  const [problem, setProblem] = useState<Notice | null>(null);


  const delta = target ? Number(next) - target.available : 0;

  async function submit() {
    setProblem(null);
    const n = Number(next);
    if (!Number.isInteger(n) || n < 0) return setProblem({ kind: "error", message: "Enter a whole number, zero or more." });
    if (delta === 0) return setProblem({ kind: "error", message: "Change the quantity first." });
    const res = await run(
      "/inventory/adjustments",
      { method: "POST", body: { reason, name: "available", changes: [{ delta, inventoryItemId: target.inventoryItemId, locationId: target.locationId }] } },
      "Quantity updated.",
    );
    if (res.kind === "ok") {
      onClose();
      onSaved("Quantity updated.");
    }
  }

  return (
    <FormDialog open title="Adjust available" onClose={onClose} onSubmit={submit} submitLabel="Save" busy={busy} banner={<NoticeBanner notice={problem ?? notice} />}>
      {(
        <>
          <p className="text-sm text-muted">{heading(target)}</p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="adj-qty" className={label}>
                Available
              </label>
              <input id="adj-qty" type="number" min={0} step={1} value={next} onChange={(e) => setNext(e.target.value)} className={`${input} tabular-nums`} />
              <p className="mt-1 text-xs text-muted">
                Now {target.available}
                {Number.isFinite(delta) && delta !== 0 ? `, change ${delta > 0 ? "+" : "−"}${Math.abs(delta)}` : ""}
              </p>
            </div>
            <div>
              <label htmlFor="adj-reason" className={label}>
                Reason
              </label>
              <NativeSelect id="adj-reason" value={reason} onChange={(e) => setReason(e.target.value)} className={input}>
                {ADJUST_REASON_OPTIONS.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </NativeSelect>
            </div>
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
              Alert when available is at or below
            </label>
            <input id="th-qty" type="number" min={0} step={1} value={value} onChange={(e) => setValue(e.target.value)} placeholder="No alert" className={`${input} tabular-nums`} />
            <p className="mt-1 text-xs text-muted">Leave empty to turn the alert off. Currently {target.available} available.</p>
          </div>
        </>
      )}
    </FormDialog>
  );
}
