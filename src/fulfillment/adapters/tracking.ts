import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { carrierEventInput, CarrierPortError, type CarrierEvent } from "../carrier-port.ts";
import { carrierByCompany, CARRIERS, type CarrierKey } from "../carriers.ts";

export type TrackingConfig = {
  carrier: CarrierKey;
  apiKey: string;
  timeoutMs?: number;
  /** Local HTTP fixtures only. Never populated from shop settings. */
  baseUrl?: string;
};

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export const string = (value: unknown) => typeof value === "string" ? value.trim() : "";

export function date(value: unknown) {
  const result = new Date(string(value));
  return Number.isFinite(result.getTime()) ? result : undefined;
}

export function carrierKey(value: unknown) {
  const code = string(value).toLowerCase();
  if (code === "stamps_com") return "usps";
  return carrierByCompany(code)?.key ?? CARRIERS.find(c => c.key.replaceAll("_", "") === code)?.key;
}

export const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

export function validHmac(body: string | Uint8Array, hex: string | undefined, secret: string) {
  if (!secret || !hex || !/^[\da-f]{64}$/i.test(hex)) return false;
  return timingSafeEqual(createHmac("sha256", secret).update(body).digest(), Buffer.from(hex, "hex"));
}

// Never include URLs, request headers, provider response bodies or network exception text in errors.
export async function getTracking(url: URL, headers: Record<string, string>, timeoutMs = 10_000, remainingMs = Infinity): Promise<unknown> {
  try {
    const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(Math.min(timeoutMs, remainingMs)) });
    if (response.ok) return await response.json();
    await response.body?.cancel();
    if (response.status === 404) return null;
    const code = response.status === 429 ? "rate_limited" : response.status >= 500 || response.status === 408 ? "unavailable" : "rejected";
    throw new CarrierPortError(code, `Tracking request failed (HTTP ${response.status})`);
  } catch (error) {
    if (error instanceof CarrierPortError) throw error;
    throw new CarrierPortError("unavailable", "Tracking request failed");
  }
}

export function chronological(events: CarrierEvent[], since?: Date) {
  return events.filter(e => !since || e.happenedAt > since).sort((a, b) => a.happenedAt.getTime() - b.happenedAt.getTime());
}

export function webhook(trackingNumber: string, carrierKey: CarrierKey | undefined, scans: CarrierEvent[]) {
  if (!trackingNumber || !carrierKey) return null;
  const events = chronological(scans).map(carrierEventInput);
  return { trackingNumber, carrierKey, events };
}
