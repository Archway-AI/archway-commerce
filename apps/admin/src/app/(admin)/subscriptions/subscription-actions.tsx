"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";

export function SubscriptionContractActions({
  contractId,
  status,
  principalName,
}: {
  contractId: string;
  status: string;
  principalName: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function runAction(action: "pause" | "resume" | "skip" | "cancel") {
    setFeedback(null);
    setBusy(action);
    try {
      const res = await callAdminApi(`/subscription-contracts/${contractId}/${action}`, {
        method: "POST",
        body: { by: principalName },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? `Failed to ${action} subscription.` });
      else {
        setFeedback({ kind: "ok", message: `Subscription ${action} action completed.` });
        router.refresh();
      }
    } finally {
      setConfirmCancel(false);
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <div className="flex flex-wrap gap-2">
        {status === "active" && (
          <>
            <button data-archway-action="cm.subscription.pause"
              type="button"
              disabled={busy !== null}
              onClick={() => runAction("pause")}
              className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
            >
              {busy === "pause" ? "Pausing…" : "Pause"}
            </button>
            <button data-archway-action="cm.subscription.skip"
              type="button"
              disabled={busy !== null}
              onClick={() => runAction("skip")}
              className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
            >
              {busy === "skip" ? "Skipping…" : "Skip next cycle"}
            </button>
          </>
        )}
        {status === "paused" && (
          <button data-archway-action="cm.subscription.resume"
            type="button"
            disabled={busy !== null}
            onClick={() => runAction("resume")}
            className="rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
          >
            {busy === "resume" ? "Resuming…" : "Resume"}
          </button>
        )}
        {status !== "cancelled" && status !== "expired" && (
          <button data-archway-action="cm.subscription.cancel"
            type="button"
            disabled={busy !== null}
            aria-haspopup="dialog"
            onClick={() => setConfirmCancel(true)}
            className="rounded-[var(--radius-sm)] border border-danger/40 bg-surface px-3 min-h-8 py-1 text-xs font-medium text-danger hover:bg-danger/10 disabled:opacity-50"
          >
            {busy === "cancel" ? "Cancelling…" : "Cancel subscription"}
          </button>
        )}
      </div>
      <Dialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel subscription?</DialogTitle>
            <DialogDescription>This stops future renewals. You cannot resume a cancelled subscription.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={busy !== null} onClick={() => setConfirmCancel(false)}>
              Keep subscription
            </Button>
            <Button type="button" variant="destructive" disabled={busy !== null} onClick={() => void runAction("cancel")}>
              {busy === "cancel" ? "Cancelling…" : "Cancel subscription"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function NewSellingPlanGroupForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [appName, setAppName] = useState("");
  const [planName, setPlanName] = useState("Monthly delivery");
  const [interval, setInterval] = useState<"WEEK" | "MONTH" | "YEAR">("MONTH");
  const [discountPercent, setDiscountPercent] = useState("10");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setBusy(true);
    const pct = Number(discountPercent);
    const adjustment =
      Number.isSafeInteger(pct) && pct > 0 && pct <= 100
        ? { type: "percentage" as const, value: pct }
        : { type: "none" as const };
    try {
      const res = await callAdminApi("/selling-plan-groups", {
        method: "POST",
        body: {
          name: name.trim(),
          ...(appName.trim() ? { appName: appName.trim() } : {}),
          options: ["Delivery frequency"],
          plans: [
            {
              name: planName.trim() || "Monthly delivery",
              options: [planName.trim() || "Monthly"],
              billing: { interval, intervalCount: 1 },
              adjustment,
            },
          ],
        },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Failed to create selling plan group." });
      else {
        setName("");
        setAppName("");
        setFeedback({ kind: "ok", message: "Selling plan group created." });
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div>
          <label htmlFor="spg-name" className="mb-1 block text-xs font-medium text-fg">
            Group name
          </label>
          <input
            id="spg-name"
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Subscribe & Save"
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
          />
        </div>
        <div>
          <label htmlFor="spg-app" className="mb-1 block text-xs font-medium text-fg">
            App name <span className="font-normal text-muted">(optional)</span>
          </label>
          <input
            id="spg-app"
            type="text"
            value={appName}
            onChange={(e) => setAppName(e.target.value)}
            placeholder="archway-subscriptions"
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg"
          />
        </div>
        <div>
          <label htmlFor="spg-plan" className="mb-1 block text-xs font-medium text-fg">
            Initial plan
          </label>
          <input
            id="spg-plan"
            type="text"
            required
            value={planName}
            onChange={(e) => setPlanName(e.target.value)}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
          />
        </div>
        <div>
          <label htmlFor="spg-interval" className="mb-1 block text-xs font-medium text-fg">
            Interval
          </label>
          <SimpleSelect
            id="spg-interval"
            ariaLabel="Interval"
            value={interval}
            onValueChange={(v) => setInterval(v as "WEEK" | "MONTH" | "YEAR")}
            options={[
              { value: "WEEK", label: "Weekly" },
              { value: "MONTH", label: "Monthly" },
              { value: "YEAR", label: "Yearly" },
            ]}
          />
        </div>
        <div>
          <label htmlFor="spg-discount" className="mb-1 block text-xs font-medium text-fg">
            Discount %
          </label>
          <input
            id="spg-discount"
            type="number"
            min={0}
            max={100}
            value={discountPercent}
            onChange={(e) => setDiscountPercent(e.target.value)}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 tabular-nums text-sm text-fg"
          />
        </div>
      </div>
      <button
        type="submit" data-archway-action="cm.selling_plan_group.create"
        disabled={busy}
        className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
      >
        {busy ? "Creating…" : "Create selling plan group"}
      </button>
    </form>
  );
}
