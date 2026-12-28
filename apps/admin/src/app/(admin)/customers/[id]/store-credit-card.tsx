"use client";

import { MoneyInput } from "../../../../components/ui/input.tsx";
import { DialogFooter } from "@archwayai/ui/ui";
import { Input as SharedInput } from "@archwayai/ui/ui";
import { MetricStrip, type MetricStripProps } from "@archwayai/ui/ui";
import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Card } from "../../../../components/ui.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import {
  absoluteMoney,
  expiryLabel,
  expiryToIso,
  failureMessage,
  formatDayLabel,
  formatDecimalMoney,
  parseMoneyInput,
  remainingLabel,
  splitByField,
  userErrorsOf,
} from "../../../../lib/customer-depth-helpers.ts";

type Money = { amount: string; currencyCode: string };
type Credit = { id: string; amount: Money; remaining: Money; expiresAt: string | null; expired: boolean; createdAt: string };
type Entry = { id: string; kind: "credit" | "debit"; amount: Money; expiresAt: string | null; createdAt: string };
type Account = { currencyCode: string; balance: Money; credits: Credit[]; entries: Entry[] };

const SHOWN_CREDITS = 5;
const SHOWN_ENTRIES = 8;

const inputClass =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg placeholder:text-dim";
const primaryButton =
  "rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50";
const plainButton =
  "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50";

const CreditContext = createContext<{
  accounts: Account[] | null;
  loadError: string | null;
  now: Date | null;
  reload: () => void;
} | null>(null);

export function CustomerSummary({ customerId, items, label, children }: {
  customerId: string | undefined;
  items: MetricStripProps["items"];
  label: string;
  children: ReactNode;
}) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState<Date | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!customerId) return;
    let cancelled = false;
    (async () => {
      const res = await callAdminApi<{ accounts: Account[] }>(`/customers/${encodeURIComponent(customerId)}/store-credit`);
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setLoadError(failureMessage(res.data, res.error, "Store credit could not be loaded."));
        return;
      }
      setLoadError(null);
      setAccounts(res.data.accounts);
      setNow(new Date());
    })().catch(() => {
      if (!cancelled) setLoadError("Store credit could not be loaded.");
    });
    return () => {
      cancelled = true;
    };
  }, [customerId, reloadTick]);

  const balances = !loadError && accounts?.length
    ? accounts.map(account => formatDecimalMoney(account.balance.amount, account.currencyCode)).join(" · ")
    : null;
  return (
    <CreditContext.Provider value={{ accounts, loadError, now, reload: () => setReloadTick(n => n + 1) }}>
      <div className="mb-4">
      <MetricStrip className="[&_.aui-num]:text-lg!" label={label} items={[
        ...items,
        { label: "Store credit", value: balances },
      ]} />
      {loadError && <p role="alert" className="mt-2 text-sm">{loadError} <button type="button" className="underline" onClick={() => setReloadTick(n => n + 1)}>Try again</button></p>}
      </div>
      {children}
    </CreditContext.Provider>
  );
}

export function StoreCreditCard({
  customerId,
  customerName,
  timeZone,
}: {
  customerId: string;
  customerName: string;
  timeZone?: string | undefined;
}) {
  const credit = useContext(CreditContext);
  if (!credit) throw new Error("Store credit requires a customer summary");
  const { accounts, loadError, now, reload } = credit;
  return (
    <Card title="Store credit">
      <div id="store-credit" tabIndex={-1} aria-live="polite">
        {!accounts && !loadError && <p className="text-xs text-muted">Loading store credit…</p>}
        {loadError && (
          <p role="alert" className="text-xs text-danger">
            {loadError} <button type="button" className="underline" onClick={reload}>Try again</button>
          </p>
        )}
      </div>

      {now && accounts && (
        <>
          <div className="divide-y divide-line">
            {accounts.map((account) => (
              <AccountSection
                key={account.currencyCode}
                account={account}
                customerId={customerId}
                customerName={customerName}
                now={now}
                timeZone={timeZone}
                onDone={reload}
              />
            ))}
          </div>
          <p className="mt-3 text-xs text-muted">Customers can&apos;t spend store credit at checkout yet. Staff can add and take credit here.</p>
        </>
      )}
    </Card>
  );
}

function AccountSection({
  account,
  customerId,
  customerName,
  now,
  timeZone,
  onDone,
}: {
  account: Account;
  customerId: string;
  customerName: string;
  now: Date;
  timeZone?: string | undefined;
  onDone: () => void;
}) {
  const [dialog, setDialog] = useState<"credit" | "debit" | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [showAllCredits, setShowAllCredits] = useState(false);
  const [showAllEntries, setShowAllEntries] = useState(false);
  const code = account.currencyCode;
  const credits = [...account.credits].reverse();
  const entries = account.entries;
  const shownCredits = showAllCredits ? credits : credits.slice(0, SHOWN_CREDITS);
  const shownEntries = showAllEntries ? entries : entries.slice(0, SHOWN_ENTRIES);

  return (
    <section aria-label={`${code} balance`} className="space-y-3 py-4 first:pt-0 last:pb-0">
      <GovernedFeedback feedback={feedback} />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-medium text-muted">{code} balance</p>
          <p className="mt-1 text-3xl font-semibold tracking-tight text-fg tabular-nums">{formatDecimalMoney(account.balance.amount, code)}</p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => {
              setFeedback(null);
              setDialog("credit");
            }}
            className={primaryButton}
          >
            Add credit
          </button>
          <button
            type="button"
            onClick={() => {
              setFeedback(null);
              setDialog("debit");
            }}
            disabled={!(Number(account.balance.amount) > 0)}
            className={plainButton}
          >
            Debit
          </button>
        </div>
      </div>

      {credits.length > 0 && (
        <div className="mt-5">
          <h3 className="mb-2 text-xs font-semibold text-muted">Credits</h3>
          <ul className="divide-y divide-line text-sm">
            {shownCredits.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="text-fg">{remainingLabel(c, code)}</span>
                <span className="text-xs text-muted">{expiryLabel(c, now, timeZone)}</span>
              </li>
            ))}
          </ul>
          {credits.length > SHOWN_CREDITS && (
            <button
              type="button"
              onClick={() => setShowAllCredits((v) => !v)}
              className="mt-2 text-xs font-medium text-fg underline underline-offset-4"
            >
              {showAllCredits ? "Show fewer credits" : `Show all ${credits.length} credits`}
            </button>
          )}
        </div>
      )}

      <div className="mt-5">
        <h3 className="mb-2 text-xs font-semibold text-muted">Recent activity</h3>
        {entries.length === 0 ? (
          <p className="text-xs text-muted">No store credit has been added or taken yet.</p>
        ) : (
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Date
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    What happened
                  </th>
                  <th scope="col" className="py-1.5 text-right font-medium">
                    Amount
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shownEntries.map((e) => (
                  <tr key={e.id}>
                    <td className="whitespace-nowrap py-2 pr-3 text-xs text-muted">{formatDayLabel(e.createdAt, now, timeZone)}</td>
                    <td className="py-2 pr-3 text-fg">{e.kind === "credit" ? "Credit added" : "Credit taken"}</td>
                    <td className="whitespace-nowrap py-2 text-right tabular-nums text-fg">
                      {e.kind === "credit" ? "+" : "−"}
                      {absoluteMoney(e.amount.amount, code)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {entries.length > SHOWN_ENTRIES && (
          <button
            type="button"
            onClick={() => setShowAllEntries((v) => !v)}
            className="mt-2 text-xs font-medium text-fg underline underline-offset-4"
          >
            {showAllEntries ? "Show fewer" : "Show more activity"}
          </button>
        )}
      </div>

      <AdjustDialog
        kind={dialog}
        customerId={customerId}
        customerName={customerName}
        currency={code}
        balance={Number(account.balance.amount)}
        timeZone={timeZone}
        onClose={() => setDialog(null)}
        onDone={(result) => {
          setDialog(null);
          setFeedback(result);
          onDone();
        }}
      />
    </section>
  );
}

function AdjustDialog({
  kind,
  customerId,
  customerName,
  currency,
  balance,
  timeZone,
  onClose,
  onDone,
}: {
  kind: "credit" | "debit" | null;
  customerId: string;
  customerName: string;
  currency: string;
  balance: number;
  timeZone?: string | undefined;
  onClose: () => void;
  onDone: (feedback: ActionFeedback) => void;
}) {
  // The dialog's fields start empty each time it opens, because the form below mounts only while it is open.
  return (
    <ModalDialog open={kind !== null} onClose={onClose} title={kind === "debit" ? "Debit store credit" : "Add store credit"}>
      {kind && (
        <AdjustForm
          kind={kind}
          customerId={customerId}
          customerName={customerName}
          currency={currency}
          balance={balance}
          timeZone={timeZone}
          onClose={onClose}
          onDone={onDone}
        />
      )}
    </ModalDialog>
  );
}

function AdjustForm({
  kind,
  customerId,
  customerName,
  currency,
  balance,
  timeZone,
  onClose,
  onDone,
}: {
  kind: "credit" | "debit";
  customerId: string;
  customerName: string;
  currency: string;
  balance: number;
  timeZone?: string | undefined;
  onClose: () => void;
  onDone: (feedback: ActionFeedback) => void;
}) {
  const [confirmation, setConfirmation] = useState<{ money: Money; expiresAt: string | null } | null>(null);
  const [amountText, setAmountText] = useState("");
  const [expiry, setExpiry] = useState("");
  const [reason, setReason] = useState("");
  const [amountError, setAmountError] = useState<string | null>(null);
  const [expiryError, setExpiryError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isCredit = kind === "credit";
  const idPrefix = `store-credit-${kind}`;

  function review(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    const parsed = parseMoneyInput(amountText, currency);
    if (!parsed.ok) {
      setAmountError(parsed.message);
      return;
    }
    if (!isCredit && Number(parsed.amount) > balance) {
      setAmountError(`${customerName} has ${formatDecimalMoney(balance, currency)} of store credit, less than this debit.`);
      return;
    }
    let expiresAt: string | null = null;
    if (isCredit && expiry) {
      expiresAt = expiryToIso(expiry, new Date());
      if (!expiresAt) {
        setExpiryError("Choose a day in the future.");
        return;
      }
    }
    setAmountError(null);
    setExpiryError(null);
    setConfirmation({ money: { amount: parsed.amount, currencyCode: currency }, expiresAt });
  }

  async function confirm() {
    if (busy || !confirmation) return;
    const { money, expiresAt } = confirmation;
    setBusy(true);
    setFormError(null);
    try {
      const body = isCredit
        ? {
            creditAmount: money,
            ...(expiresAt ? { expiresAt } : {}),
            ...(reason.trim() ? { reason: reason.trim() } : {}),
          }
        : { debitAmount: money, ...(reason.trim() ? { reason: reason.trim() } : {}) };
      const res = await callAdminApi(`/customers/${encodeURIComponent(customerId)}/store-credit/${kind}`, {
        method: "POST",
        body,
        idempotencyKey: crypto.randomUUID(),
      });
      if (res.pending) {
        onDone({ kind: "pending", ...res.pending });
        return;
      }
      if (res.ok) {
        const amountLabel = formatDecimalMoney(money.amount, money.currencyCode);
        onDone({
          kind: "ok",
          message: isCredit ? `${amountLabel} store credit added for ${customerName}.` : `${amountLabel} store credit taken from ${customerName}.`,
        });
        return;
      }
      const { byField, other } = splitByField(userErrorsOf(res.data), ["amount", "expiresAt"]);
      setAmountError(byField.amount ?? null);
      setExpiryError(byField.expiresAt ?? null);
      setFormError(other[0] ?? (byField.amount || byField.expiresAt ? null : (res.error ?? "The change could not be saved.")));
      setConfirmation(null);
    } finally {
      setBusy(false);
    }
  }

  if (confirmation) {
    const { money, expiresAt } = confirmation;
    const amountLabel = formatDecimalMoney(money.amount, money.currencyCode);
    return (
      <div>
        <p className="text-sm text-fg">
          {isCredit ? `Add ${amountLabel} store credit to ${customerName}?` : `Take ${amountLabel} of store credit from ${customerName}?`}
        </p>
        <p className="mb-3 text-sm text-muted">Large amounts need an owner&apos;s approval first.</p>
        <dl className="mb-4 space-y-2 text-sm px-4 [&_dt]:text-[13px] [&_dt]:text-muted [&_div]:justify-between [&_dd]:text-right [&_dd]:wrap-anywhere">
          {isCredit && (
            <div className="flex gap-2">
              <dt>Expires</dt>
              <dd className="text-fg">{expiresAt ? formatDayLabel(expiresAt, new Date(), timeZone) : "Never"}</dd>
            </div>
          )}
          {reason.trim() && (
            <div className="flex gap-2">
              <dt>Reason</dt>
              <dd className="text-fg">{reason.trim()}</dd>
            </div>
          )}
        </dl>
        <DialogFooter>
          <button type="button" disabled={busy} onClick={() => setConfirmation(null)} className={plainButton}>
            Back
          </button>
          <button type="button" disabled={busy} onClick={confirm} className={primaryButton}>
            {busy ? "Saving…" : isCredit ? "Add credit" : "Debit"}
          </button>
        </DialogFooter>
      </div>
    );
  }

  return (
    <form onSubmit={review} noValidate className="space-y-3">
      <div>
        <label htmlFor={`${idPrefix}-amount`} className="mb-1 block text-xs font-medium text-fg">
          Amount ({currency})
        </label>
        <MoneyInput currency={currency}
          id={`${idPrefix}-amount`}
          type="text"
          autoComplete="off"
          value={amountText}
          onChange={(e) => setAmountText(e.target.value)}
          aria-invalid={amountError ? true : undefined}
          aria-describedby={amountError ? `${idPrefix}-amount-error` : undefined}
          placeholder="0.00"
          className={inputClass}
        />
        {amountError && (
          <p id={`${idPrefix}-amount-error`} role="alert" className="mt-1 text-xs text-danger">
            {amountError}
          </p>
        )}
        {!isCredit && <p className="mt-1 text-xs text-muted">Balance: {formatDecimalMoney(balance, currency)}</p>}
      </div>

      {isCredit && (
        <div>
          <label htmlFor={`${idPrefix}-expiry`} className="mb-1 block text-xs font-medium text-fg">
            Expiry date (optional)
          </label>
          <SharedInput
            id={`${idPrefix}-expiry`}
            type="date"
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            aria-invalid={expiryError ? true : undefined}
            aria-describedby={expiryError ? `${idPrefix}-expiry-error` : undefined}
            className={inputClass}
          />
          {expiryError && (
            <p id={`${idPrefix}-expiry-error`} role="alert" className="mt-1 text-xs text-danger">
              {expiryError}
            </p>
          )}
        </div>
      )}

      <div>
        <label htmlFor={`${idPrefix}-reason`} className="mb-1 block text-xs font-medium text-fg">
          Reason (optional)
        </label>
        <input
          id={`${idPrefix}-reason`}
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          placeholder={isCredit ? "For example, goodwill for a late order" : "For example, credit used in store"}
          className={inputClass}
        />
      </div>

      {formError && (
        <p role="alert" className="text-xs text-danger">
          {formError}
        </p>
      )}

      <DialogFooter>
        <button type="button" onClick={onClose} className={plainButton}>
          Cancel
        </button>
        <button type="submit" className={primaryButton}>
          Continue
        </button>
      </DialogFooter>
    </form>
  );
}
