// Types for pixels.js, the custom pixel host the checkout and thank-you pages load as it is; the tests import it.
import type { ConsentPurposes } from "./analytics.js";

export type PixelPurposes = Omit<ConsentPurposes, never>;
export type PagePixel = { id: string; src: string; privacy: PixelPurposes; cookieNames: string[] };
export type PixelConfig = { shop: { name: string; currencyCode: string }; pixels: PagePixel[] };

// A record the tests read into by name (event.data.checkout.order, host.state.get(id).frame): every key and index gives the same shape again.
export type Deep = { [key: string]: Deep; [index: number]: Deep };
export type PixelEvent = Deep & { seq: number; type: string; context: unknown };
export type PixelSlot = { frame: unknown; window: number; [key: string]: unknown };
export type PixelHost = { state: Map<string, PixelSlot> } & Deep;

export const STANDARD_EVENTS: string[];
export function isProtectedCookie(name: string): boolean;
export function readableCookie(name: string, extra?: readonly string[]): boolean;
export function writableCookie(name: string, extra?: readonly string[]): boolean;
export function cookieGet(cookie: string, args: unknown[], extra?: readonly string[]): string;
export function cookieSetLine(args: unknown[], opts?: { extra?: readonly string[]; secure?: boolean; now?: number }): string;
export function cookieBudget(jar: string, line: string, written: ReadonlySet<string>, extra?: readonly string[]): string | null;
export function storageCall(store: Storage | Record<string, unknown>, pixelId: string, op: string, args: unknown[]): unknown;
export function allowedFor(privacy: PixelPurposes, consent: Partial<ConsentPurposes>): boolean;
export function customerPrivacyOf(consent: Partial<ConsentPurposes>): { analyticsProcessingAllowed: boolean; marketingAllowed: boolean; preferencesProcessingAllowed: boolean; saleOfDataAllowed: boolean };
export function pixelEvent(event: unknown, opts: { privacy: PixelPurposes; consent: Partial<ConsentPurposes>; seq: number; context: unknown }): PixelEvent | null;
export function pageContext(win: unknown, doc: unknown): Record<string, unknown>;
export function readConfig(text: string | undefined): PixelConfig;
export function bootPixels(win: unknown, doc: unknown, root: unknown): PixelHost | null;
