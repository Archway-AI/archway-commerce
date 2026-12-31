"use client";

import { useId, useState, type FormEvent } from "react";
import { GovernedFeedback, callAdminApi } from "../../../../components/governed-notice.tsx";
import { Field, inputClass } from "../../../../components/settings-screen.tsx";
import { Card } from "../../../../components/ui.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { buildUpdateGiftCardBody, MAX_GIFT_CARD_NOTE, type GiftCardDetail } from "../gift-card-model.ts";

export function GiftCardDetailControls({ card }: { card: GiftCardDetail }) {
  const id = useId();
  const [expiresOn, setExpiresOn] = useState(card.expiresOn ?? "");
  const [note, setNote] = useState(card.note ?? "");
  const [seenVersion, setSeenVersion] = useState(card.version);
  if (card.version !== seenVersion) {
    setSeenVersion(card.version);
    setExpiresOn(card.expiresOn ?? "");
    setNote(card.note ?? "");
  }

  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);

  const updateAction = useGovernedAction([
    { keyPrefix: `ui-gift-card-update-${card.id}`, subject: "updating the gift card" },
  ]);
  const disableAction = useGovernedAction([
    { keyPrefix: `ui-gift-card-disable-${card.id}`, subject: "disabling the gift card" },
  ]);

  const dirty = (expiresOn.trim() || null) !== card.expiresOn || (note.trim() || null) !== (card.note?.trim() || null);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (updateAction.busy) return;
    const check = buildUpdateGiftCardBody({
      currentExpiresOn: card.expiresOn,
      currentNote: card.note,
      expiresOn,
      note,
      version: card.version,
    });
    if (!check.ok) {
      setValidationError(check.error);
      return;
    }
    setValidationError(null);

    await updateAction.run({
      keyPrefix: `ui-gift-card-update-${card.id}`,
      fingerprint: JSON.stringify(check.body),
      subject: "updating the gift card",
      noun: "gift card",
      durable: false,
      call: (key) =>
        callAdminApi<{ giftCard: GiftCardDetail }>(`/gift-cards/${encodeURIComponent(card.id)}`, {
          method: "PATCH",
          body: check.body,
          idempotencyKey: key,
        }),
      ok: "Gift card updated.",
    });
  }

  async function handleDisable() {
    if (disableAction.busy) return;
    const body = { expectedVersion: card.version };
    const result = await disableAction.run({
      keyPrefix: `ui-gift-card-disable-${card.id}`,
      fingerprint: JSON.stringify({ id: card.id, version: card.version }),
      subject: "disabling the gift card",
      noun: "gift card",
      call: (key) =>
        callAdminApi<{ giftCard: GiftCardDetail }>(`/gift-cards/${encodeURIComponent(card.id)}/disable`, {
          method: "POST",
          body,
          idempotencyKey: key,
        }),
      ok: "Gift card disabled.",
    });
    if (result?.outcome.kind === "done" || result?.outcome.kind === "pending") {
      setConfirmDisable(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card title="Expiration and note" description="Update when this card expires or record internal staff notes.">
        <form noValidate className="space-y-3" onSubmit={(e) => void handleSave(e)}>
          <GovernedFeedback feedback={updateAction.feedback} onStartOver={updateAction.startOver} />
          {validationError && <p role="alert" className="text-xs text-danger">{validationError}</p>}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Expiration date"
              htmlFor={`${id}-expires`}
              hint="Clear the date to let the card never expire."
            >
              <div className="flex items-center gap-2">
                <input
                  id={`${id}-expires`}
                  type="date"
                  value={expiresOn}
                  disabled={updateAction.busy}
                  onChange={(e) => {
                    setExpiresOn(e.target.value);
                    setValidationError(null);
                  }}
                  className={inputClass}
                />
                {expiresOn && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={updateAction.busy}
                    onClick={() => {
                      setExpiresOn("");
                      setValidationError(null);
                    }}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </Field>
          </div>

          <Field label="Internal note" htmlFor={`${id}-note`} hint="Visible to staff only.">
            <textarea
              id={`${id}-note`}
              rows={3}
              maxLength={MAX_GIFT_CARD_NOTE}
              value={note}
              disabled={updateAction.busy}
              onChange={(e) => {
                setNote(e.target.value);
                setValidationError(null);
              }}
              placeholder="Add an internal note about this gift card"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg placeholder:text-dim disabled:opacity-60"
            />
          </Field>

          <div className="flex justify-end">
            <Button
              type="submit"
              disabled={!dirty || updateAction.busy}
              data-archway-action="cm.gift_card.update"
            >
              {updateAction.busy ? "Saving…" : "Save changes"}
            </Button>
          </div>
        </form>
      </Card>

      {card.enabled && (
        <Card
          title="Disable gift card"
          description="Permanently deactivate this gift card. Its remaining balance and history are kept, and nothing can spend it."
        >
          <div className="space-y-3">
            <GovernedFeedback feedback={disableAction.feedback} onStartOver={disableAction.startOver} />
            <Button
              type="button"
              variant="destructive-outline"
              disabled={disableAction.busy}
              data-archway-action="cm.gift_card.disable"
              onClick={() => setConfirmDisable(true)}
            >
              Disable card
            </Button>
          </div>

          <ConfirmDialog
            open={confirmDisable}
            onOpenChange={(open) => { if (!disableAction.busy) setConfirmDisable(open); }}
            title={`Disable gift card ending ${card.lastCharacters}?`}
            description="Deactivating this gift card prevents any remaining balance from being spent. This cannot be undone."
            confirmLabel="Disable card"
            danger
            busy={disableAction.busy}
            onConfirm={() => void handleDisable()}
          />
        </Card>
      )}
    </div>
  );
}
