"use client";

import Link from "next/link";
import { useId, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { GovernedFeedback, callAdminApi } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { Field, inputClass } from "../../../components/settings-screen.tsx";
import { ShownOnce } from "../../../components/shown-once.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { useGovernedAction } from "../../../components/use-governed-action.ts";
import { fractionDigitsForCurrency } from "../../../lib/format.ts";
import { MAX_GIFT_CARD_NOTE, validateIssueGiftCardInput, type GiftCardDetail } from "./gift-card-model.ts";

type IssueResponse = {
  giftCard?: GiftCardDetail;
  giftCardCode?: string;
};

export function IssueGiftCardButton({ currency }: { currency: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={BUTTON_PRIMARY}
        data-archway-action="cm.gift_card.issue"
        onClick={() => setOpen(true)}
      >
        <Plus className="size-3.5" aria-hidden />
        Issue gift card
      </button>
      {open && <IssueGiftCardDialog open onOpenChange={setOpen} currency={currency} />}
    </>
  );
}

function IssueGiftCardDialog({
  open,
  onOpenChange,
  currency,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currency: string;
}) {
  const id = useId();
  const [amountText, setAmountText] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [note, setNote] = useState("");
  const [fieldError, setFieldError] = useState<{ field: "initialValue" | "expiresOn" | "note"; message: string } | null>(null);
  const [issued, setIssued] = useState<{ id: string | null; code: string | null; lastCharacters: string | null } | null>(null);

  const keyPrefix = "ui-issue-gift-card";
  const { busy, feedback, setFeedback, run, startOver } = useGovernedAction([
    { keyPrefix, subject: "issuing the gift card" },
  ]);

  const digits = fractionDigitsForCurrency(currency);
  const step = digits === 0 ? "1" : "0.01";
  const placeholder = digits === 0 ? "500" : "25.00";

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const check = validateIssueGiftCardInput({ amountText, currency, expiresOn, note });
    if (!check.ok) {
      setFieldError({ field: check.field, message: check.error });
      return;
    }
    setFieldError(null);

    const result = await run({
      keyPrefix,
      fingerprint: JSON.stringify(check.body),
      subject: "issuing the gift card",
      noun: "gift card",
      call: (key) =>
        callAdminApi<IssueResponse>("/gift-cards", {
          method: "POST",
          body: check.body,
          idempotencyKey: key,
        }),
      ok: "Gift card issued.",
    });

    if (result?.outcome.kind === "done") {
      const data = result.answer?.data as IssueResponse | null | undefined;
      setIssued({
        id: data?.giftCard?.id ?? null,
        code: typeof data?.giftCardCode === "string" ? data.giftCardCode : null,
        lastCharacters: data?.giftCard?.lastCharacters ?? null,
      });
    }
  }

  function close() {
    if (busy) return;
    setIssued(null);
    setFeedback(null);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{issued ? "Gift card issued" : "Issue gift card"}</DialogTitle>
          <DialogDescription>
            {issued
              ? "The code is shown once and is not stored in plain text."
              : `Create a new gift card in ${currency.toUpperCase()}. A random code will be generated and shown once.`}
          </DialogDescription>
        </DialogHeader>

        {issued ? (
          <div className="space-y-4 p-4">
            {issued.code ? (
              <ShownOnce
                label="Gift card code"
                value={issued.code}
                warning="Copy this code now. It will not be shown again."
                codeTestId="issued-gift-card-code"
                copyLabel="Copy code"
              />
            ) : (
              <div role="status" className="banner banner-ok">
                <p className="font-medium text-fg">
                  Gift card{issued.lastCharacters ? ` ending ${issued.lastCharacters}` : ""} issued.
                </p>
              </div>
            )}
            <DialogFooter className="-mx-4 -mb-4">
              {issued.id && (
                <Link href={`/gift-cards/${issued.id}`} className={BUTTON_SECONDARY} onClick={close}>
                  View gift card
                </Link>
              )}
              <Button type="button" onClick={close}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form noValidate onSubmit={(e) => void handleSubmit(e)}>
            <div className="space-y-3 p-4">
              <GovernedFeedback feedback={feedback} onStartOver={startOver} />
              <Field
                label={`Initial value (${currency.toUpperCase()})`}
                htmlFor={`${id}-amount`}
                error={fieldError?.field === "initialValue" ? fieldError.message : null}
              >
                <input
                  id={`${id}-amount`}
                  type="number"
                  min="0"
                  step={step}
                  inputMode={digits === 0 ? "numeric" : "decimal"}
                  placeholder={placeholder}
                  value={amountText}
                  disabled={busy}
                  onChange={(e) => {
                    setAmountText(e.target.value);
                    if (fieldError?.field === "initialValue") setFieldError(null);
                  }}
                  className={`${inputClass} tabular-nums`}
                  required
                />
              </Field>
              <Field
                label="Expiration date (optional)"
                htmlFor={`${id}-expires`}
                hint="Leave blank for a card that never expires."
                error={fieldError?.field === "expiresOn" ? fieldError.message : null}
              >
                <input
                  id={`${id}-expires`}
                  type="date"
                  value={expiresOn}
                  disabled={busy}
                  onChange={(e) => {
                    setExpiresOn(e.target.value);
                    if (fieldError?.field === "expiresOn") setFieldError(null);
                  }}
                  className={inputClass}
                />
              </Field>
              <Field
                label="Internal note (optional)"
                htmlFor={`${id}-note`}
                hint="Visible to staff only."
                error={fieldError?.field === "note" ? fieldError.message : null}
              >
                <textarea
                  id={`${id}-note`}
                  rows={3}
                  maxLength={MAX_GIFT_CARD_NOTE}
                  value={note}
                  disabled={busy}
                  onChange={(e) => {
                    setNote(e.target.value);
                    if (fieldError?.field === "note") setFieldError(null);
                  }}
                  placeholder="Customer goodwill credit, promotion, etc."
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg placeholder:text-dim disabled:opacity-60"
                />
              </Field>
            </div>
            <DialogFooter>
              <Button type="button" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
              <Button type="submit" disabled={busy} data-archway-action="cm.gift_card.issue">
                {busy ? "Issuing…" : "Issue gift card"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
