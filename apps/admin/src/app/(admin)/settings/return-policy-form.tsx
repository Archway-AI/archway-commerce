"use client";

import { Checkbox as SharedCheckbox, SidePanel, Button } from "@archwayai/ui/ui";
import Link from "next/link";
import { SettingsMore } from "./settings-menu.tsx";
import { SectionCard } from "../../../components/settings-screen.tsx";
import { LeaveGuard, requestLeave, SaveBar } from "../../../components/save-bar.tsx";
import { useConfirmedWrite } from "../../../components/use-confirmed-write.ts";
import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { unknownOutcomeMessage } from "../../../lib/settings-write.ts";
import type { ReturnPolicyResponse, ReturnPolicyView } from "../../../lib/engine-types.ts";
import { fractionDigitsForCurrency, moneyProblem, minorUnits, minorToInput } from "../../../lib/format.ts";

export function ReturnPolicyForm({
  initialPolicy: opened,
  currency,
}: {
  initialPolicy: ReturnPolicyView;
  currency: string;
}) {
  const [panel, setPanel] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const write = useConfirmedWrite({ allowNoContent: true });
  const router = useRouter();
  const [initialPolicy, setInitialPolicy] = useState(opened);
  const [returnWindowDays, setReturnWindowDays] = useState(String(initialPolicy.returnWindowDays));
  const [finalSaleTags, setFinalSaleTags] = useState(initialPolicy.finalSaleTags.join(", "));
  const [restockingFeePercent, setRestockingFeePercent] = useState(String(initialPolicy.restockingFeePercent));
  const [freeReturnShipping, setFreeReturnShipping] = useState(initialPolicy.freeReturnShipping);
  const [shippingFee, setShippingFee] = useState(minorToInput(initialPolicy.returnShippingFeeMinor, currency));
  const [allowExchanges, setAllowExchanges] = useState(initialPolicy.allowExchanges);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "approval" | "conflict" | "error"; message?: string; requestId?: string } | null>(null);

  const dirty =
    returnWindowDays !== String(initialPolicy.returnWindowDays) ||
    finalSaleTags !== initialPolicy.finalSaleTags.join(", ") ||
    restockingFeePercent !== String(initialPolicy.restockingFeePercent) ||
    freeReturnShipping !== initialPolicy.freeReturnShipping ||
    (!freeReturnShipping && shippingFee !== minorToInput(initialPolicy.returnShippingFeeMinor, currency)) ||
    allowExchanges !== initialPolicy.allowExchanges;

  function resetForm(policy: ReturnPolicyView) {
    setReturnWindowDays(String(policy.returnWindowDays));
    setFinalSaleTags(policy.finalSaleTags.join(", "));
    setRestockingFeePercent(String(policy.restockingFeePercent));
    setFreeReturnShipping(policy.freeReturnShipping);
    setShippingFee(minorToInput(policy.returnShippingFeeMinor, currency));
    setAllowExchanges(policy.allowExchanges);
    setStatus(null);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setStatus(null);
    const problem = freeReturnShipping ? null : moneyProblem(shippingFee, currency);
    if (problem) return setStatus({ kind: "error", message: "Return shipping. " + problem });
    setBusy(true);
    const tags = finalSaleTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    try {
      const res = await write<ReturnPolicyResponse>("/return-policy", {
        method: "PUT",
        body: { ...Object.fromEntries(Object.entries({
          returnWindowDays: Number(returnWindowDays),
          finalSaleTags: tags,
          restockingFeePercent: Number(restockingFeePercent),
          freeReturnShipping,
          ...(freeReturnShipping ? {} : { returnShippingFeeMinor: minorUnits(shippingFee.trim(), currency) }),
          allowExchanges,
        }).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(initialPolicy[key as keyof ReturnPolicyView]))),
          expectedVersion: initialPolicy.version,
        },
      });
      if (res.pending) {
        setStatus({ kind: "approval", requestId: res.pending.requestId, message: res.pending.notSent ?? "Your return rule changes have been submitted for review." });
      } else if (!res.ok) {
        if (res.status === 409 && /version/i.test(res.error ?? "")) {
          setStatus({ kind: "conflict" });
        } else {
          setStatus({ kind: "error", message: res.error ?? "Could not save return rules." });
        }
      } else {
        if (res.data?.returnPolicy) {
          setInitialPolicy(res.data.returnPolicy);
          resetForm(res.data.returnPolicy);
        } else {
          router.refresh();
        }
        setStatus({ kind: "ok", message: "Return rules saved." });
      }
    } catch {
      setStatus({ kind: "error", message: unknownOutcomeMessage(false) });
    } finally {
      setBusy(false);
    }
  }

  const fields = (inPanel: boolean) => (
    <form ref={inPanel === panel ? form : undefined} onSubmit={handleSave} onChange={() => setStatus(null)} className="space-y-4">
      {status?.kind === "ok" && (
        <div role="status" className="banner banner-ok text-xs font-medium text-fg">
          {status.message}
        </div>
      )}
      {status?.kind === "approval" && (
        <div role="status" className="banner banner-warn text-xs">
          <p className="font-medium text-fg">Approval request</p>
          <p className="mt-0.5 text-muted">{status.message}</p>
          <Link className="underline" href={`/approvals/${status.requestId}`}>View approval request</Link>
        </div>
      )}
      {status?.kind === "conflict" && (
        <div role="alert" className="banner banner-warn flex items-center gap-3 text-xs">
          <span>This item changed since you opened it.</span>
          <button
            type="button"
            onClick={() => router.refresh()}
            className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1 font-medium text-fg"
          >
            Reload
          </button>
        </div>
      )}
      {status?.kind === "error" && (
        <div role="alert" className="banner banner-err text-xs font-medium">
          {status.message}
        </div>
      )}

      <div className={inPanel ? "grid gap-4" : "grid gap-4 sm:grid-cols-2"}>
        <div>
          <label htmlFor={inPanel ? "panel-ret-window" : "ret-window"} className="mb-1.5 block text-[13px] font-medium text-fg">
            Return window, days
          </label>
          <input
            id={inPanel ? "panel-ret-window" : "ret-window"}
            type="number"
            required
            disabled={busy}
            min={0}
            max={3650}
            value={returnWindowDays}
            onChange={(e) => setReturnWindowDays(e.target.value)}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
          />
          <p className="mt-1 text-[13px] text-muted">0 closes returns. Enter 0–3,650 whole days.</p>
        </div>
        <div>
          {inPanel ? <dl className="flex justify-between text-sm">
            <dt className="text-[13px] text-muted">Starts on</dt>
            <dd>Fulfillment date</dd>
          </dl> : <label className="block text-[13px] font-medium">The window starts on
            <select disabled className="mt-1.5 block h-9 w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 text-sm font-normal text-fg">
              <option>Fulfillment date</option>
            </select>
          </label>}
          <p className="mt-1 text-[13px] text-muted">Latest fulfillment, or the order date if unfulfilled.</p>
        </div>

        <div className="col-span-full">
          <label htmlFor={inPanel ? "panel-ret-restock" : "ret-restock"} className="mb-1.5 block text-[13px] font-medium text-fg">
            Restocking fee (%)
          </label>
          <input
            id={inPanel ? "panel-ret-restock" : "ret-restock"}
            type="number"
            required
            disabled={busy}
            min={0}
            max={100}
            step="0.01"
            value={restockingFeePercent}
            onChange={(e) => setRestockingFeePercent(e.target.value)}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
          />
          <p className="mt-1 text-[13px] text-muted">0 means no fee. Enter 0–100%.</p>
        </div>
      </div>

      <div>
        <label htmlFor={inPanel ? "panel-ret-tags" : "ret-tags"} className="mb-1.5 block text-[13px] font-medium text-fg">
          Final sale product tags
        </label>
        <input
          id={inPanel ? "panel-ret-tags" : "ret-tags"}
          disabled={busy}
          type="text"
          value={finalSaleTags}
          onChange={(e) => setFinalSaleTags(e.target.value)}
          placeholder="final-sale, clearance"
          className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
        />
        <p className="mt-1 text-[13px] text-muted">Products with these tags cannot be returned. Items marked final sale are also excluded.</p>
      </div>

      <div className="space-y-3">
        <label className="flex items-center gap-2 text-sm text-fg">
          <SharedCheckbox
            disabled={busy}
            checked={freeReturnShipping}
            onCheckedChange={selectedValue => setFreeReturnShipping(selectedValue === true)}
          />
          Offer free return shipping
        </label>

        {!freeReturnShipping && (
          <div className="max-w-xs pl-6">
            <label htmlFor={inPanel ? "panel-ret-ship-fee" : "ret-ship-fee"} className="mb-1.5 block text-[13px] font-medium text-fg">
              Flat return shipping fee ({currency})
            </label>
            <input
              id={inPanel ? "panel-ret-ship-fee" : "ret-ship-fee"}
              type="number"
              required
              disabled={busy}
              min={0}
              step={fractionDigitsForCurrency(currency) === 0 ? "1" : "0.01"}
              value={shippingFee}
              onChange={(e) => setShippingFee(e.target.value)}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
            />
          </div>
        )}

        <label className="flex items-center gap-2 text-sm text-fg">
          <SharedCheckbox
            disabled={busy}
            checked={allowExchanges}
            onCheckedChange={selectedValue => setAllowExchanges(selectedValue === true)}
          />
          Show exchange options to customers
        </label>
        <p className="-mt-2 pl-6 text-[13px] text-muted">Exchange requests cannot be processed yet.</p>
      </div>

    </form>
  );

  function close() {
    resetForm(initialPolicy);
    setPanel(false);
  }

  return (
    <>
      <SettingsMore>
        <button type="button" disabled={busy} onClick={() => setPanel(true)} className="py-2 text-sm hover:underline">
          Edit return rules
        </button>
      </SettingsMore>
      <SectionCard title="Return rules">
        {fields(false)}
      </SectionCard>
      {panel ? (
        <SidePanel title="Return rules" onClose={() => { if (!busy) requestLeave(close); }} footer={
          <div className="flex w-full justify-end gap-2">
            <Button variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
            <Button disabled={!dirty || busy} onClick={() => form.current?.requestSubmit()} data-archway-action="cm.return_policy.set">{busy ? "Saving…" : "Save"}</Button>
          </div>
        }>
          <LeaveGuard dirty={dirty} />
          {fields(true)}
        </SidePanel>
      ) : (
        <SaveBar alwaysVisible dirty={dirty} saving={busy} onSave={() => form.current?.requestSubmit()}
          onDiscard={() => resetForm(initialPolicy)} action="cm.return_policy.set" />
      )}
    </>
  );
}
