"use client";

import { expandDetails } from "../../../components/expand-details.ts";
import { DateField, MoneyInput } from "../../../components/ui/input.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Disclosure } from "@archwayai/ui/ui";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { SidePanel } from "@archwayai/ui/ui";
import { LeaveGuard, requestLeave } from "../../../components/save-bar.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import type { SellingPlanGroupView } from "../../../lib/engine-types.ts";
import { formatDateShort } from "../../../lib/format.ts";
import {
  CATEGORY_LABEL,
  MAX_AFTER_DAYS,
  PLAN_CATEGORIES,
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

export function SubscriptionContractActions({
  contractId,
  status,
  principalName,
  confirmCancel,
  setConfirmCancel,
}: {
  contractId: string;
  status: string;
  principalName: string;
  confirmCancel: boolean;
  setConfirmCancel: (open: boolean) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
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
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" disabled={busy !== null} className="px-2 text-[13px] font-medium">Pause or skip</button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem data-archway-action="cm.subscription.pause" onSelect={() => runAction("pause")}>Pause</DropdownMenuItem>
              <DropdownMenuItem data-archway-action="cm.subscription.skip" onSelect={() => runAction("skip")}>Skip next cycle</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {status === "paused" && (
          <button data-archway-action="cm.subscription.resume"
            type="button"
            disabled={busy !== null}
            onClick={() => runAction("resume")}
            className="rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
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
            className="rounded-[var(--radius-sm)] border border-line bg-surface px-3 min-h-8 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50"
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
const LABEL = "mb-1.5 block text-[13px] font-medium text-fg";

/** The group a save is for: its id, the version the page read, and the plan the form holds. Absent while creating a group. */
export type SellingPlanGroupEdit = { id: string; version: number; planId: string; initial: GroupForm };

/**
 * One form for every selling plan category. A subscription asks for an interval, a discount and a trial; a pre-order or try-before-you-buy plan asks
 * for the deposit taken at checkout, when the rest is charged and when the order ships. lib/selling-plan-form.ts turns what is typed into the body.
 */
export function NewPlanButton({ currency }: { currency: string }) {
  const [open, setOpen] = useState(false);
  return <div className="flex justify-end">
    {!open && <Button onClick={() => setOpen(true)}>New selling plan group</Button>}
    {open && <SellingPlanGroupForm currency={currency} onClose={() => setOpen(false)} />}
  </div>;
}

export function SellingPlanGroupForm({ currency, edit, onClose }: { currency: string; edit?: SellingPlanGroupEdit; onClose?: () => void }) {
  const router = useRouter();
  const [form, setForm] = useState<GroupForm>(() => edit?.initial ?? blankGroup());
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const plan = form.plan;
  const deferred = isDeferredCategory(plan.category);

  const setPlan = (patch: Partial<PlanForm>) => setForm((f) => ({ ...f, plan: { ...f.plan, ...patch } }));
  const optionField = (
    <div>
      <label htmlFor={`spg-option-${edit?.id ?? "new"}`} className={LABEL}>
        Option shown to customer
      </label>
      <input
        id={`spg-option-${edit?.id ?? "new"}`}
        type="text"
        aria-label="Option shown to customer"
        value={plan.option}
        onChange={(e) => setPlan({ option: e.target.value })}
        placeholder={plan.name}
        className={FIELD}
      />
    </div>
  );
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
        if (edit) onClose?.();
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  const dirty = JSON.stringify(edit?.initial ?? blankGroup(plan.category)) !== JSON.stringify(form)
    || (!edit && plan.category !== blankGroup().plan.category && feedback?.kind !== "ok");
  const close = () => { if (!busy && onClose) requestLeave(onClose); };
  const fields = (
    <form id="selling-plan" onSubmit={handleSubmit} className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <div className="grid gap-3">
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
          <label htmlFor={`spg-category-${edit?.id ?? "new"}`} className={LABEL}>Type</label>
          <SimpleSelect
            id={`spg-category-${edit?.id ?? "new"}`}
            ariaLabel="Type"
            value={plan.category}
            onValueChange={(v) => chooseCategory(v as PlanCategory)}
            options={PLAN_CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABEL[c] }))}
          />
        </div>
        {!deferred && optionField}
        {!deferred && (
          <>
            <div>
              <label htmlFor={`spg-interval-${edit?.id ?? "new"}`} className={LABEL}>Billing interval</label>
              <SimpleSelect
                id={`spg-interval-${edit?.id ?? "new"}`}
                ariaLabel="Billing interval"
                value={plan.interval}
                onValueChange={(v) => setPlan({ interval: v as PlanForm["interval"] })}
                options={[
                  { value: "WEEK", label: "Every week" },
                  { value: "MONTH", label: "Every month" },
                  { value: "YEAR", label: "Every year" },
                ]}
              />
            </div>
            <div>
              <label htmlFor={`spg-discount-${edit?.id ?? "new"}`} className={LABEL}>Discount (%)</label>
              <input
                id={`spg-discount-${edit?.id ?? "new"}`}
                type="number"
                min={0}
                max={100}
                aria-label="Discount (%)"
                value={plan.discountPercent}
                onChange={(e) => setPlan({ discountPercent: e.target.value })}
                className={`${FIELD} tabular-nums`}
              />
            </div>
          </>
        )}

        {deferred && (
          <>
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
                    <label htmlFor={`spg-deposit-percent-${edit?.id ?? "new"}`} className={LABEL}>Deposit (%)</label>
                    <input
                      id={`spg-deposit-percent-${edit?.id ?? "new"}`}
                      type="number"
                      min={0}
                      max={100}
                      step="0.01"
                      aria-label="Deposit (%)"
                      value={plan.depositPercent}
                      onChange={(e) => setPlan({ depositPercent: e.target.value })}
                      className={`${FIELD} tabular-nums`}
                    />
                  </div>
                ) : (
                  <div>
                    <label htmlFor={`spg-deposit-amount-${edit?.id ?? "new"}`} className={LABEL}>Deposit amount ({currency})</label>
                    <MoneyInput currency={currency}
                      id={`spg-deposit-amount-${edit?.id ?? "new"}`}
                      type="text"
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
              <label htmlFor={`spg-balance-${edit?.id ?? "new"}`} className={LABEL}>Balance due</label>
              <div className="flex items-center gap-2">
                {plan.remainder === "TIME_AFTER_CHECKOUT" && (
                  <input
                    id={`spg-balance-days-${edit?.id ?? "new"}`}
                    type="number"
                    min={1}
                    max={MAX_AFTER_DAYS}
                    required
                    aria-label="Days after checkout"
                    value={plan.remainderDays}
                    onChange={(e) => setPlan({ remainderDays: e.target.value })}
                    className={`${FIELD} max-w-20 tabular-nums`}
                  />
                )}
                <SimpleSelect
                  id={`spg-balance-${edit?.id ?? "new"}`}
                  ariaLabel="Balance due"
                  value={plan.remainder}
                  onValueChange={(v) => setPlan({ remainder: v as PlanForm["remainder"] })}
                  options={[
                    { value: "NO_REMAINING_BALANCE", label: "No remaining balance" },
                    { value: "EXACT_TIME", label: "Charged on a date" },
                    { value: "TIME_AFTER_CHECKOUT", label: plan.remainder === "TIME_AFTER_CHECKOUT" ? "days after checkout" : "Charged days after checkout" },
                  ]}
                />
              </div>
              {plan.remainder === "TIME_AFTER_CHECKOUT" && (
                <p className="mt-1 text-xs text-muted">1–{MAX_AFTER_DAYS} days after checkout</p>
              )}
            </div>
            {plan.remainder === "EXACT_TIME" && (
              <div>
                <label htmlFor={`spg-balance-date-${edit?.id ?? "new"}`} className={LABEL}>Balance charged on</label>
                <DateField
                  id={`spg-balance-date-${edit?.id ?? "new"}`}
                  required
                  aria-label="Balance charged on"
                  value={plan.remainderDate}
                  onChange={(e) => setPlan({ remainderDate: e.target.value })}
                  className={FIELD}
                />
              </div>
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
                <DateField
                  id={`spg-fulfillment-date-${edit?.id ?? "new"}`}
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
        <Disclosure summary="More" openOnError open={Boolean(edit && (edit.initial.appName || (!isDeferredCategory(edit.initial.plan.category) && edit.initial.plan.trialDays)))}
          ref={expandDetails(feedback?.kind === "error")} className="space-y-3">

          {deferred && optionField}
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
          {!deferred && (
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
          )}
        </Disclosure>
      </div>
    </form>
  );
  const actions = (
      <div className="flex w-full flex-row-reverse items-center gap-2">
        <button
          form="selling-plan" type="submit"
          data-archway-action={edit ? "cm.selling_plan_group.update" : "cm.selling_plan_group.create"}
          disabled={busy}
          className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
        >
          {busy ? (edit ? "Saving…" : "Creating…") : "Save plan"}
        </button>
        {onClose && (
          <button
            type="button"
            disabled={busy}
            onClick={close}
            className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50"
          >
            Cancel
          </button>
        )}
      </div>
  );
  if (!onClose) return <>{fields}{actions}</>;
  return (
    <SidePanel title={edit ? "Edit selling plan group" : plan.category === "PRE_ORDER" ? "Preorder plan" : "New selling plan group"} onClose={close} footer={actions}>
      <LeaveGuard dirty={dirty} />
      {fields}
    </SidePanel>
  );
}

/** A group in the plans tab: what its plans say, and the form that edits it. */
export function SellingPlanGroupCard({ group, currency, timeZone }: { group: SellingPlanGroupView; currency: string; timeZone: string }) {
  const [editing, setEditing] = useState(false);
  const plan = editablePlan(group);
  const day = (iso: string) => formatDateShort(iso, timeZone);

  return (
    <tr className="border-t border-line"><td className="p-3">
      {plan ? <button type="button" className="font-medium hover:underline" aria-haspopup="dialog"
        onClick={() => setEditing(true)}>{group.name}</button> : group.name}
      <details className="mt-1 text-xs text-muted">
        <summary>Plan details</summary>
        {group.appName}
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
      </details>
      {editing && plan && (
        <div className="mt-3 border-t border-line pt-3">
          <SellingPlanGroupForm
            currency={currency}
            edit={{ id: group.id, version: group.version, planId: plan.id, initial: groupFormFrom(group, plan, currency) }}
            onClose={() => setEditing(false)}
          />
        </div>
      )}
    </td></tr>
  );
}
