import { timingSafeEqual } from "node:crypto";
import type { WebhookVerificationResult } from "./events.ts";
import { parseAmount, parseWireJson } from "./gateway-wire.ts";
import type { Amount, PaymentState } from "./port.ts";

type EventBody = Record<string, unknown>;
type GatewayEvent = {
  eventId: string;
  requiresReread: boolean;
} & (
  | { kind: "ignored"; reason: "unsupported" }
  | { kind: "payment"; providerPaymentId: string; amount: Amount | null; state: PaymentState; review?: "held" | "approved" | "declined" }
  | { kind: "refund"; providerRefundId: string; providerPaymentId: string | null; amount: Amount | null }
  | { kind: "dispute"; providerDisputeId: string; providerPaymentId: string; amount: Amount | null }
  | { kind: "billing"; subscriptionId: string; amount: Amount | null }
);

export function matchesDigest(expected: Buffer, hex: string): boolean {
  const given = Buffer.from(hex, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function webhookId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error("Invalid reference");
  return value;
}

export function webhookObject(value: unknown): EventBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid event");
  return value as EventBody;
}

export function webhookAmount(text: unknown, code: unknown, currency: string): Amount | null {
  currency = currency.toUpperCase();
  if (code !== undefined && (typeof code !== "string" || code.toUpperCase() !== currency)) throw new Error("Unexpected currency");
  return text === undefined ? null : parseAmount(text, currency);
}

export function webhookTime(value: unknown, now: number, rejectFuture: boolean): boolean {
  if (value === undefined) return true;
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(at)) throw new Error("Invalid event time");
  const future = at > now + 5 * 60_000;
  if (rejectFuture && future) throw new Error("Future event");
  return future || at < now - 7 * 86_400_000;
}

export function verifyDelivery(
  raw: Buffer | string,
  authenticate: (bytes: Buffer) => boolean,
  normalize: (body: EventBody) => GatewayEvent,
): WebhookVerificationResult<GatewayEvent> | { ok: false; status: 413 } {
  if (Buffer.byteLength(raw) > 1024 * 1024) return { ok: false, status: 413 };
  const bytes = typeof raw === "string" ? Buffer.from(raw) : raw;
  if (!authenticate(bytes)) return { ok: false, status: 401 };
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { ok: true, events: [normalize(webhookObject(parseWireJson(text)))] };
  } catch {
    return { ok: false, status: 400 };
  }
}
