// How a failed action is stored on its request: a code and a fixed sentence, never the raw message. A driver's message carries the query and its parameters ("Failed query ... params:
// ..."), and an engine's can echo what the caller sent, so a stored raw message is an echo of the params for whoever reads the request later. The raw message goes to the
// server log, cut before any parameters. A caller sees the raw message of its own call in the response to it; this is what the ledger keeps.
//
// The sentences are a closed list written in this file, so a stored sentence is not personal data: `isFixedSentence` is how a reader tells one from the raw text of an older row.
import { pgError } from "../checkout/db-errors.ts";
import { GovernanceError } from "./port.ts";
import { isConfigAdapterError } from "../config/config-adapter-kit.ts";

export type Failure = { code: string; error: string };

const S = {
  fenced: "The order's money rules do not allow this yet: item refunds, returns, edits and exchanges are fenced on some orders.",
  noMoney: "There is nothing left to refund on this order or return.",
  lineQuantity: "The refund names more units of a line than are left to refund.",
  customBodyOff: "Editing a notification's email content is not available yet: the default template is sent. You can change its subject and turn it on or off.",
  holdEnded: "The hold on this order was already ended.",
  notHeld: "The order is not on hold.",
  returnState: "The return is declined, closed or in another state that does not allow this action.",
  duplicate: "A record with that handle, name or email already exists.",
  inUse: "Other records still refer to this record.",
  dbRefused: "The database refused the change.",
  upstream: "A service the action depends on did not answer or refused it. The request can be tried again.",
  governance: "The approval rules refused this action.",
  notFound: "Something the action named was not found.",
  conflict: "The action conflicts with the current state of the shop.",
  staleCurrency: "The shop currency may have changed since this request was submitted. Submit it again.",
  badInput: "The action's input was refused.",
  notAllowed: "The action was not allowed.",
  refused: "The action was refused.",
  internal: "The action failed. The cause is in the server log.",
  unknown: "The action may have run: its outcome is not known.",
} as const;

/** Why a notification body was refused while custom bodies are off (src/notifications/service.ts customBodies). */
export const CUSTOM_BODY_OFF: string = S.customBodyOff;

const SENTENCES: ReadonlySet<string> = new Set(Object.values(S));
/** A stored sentence that this file wrote, as against the raw message an older row holds. */
export const isFixedSentence = (text: unknown): boolean => typeof text === "string" && SENTENCES.has(text);

export const UNKNOWN_OUTCOME: Failure = { code: "outcome_unknown", error: S.unknown };
export const STALE_CURRENCY: Failure = { code: "STALE_CURRENCY", error: S.staleCurrency };

const BY_STATUS: Record<number, string> = { 400: S.badInput, 401: S.notAllowed, 403: S.notAllowed, 404: S.notFound, 409: S.conflict, 422: S.badInput };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const classOf = (error: unknown): string => (error && typeof error === "object" ? (error as object).constructor?.name ?? "" : "");

/** The code and the fixed sentence for a failure. */
export function failureOf(error: unknown): Failure {
  if (isConfigAdapterError(error)) return { code: error.code, error: BY_STATUS[error.statusCode] ?? S.refused };
  if (error instanceof GovernanceError) return { code: /^[a-z][a-z0-9_]{2,39}$/.test(error.code) ? error.code : "denied", error: S.governance };
  const pg = pgError(error);
  if (pg?.code === "23505") return { code: "INVALID", error: S.duplicate }; // the 409 a direct caller gets for a duplicate (admin/routes.ts refusal)
  if (pg?.code === "23503" || pg?.code === "23001") return { code: "in_use", error: S.inUse };
  if (pg?.code === "23514") return { code: "database_refused", error: S.dbRefused };
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  if (status === 502) return { code: "upstream_error", error: S.upstream };
  if (typeof status === "number" && status >= 400 && status < 500) {
    const message = messageOf(error); const kind = classOf(error);
    if (status === 409) {
      if (/^(Item refunds and returns are not available|This order cannot be edited while an item refund|Exchanges are not available)/.test(message)) return { code: "order_fenced", error: S.fenced };
      if (kind === "RefundError" && /unit\(s\) of .* can still be refunded, not \d+$/.test(message)) return { code: "refund_quantity_exceeded", error: S.lineQuantity };
      if (/nothing to refund|left to refund|nothing has been received|everything received|can be refunded on this return/.test(message) && (kind === "RefundError" || kind === "UserError")) return { code: "nothing_left_to_refund", error: S.noMoney };
      if (kind === "HoldError" && /already ended/.test(message)) return { code: "hold_already_ended", error: S.holdEnded };
      if (kind === "HoldError" && /not held/.test(message)) return { code: "order_not_held", error: S.notHeld };
      if (kind === "UserError" && /^this return is /.test(message)) return { code: "return_state_invalid", error: S.returnState };
    }
    if ((error as { userErrors?: { code?: unknown }[] }).userErrors?.[0]?.code === "CUSTOM_BODY_DISABLED") return { code: "CUSTOM_BODY_DISABLED", error: S.customBodyOff };
    // A refusal in Shopify's userErrors shape names its reason with a code from a fixed list (TERMS_CHANGED, INVALID): that code is written in the source, not taken from the data.
    // TAKEN is Shopify's duplicate (an email or handle another record holds), so it reads as one.
    const named = (error as { userErrors?: { code?: unknown }[] }).userErrors?.[0]?.code;
    const code = typeof named === "string" && /^[A-Z][A-Z0-9_]{2,39}$/.test(named) ? named : `refused_${status}`;
    if (code === STALE_CURRENCY.code) return STALE_CURRENCY;
    return { code, error: code === "TAKEN" ? S.duplicate : BY_STATUS[status] ?? S.refused };
  }
  return { code: "internal_error", error: S.internal };
}

/** The message with any parameters cut off: Drizzle appends "params: ..." to the failed query. */
export const messageWithoutParams = (error: unknown): string => {
  const message = messageOf(error);
  return message.split(/\r?\n\s*params:/)[0].replace(/\sparams:.*$/s, "");
};
