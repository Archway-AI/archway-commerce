"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { callAdminApi } from "../../../components/governed-notice.tsx";
import { unknownOutcomeMessage } from "../../../lib/settings-write.ts";
import type { ReturnPolicyResponse, ReturnPolicyView } from "../../../lib/engine-types.ts";
import { fractionDigitsForCurrency, inputToMinor, minorToInput } from "../../../lib/format.ts";

export function ReturnPolicyForm({
  initialPolicy: opened,
  currency,
}: {
  initialPolicy: ReturnPolicyView;
  currency: string;
}) {
  const router = useRouter();
  const [initialPolicy, setInitialPolicy] = useState(opened);
  const [returnWindowDays, setReturnWindowDays] = useState(String(initialPolicy.returnWindowDays));
  const [finalSaleTags, setFinalSaleTags] = useState(initialPolicy.finalSaleTags.join(", "));
  const [restockingFeePercent, setRestockingFeePercent] = useState(String(initialPolicy.restockingFeePercent));
  const [freeReturnShipping, setFreeReturnShipping] = useState(initialPolicy.freeReturnShipping);
  const [shippingFee, setShippingFee] = useState(minorToInput(initialPolicy.returnShippingFeeMinor, currency));
  const [allowExchanges, setAllowExchanges] = useState(initialPolicy.allowExchanges);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "approval" | "conflict" | "error"; message?: string } | null>(null);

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
    setBusy(true);
    const tags = finalSaleTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    try {
      const res = await callAdminApi<ReturnPolicyResponse>("/return-policy", {
        method: "PUT",
        body: {
          returnWindowDays: Number(returnWindowDays),
          finalSaleTags: tags,
          restockingFeePercent: Number(restockingFeePercent),
          freeReturnShipping,
          ...(freeReturnShipping ? {} : { returnShippingFeeMinor: inputToMinor(shippingFee, currency) }),
          allowExchanges,
          expectedVersion: initialPolicy.version,
        },
      });
      if (res.pending) {
        setStatus({ kind: "approval" });
      } else if (!res.ok) {
        if (res.status === 409 && /version/i.test(res.error ?? "")) {
          setStatus({ kind: "conflict" });
        } else {
          setStatus({ kind: "error", message: res.error ?? "Could not save return rules." });
        }
      } else if (res.data?.returnPolicy) {
        setInitialPolicy(res.data.returnPolicy);
        resetForm(res.data.returnPolicy);
        setStatus({ kind: "ok", message: "Return rules saved." });
      } else {
        setStatus({ kind: "error", message: unknownOutcomeMessage(false) });
      }
    } catch {
      setStatus({ kind: "error", message: unknownOutcomeMessage(false) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={handleSave} onChange={() => setStatus(null)} className="space-y-4">
      {status?.kind === "ok" && (
        <div role="status" className="banner banner-ok text-xs font-medium text-fg">
          {status.message}
        </div>
      )}
      {status?.kind === "approval" && (
        <div role="status" className="banner banner-warn text-xs">
          <p className="font-medium text-fg">Needs approval from an owner</p>
          <p className="mt-0.5 text-muted">Your return rule changes have been submitted for review.</p>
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

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="ret-window" className="mb-1 block text-xs font-medium text-fg">
            Return window (days)
          </label>
          <input
            id="ret-window"
            type="number"
            required
            disabled={busy}
            min={0}
            max={3650}
            value={returnWindowDays}
            onChange={(e) => setReturnWindowDays(e.target.value)}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
          />
          <p className="mt-1 text-xs text-muted">The window starts on fulfilment or the order date. Set it to 0 to close returns.</p>
        </div>

        <div>
          <label htmlFor="ret-restock" className="mb-1 block text-xs font-medium text-fg">
            Restocking fee (%)
          </label>
          <input
            id="ret-restock"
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
          <p className="mt-1 text-xs text-muted">Set to 0 for no restocking fee.</p>
        </div>
      </div>

      <div>
        <label htmlFor="ret-tags" className="mb-1 block text-xs font-medium text-fg">
          Final-sale product tags
        </label>
        <input
          id="ret-tags"
          disabled={busy}
          type="text"
          value={finalSaleTags}
          onChange={(e) => setFinalSaleTags(e.target.value)}
          placeholder="final-sale, clearance"
          className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
        />
        <p className="mt-1 text-xs text-muted">Comma-separated tags. Products with these tags or marked final sale cannot be returned.</p>
      </div>

      <div className="space-y-2 border-t border-line pt-3">
        <label className="flex items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            disabled={busy}
            checked={freeReturnShipping}
            onChange={(e) => setFreeReturnShipping(e.target.checked)}
          />
          Offer free return shipping
        </label>

        {!freeReturnShipping && (
          <div className="max-w-xs pl-6">
            <label htmlFor="ret-ship-fee" className="mb-1 block text-xs font-medium text-fg">
              Flat return shipping fee ({currency})
            </label>
            <input
              id="ret-ship-fee"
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
          <input
            type="checkbox"
            disabled={busy}
            checked={allowExchanges}
            onChange={(e) => setAllowExchanges(e.target.checked)}
          />
          Show exchange options in the customer returns portal
        </label>
        <p className="text-xs text-muted">Exchange requests cannot be processed yet. Turn this off to offer refunds only.</p>
      </div>

      {/* Contextual save bar */}
      {dirty && (
        <div className="flex items-center justify-between rounded-[var(--radius-md)] border border-line-strong bg-surface-strong px-4 py-2.5">
          <span className="text-xs font-medium text-fg">Unsaved changes</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => resetForm(initialPolicy)}
              className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-xs font-medium text-fg hover:bg-hover"
            >
              Discard
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-[var(--radius-sm)] bg-primary px-3.5 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}
    </form>
  );
}
