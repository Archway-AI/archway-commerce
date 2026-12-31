"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { Card } from "../../../components/ui.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import type { ProductSummary, SellingPlanGroupView } from "../../../lib/engine-types.ts";
import { formatDateShort } from "../../../lib/format.ts";
import {
  CATEGORY_LABEL,
  MAX_AFTER_DAYS,
  PLAN_CATEGORIES,
  attachmentSummary,
  blankGroup,
  blankPlan,
  createBody,
  editablePlan,
  groupFormFrom,
  isDeferredCategory,
  planSummary,
  updateBody,
  type GroupForm,
  type PlanCategory,
  type PlanForm,
} from "../../../lib/selling-plan-form.ts";
import { SellingPlanResourcePicker } from "./resource-picker.tsx";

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

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg";
const LABEL = "mb-1 block text-xs font-medium text-fg";

/** The group a save is for: its id, the version the page read, and the plan the form holds. Absent while creating a group. */
export type SellingPlanGroupEdit = { id: string; version: number; planId: string; initial: GroupForm };

/**
 * One form for every selling plan category. A subscription asks for an interval, a discount and a trial; a pre-order or try-before-you-buy plan asks
 * for the deposit taken at checkout, when the rest is charged and when the order ships. lib/selling-plan-form.ts turns what is typed into the body.
 */
export function SellingPlanGroupForm({
  currency,
  products = [],
  edit,
  onSaved,
}: {
  currency: string;
  products?: readonly ProductSummary[];
  edit?: SellingPlanGroupEdit;
  onSaved?: () => void;
}) {
  const router = useRouter();
  const [form, setForm] = useState<GroupForm>(() => edit?.initial ?? blankGroup());
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const plan = form.plan;
  const deferred = isDeferredCategory(plan.category);

  const setPlan = (patch: Partial<PlanForm>) => setForm((f) => ({ ...f, plan: { ...f.plan, ...patch } }));
  // Switching category starts that category's defaults over, and keeps a plan name the merchant typed themselves.
  const chooseCategory = (category: PlanCategory) =>
    setForm((f) => {
      const typed = f.plan.name !== blankPlan(f.plan.category).name;
      return { ...f, plan: { ...blankPlan(category), ...(typed ? { name: f.plan.name } : {}), option: f.plan.option, description: f.plan.description } };
    });

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const built = edit
      ? updateBody(form, currency, { id: edit.id, version: edit.version, planId: edit.planId })
      : createBody(form, currency);
    if ("problem" in built) return setFeedback({ kind: "error", message: built.problem });
    setBusy(true);
    try {
      const res = await callAdminApi(edit ? `/selling-plan-groups/${edit.id}` : "/selling-plan-groups", {
        method: edit ? "PATCH" : "POST",
        body: built.body,
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? `Failed to ${edit ? "save" : "create"} selling plan group.` });
      else {
        if (!edit) setForm(blankGroup(plan.category));
        setFeedback({ kind: "ok", message: edit ? "Selling plan group saved." : "Selling plan group created." });
        onSaved?.();
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label htmlFor={`spg-name-${edit?.id ?? "new"}`} className={LABEL}>Group name</label>
          <input
            id={`spg-name-${edit?.id ?? "new"}`}
            type="text"
            required
            aria-label="Group name"
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            placeholder="Subscribe & Save"
            className={FIELD}
          />
        </div>
        <div>
          <label htmlFor={`spg-app-${edit?.id ?? "new"}`} className={LABEL}>
            App name <span className="font-normal text-muted">(optional)</span>
          </label>
          <input
            id={`spg-app-${edit?.id ?? "new"}`}
            type="text"
            aria-label="App name"
            value={form.appName}
            onChange={(e) => setForm((f) => ({ ...f, appName: e.target.value }))}
            placeholder="archway-subscriptions"
            className={`${FIELD} font-mono`}
          />
        </div>
        <div>
          <label htmlFor={`spg-category-${edit?.id ?? "new"}`} className={LABEL}>Plan type</label>
          <SimpleSelect
            id={`spg-category-${edit?.id ?? "new"}`}
            ariaLabel="Plan type"
            value={plan.category}
            onValueChange={(v) => chooseCategory(v as PlanCategory)}
            options={PLAN_CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABEL[c] }))}
          />
        </div>
        <div>
          <label htmlFor={`spg-plan-${edit?.id ?? "new"}`} className={LABEL}>Plan name</label>
          <input
            id={`spg-plan-${edit?.id ?? "new"}`}
            type="text"
            required
            aria-label="Plan name"
            value={plan.name}
            onChange={(e) => setPlan({ name: e.target.value })}
            className={FIELD}
          />
        </div>
        <div>
          <label htmlFor={`spg-option-${edit?.id ?? "new"}`} className={LABEL}>
            Option shown to the customer <span className="font-normal text-muted">(optional)</span>
          </label>
          <input
            id={`spg-option-${edit?.id ?? "new"}`}
            type="text"
            aria-label="Option shown to the customer"
            value={plan.option}
            onChange={(e) => setPlan({ option: e.target.value })}
            placeholder={plan.name}
            className={FIELD}
          />
        </div>

        {!deferred && (
          <>
            <div>
              <label htmlFor={`spg-interval-${edit?.id ?? "new"}`} className={LABEL}>Interval</label>
              <SimpleSelect
                id={`spg-interval-${edit?.id ?? "new"}`}
                ariaLabel="Interval"
                value={plan.interval}
                onValueChange={(v) => setPlan({ interval: v as PlanForm["interval"] })}
                options={[
                  { value: "WEEK", label: "Weekly" },
                  { value: "MONTH", label: "Monthly" },
                  { value: "YEAR", label: "Yearly" },
                ]}
              />
            </div>
            <div>
              <label htmlFor={`spg-discount-${edit?.id ?? "new"}`} className={LABEL}>Discount %</label>
              <input
                id={`spg-discount-${edit?.id ?? "new"}`}
                type="number"
                min={0}
                max={100}
                aria-label="Discount %"
                value={plan.discountPercent}
                onChange={(e) => setPlan({ discountPercent: e.target.value })}
                className={`${FIELD} tabular-nums`}
              />
            </div>
            <div>
              <label htmlFor={`spg-trial-${edit?.id ?? "new"}`} className={LABEL}>
                Trial days <span className="font-normal text-muted">(optional)</span>
              </label>
              <input
                id={`spg-trial-${edit?.id ?? "new"}`}
                type="number"
                min={0}
                aria-label="Trial days"
                value={plan.trialDays}
                onChange={(e) => setPlan({ trialDays: e.target.value })}
                className={`${FIELD} tabular-nums`}
              />
            </div>
          </>
        )}

        {deferred && (
          <>
            <div>
              <label htmlFor={`spg-balance-${edit?.id ?? "new"}`} className={LABEL}>Remaining balance</label>
              <SimpleSelect
                id={`spg-balance-${edit?.id ?? "new"}`}
                ariaLabel="Remaining balance"
                value={plan.remainder}
                onValueChange={(v) => setPlan({ remainder: v as PlanForm["remainder"] })}
                options={[
                  { value: "NO_REMAINING_BALANCE", label: "No remaining balance" },
                  { value: "EXACT_TIME", label: "Charged on a date" },
                  { value: "TIME_AFTER_CHECKOUT", label: "Charged days after checkout" },
                ]}
              />
            </div>
            {plan.remainder === "EXACT_TIME" && (
              <div>
                <label htmlFor={`spg-balance-date-${edit?.id ?? "new"}`} className={LABEL}>Balance charged on</label>
                <input
                  id={`spg-balance-date-${edit?.id ?? "new"}`}
                  type="date"
                  required
                  aria-label="Balance charged on"
                  value={plan.remainderDate}
                  onChange={(e) => setPlan({ remainderDate: e.target.value })}
                  className={FIELD}
                />
              </div>
            )}
            {plan.remainder === "TIME_AFTER_CHECKOUT" && (
              <div>
                <label htmlFor={`spg-balance-days-${edit?.id ?? "new"}`} className={LABEL}>Days after checkout</label>
                <input
                  id={`spg-balance-days-${edit?.id ?? "new"}`}
                  type="number"
                  min={1}
                  max={MAX_AFTER_DAYS}
                  required
                  aria-label="Days after checkout"
                  value={plan.remainderDays}
                  onChange={(e) => setPlan({ remainderDays: e.target.value })}
                  className={`${FIELD} tabular-nums`}
                />
              </div>
            )}
            {plan.remainder === "NO_REMAINING_BALANCE" ? (
              <p className="self-end text-xs text-muted sm:col-span-2">The customer pays the whole price at checkout.</p>
            ) : (
              <>
                <div>
                  <label htmlFor={`spg-deposit-kind-${edit?.id ?? "new"}`} className={LABEL}>Deposit</label>
                  <SimpleSelect
                    id={`spg-deposit-kind-${edit?.id ?? "new"}`}
                    ariaLabel="Deposit"
                    value={plan.depositKind}
                    onValueChange={(v) => setPlan({ depositKind: v as PlanForm["depositKind"] })}
                    options={[
                      { value: "PERCENTAGE", label: "Percentage of the price" },
                      { value: "PRICE", label: "Fixed amount per unit" },
                    ]}
                  />
                </div>
                {plan.depositKind === "PERCENTAGE" ? (
                  <div>
                    <label htmlFor={`spg-deposit-percent-${edit?.id ?? "new"}`} className={LABEL}>Deposit %</label>
                    <input
                      id={`spg-deposit-percent-${edit?.id ?? "new"}`}
                      type="number"
                      min={0}
                      max={100}
                      step="0.01"
                      aria-label="Deposit %"
                      value={plan.depositPercent}
                      onChange={(e) => setPlan({ depositPercent: e.target.value })}
                      className={`${FIELD} tabular-nums`}
                    />
                  </div>
                ) : (
                  <div>
                    <label htmlFor={`spg-deposit-amount-${edit?.id ?? "new"}`} className={LABEL}>Deposit amount ({currency})</label>
                    <input
                      id={`spg-deposit-amount-${edit?.id ?? "new"}`}
                      type="text"
                      inputMode="decimal"
                      aria-label="Deposit amount"
                      value={plan.depositAmount}
                      onChange={(e) => setPlan({ depositAmount: e.target.value })}
                      className={`${FIELD} tabular-nums`}
                    />
                  </div>
                )}
              </>
            )}
            <div>
              <label htmlFor={`spg-fulfillment-${edit?.id ?? "new"}`} className={LABEL}>Fulfillment</label>
              <SimpleSelect
                id={`spg-fulfillment-${edit?.id ?? "new"}`}
                ariaLabel="Fulfillment"
                value={plan.fulfillment}
                onValueChange={(v) => setPlan({ fulfillment: v as PlanForm["fulfillment"] })}
                options={[
                  { value: "ASAP", label: "As soon as possible" },
                  { value: "EXACT_TIME", label: "On a date" },
                  { value: "UNKNOWN", label: "Unknown" },
                ]}
              />
            </div>
            {plan.fulfillment === "EXACT_TIME" && (
              <div>
                <label htmlFor={`spg-fulfillment-date-${edit?.id ?? "new"}`} className={LABEL}>Ships on</label>
                <input
                  id={`spg-fulfillment-date-${edit?.id ?? "new"}`}
                  type="date"
                  required
                  aria-label="Ships on"
                  value={plan.fulfillmentDate}
                  onChange={(e) => setPlan({ fulfillmentDate: e.target.value })}
                  className={FIELD}
                />
              </div>
            )}
          </>
        )}
      </div>
      <SellingPlanResourcePicker
        idPrefix={`spg-res-${edit?.id ?? "new"}`}
        currency={currency}
        initialProducts={products}
        productIds={form.productIds ?? []}
        variantIds={form.variantIds ?? []}
        disabled={busy}
        onChangeProducts={(productIds) => setForm((f) => ({ ...f, productIds }))}
        onChangeVariants={(variantIds) => setForm((f) => ({ ...f, variantIds }))}
      />
      <div className="flex items-center gap-2">
        <button
          type="submit"
          data-archway-action={edit ? "cm.selling_plan_group.update" : "cm.selling_plan_group.create"}
          disabled={busy}
          className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
        >
          {busy ? (edit ? "Saving…" : "Creating…") : edit ? "Save selling plan group" : "Create selling plan group"}
        </button>
        {edit && onSaved && (
          <button
            type="button"
            disabled={busy}
            onClick={onSaved}
            className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

export function SellingPlanGroupCard({
  group,
  currency,
  timeZone,
  products = [],
}: {
  group: SellingPlanGroupView;
  currency: string;
  timeZone: string;
  products?: readonly ProductSummary[];
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const plan = editablePlan(group);
  const day = (iso: string) => formatDateShort(iso, timeZone);

  async function handleDelete() {
    setFeedback(null);
    setDeleting(true);
    try {
      const res = await callAdminApi(
        `/selling-plan-groups/${group.id}?expectedVersion=${encodeURIComponent(String(group.version))}`,
        {
          method: "DELETE",
          idempotencyKey: `ui-spg-delete-${group.id}-${group.version}`,
        },
      );
      setConfirmDelete(false);
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        if (res.status === 409 && res.error?.toLowerCase().includes("version")) {
          setFeedback({ kind: "stale", message: res.error });
        } else {
          setFeedback({ kind: "error", message: res.error ?? "Failed to delete selling plan group." });
        }
      } else {
        router.refresh();
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Card
      title={group.name}
      description={`${group.appName ? `${group.appName} · ` : ""}v${group.version} · ${attachmentSummary(group)}`}
      actions={
        <div className="flex items-center gap-1.5">
          {plan ? (
            <button
              type="button"
              disabled={deleting}
              onClick={() => setEditing((on) => !on)}
              aria-expanded={editing}
              className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
            >
              {editing ? "Close" : "Edit"}
            </button>
          ) : null}
          <button
            type="button"
            data-archway-action="cm.selling_plan_group.delete"
            disabled={deleting}
            aria-haspopup="dialog"
            onClick={() => setConfirmDelete(true)}
            className="rounded-[var(--radius-sm)] border border-danger/40 bg-surface px-3 min-h-8 py-1 text-xs font-medium text-danger hover:bg-danger/10 disabled:opacity-50"
          >
            {deleting ? "Deleting…" : "Delete"}
          </button>
        </div>
      }
    >
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete "${group.name}"?`}
        description="Products will no longer offer these purchase options at checkout. Existing customer subscription contracts are not cancelled."
        confirmLabel="Delete group"
        danger
        busy={deleting}
        onConfirm={() => void handleDelete()}
      />
      {feedback && (
        <div className="mb-3">
          <GovernedFeedback feedback={feedback} />
        </div>
      )}
      <ul className="space-y-1 text-xs text-muted">
        {group.plans.map((p) => (
          <li key={p.id}>
            <span className="font-medium text-fg">{p.name}</span> — {planSummary(p, currency, day)}
          </li>
        ))}
      </ul>
      {!plan && group.plans.length > 1 && (
        <p className="mt-2 text-xs text-muted">A group with several plans is changed through the API.</p>
      )}
      {editing && plan && (
        <div className="mt-3 border-t border-line pt-3">
          <SellingPlanGroupForm
            currency={currency}
            products={products}
            edit={{ id: group.id, version: group.version, planId: plan.id, initial: groupFormFrom(group, plan, currency) }}
            onSaved={() => setEditing(false)}
          />
        </div>
      )}
    </Card>
  );
}
