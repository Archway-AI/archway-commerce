// Pure types, validation, and formatting helpers for Gift cards (POST /gift-cards, GET/PATCH /gift-cards/:id, POST /gift-cards/:id/disable).
import { formatMoney, fractionDigitsForCurrency, inputToMinor, minorToInput } from "../../../lib/format.ts";

export const MAX_GIFT_CARD_MINOR = 1_000_000_000;
export const MAX_GIFT_CARD_NOTE = 1000;

export type GiftCardMoney = {
  amount: string;
  currencyCode: string;
};

export type GiftCardDetail = {
  id: string;
  legacyResourceId?: string;
  lastCharacters: string;
  maskedCode?: string;
  initialValue: GiftCardMoney;
  balance: GiftCardMoney;
  enabled: boolean;
  expired?: boolean;
  expiresOn: string | null;
  note: string | null;
  deactivatedAt: string | null;
  heldForOrder?: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type GiftCardLedgerEntry = {
  id: string;
  kind: string;
  amount: GiftCardMoney;
  balanceAfter: GiftCardMoney;
  ref: { type: string; id: string } | null;
  createdAt: string;
};

export type GiftCardDetailResponse = {
  giftCard: GiftCardDetail;
  ledger?: GiftCardLedgerEntry[];
  canReissueCode: boolean;
};

export type IssueGiftCardPayload = {
  initialValue: string;
  expiresOn?: string;
  note?: string;
};

export type IssueValidationResult =
  | { ok: true; body: IssueGiftCardPayload; minor: number }
  | { ok: false; field: "initialValue" | "expiresOn" | "note"; error: string };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseCalendarDateUtc(raw: string): Date | null {
  const match = ISO_DATE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const start = Date.UTC(year, month - 1, day);
  const date = new Date(start);
  if (Number.isNaN(start) || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  // Gift cards expire at the start of the day after expiresOn (UTC), matching src/giftcards/store.ts parseExpiresOn.
  return new Date(start + 86_400_000);
}

/** Validates initial amount, optional expiration date, and optional note before issuing a gift card. */
export function validateIssueGiftCardInput({
  amountText,
  currency,
  expiresOn,
  note,
  now = new Date(),
}: {
  amountText: string;
  currency: string;
  expiresOn: string;
  note: string;
  now?: Date;
}): IssueValidationResult {
  const trimmed = amountText.trim();
  const digits = fractionDigitsForCurrency(currency);
  const match = /^(\d{1,12})(?:\.(\d{1,12}))?$/.exec(trimmed);
  if (!match) {
    return { ok: false, field: "initialValue", error: digits === 0 ? "Enter a positive whole amount such as 500." : "Enter a positive amount such as 25.00." };
  }
  const fraction = match[2] ?? "";
  if (fraction.length > digits && /[1-9]/.test(fraction.slice(digits))) {
    return { ok: false, field: "initialValue", error: `Enter at most ${digits} decimal ${digits === 1 ? "place" : "places"} for ${currency.toUpperCase()}.` };
  }
  const minorBig = BigInt(match[1]!) * 10n ** BigInt(digits) + BigInt((fraction.slice(0, digits).padEnd(digits, "0")) || "0");
  const minor = Number(minorBig);
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor > MAX_GIFT_CARD_MINOR) {
    return {
      ok: false,
      field: "initialValue",
      error: `Enter an amount greater than zero and at most ${formatMoney(MAX_GIFT_CARD_MINOR, currency)}.`,
    };
  }

  const trimmedExpiry = expiresOn.trim();
  if (trimmedExpiry) {
    const endExclusive = parseCalendarDateUtc(trimmedExpiry);
    if (!endExclusive) {
      return { ok: false, field: "expiresOn", error: "Enter a valid date in YYYY-MM-DD format." };
    }
    if (endExclusive.getTime() <= now.getTime()) {
      return { ok: false, field: "expiresOn", error: "Expiration date must be today or a future date." };
    }
  }

  if (note.length > MAX_GIFT_CARD_NOTE || note.includes("\0")) {
    return { ok: false, field: "note", error: `Note must be at most ${MAX_GIFT_CARD_NOTE} characters.` };
  }
  const trimmedNote = note.trim();

  return {
    ok: true,
    minor,
    body: {
      initialValue: minorToInput(minor, currency),
      ...(trimmedExpiry ? { expiresOn: trimmedExpiry } : {}),
      ...(trimmedNote ? { note: trimmedNote } : {}),
    },
  };
}

export type UpdateGiftCardBody = {
  expectedVersion: number;
  expiresOn?: string | null;
  note?: string | null;
};

export function buildUpdateGiftCardBody({
  currentExpiresOn,
  currentNote,
  expiresOn,
  note,
  version,
}: {
  currentExpiresOn: string | null;
  currentNote: string | null;
  expiresOn: string;
  note: string;
  version: number;
}): { ok: true; body: UpdateGiftCardBody } | { ok: false; error: string } {
  const nextExpiry = expiresOn.trim() || null;
  if (nextExpiry !== null && !parseCalendarDateUtc(nextExpiry)) {
    return { ok: false, error: "Enter a valid expiration date in YYYY-MM-DD format, or leave it blank." };
  }
  if (note.length > MAX_GIFT_CARD_NOTE || note.includes("\0")) {
    return { ok: false, error: `Note must be at most ${MAX_GIFT_CARD_NOTE} characters.` };
  }
  const nextNote = note.trim() || null;
  const normalizedCurrentNote = currentNote?.trim() || null;

  const body: UpdateGiftCardBody = { expectedVersion: version };
  let changed = false;
  if (nextExpiry !== currentExpiresOn) {
    body.expiresOn = nextExpiry;
    changed = true;
  }
  if (nextNote !== normalizedCurrentNote) {
    body.note = nextNote;
    changed = true;
  }
  if (!changed) {
    return { ok: false, error: "No changes to save." };
  }
  return { ok: true, body };
}

const LEDGER_LABELS: Record<string, string> = {
  issue: "Issued",
  redeem: "Redeemed",
  refund: "Refund credit",
  hold: "Checkout hold",
  release: "Hold released",
  commit: "Checkout redeemed",
  adjustment: "Adjustment",
};

export function ledgerKindLabel(kind: string): string {
  return LEDGER_LABELS[kind.toLowerCase()] ?? kind.replace(/_/g, " ");
}

export function formatGiftCardMoney(money: GiftCardMoney | undefined, fallbackCurrency = "USD"): string {
  if (!money) return "—";
  const cur = money.currencyCode || fallbackCurrency;
  return formatMoney(inputToMinor(money.amount, cur), cur);
}

export function formatLedgerDelta(money: GiftCardMoney, fallbackCurrency = "USD"): string {
  const cur = money.currencyCode || fallbackCurrency;
  const minor = inputToMinor(money.amount, cur);
  const formatted = formatMoney(minor, cur);
  return minor > 0 ? `+${formatted}` : formatted;
}
