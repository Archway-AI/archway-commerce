// The Idempotency-Key of an action whose outcome is not settled, held OUTSIDE the form that sent it (LOOPFIX4; the reasoning is in lib/action-outcome.ts).
//
// A hold is {key, fingerprint, locked, startedAt}, kept per `keyPrefix` (the action on its record: `ui-refund-<order>`, `ui-close-<order>`).
//   key          what the engine knows the request by. Sent again, it finds the same request instead of making a second one.
//   fingerprint  the request's own shape (the body). Only the same request may use the key; another one waits for it.
//   locked       the outcome is unknown. (An unlocked hold is a request held for an approver: the key is kept so a second press finds it, nothing more.)
//   startedAt    when the first try was sent, for the screen ("sent at 14:03").
//   requestId    the governance request an answer of that try named, when one did.
//   deadEnd      why sending the same request again can never settle it, so the merchant is offered "Start over" (action-outcome.ts: the engine refused it and
//                has no request under the key; the request is with Base; the earlier details are no longer on screen).
// It lives in sessionStorage: closing and reopening a dialog, a reload and a sign-out and in all leave it. A tab that opens later has its own storage;
// what it can know about another tab's unsettled refund is what the engine shows (the order page lists refunds that are still pending).
// Where storage is blocked or full, a copy in memory keeps it for as long as the page lives.
//
// A hold belongs to the person who made it, in the shop it was made in (LOOPFIX5): its slot is named by `scope` (the admin layout sets it from the signed-in
// principal), so the next person to sign in in the same tab neither sees the banner and the amount nor sends the first person's key. A sign-out takes
// the readable body out of every hold (redactHeldBodies, run by the sign-in page) and keeps the key: the same person who signs in again still finds the request.
import { useSyncExternalStore } from "react";

export type DeadEnd = "refused" | "base" | "forgotten" | "provider_pending";
export type Held = {
  key: string;
  fingerprint: string;
  locked: boolean;
  startedAt: number;
  requestId?: string;
  deadEnd?: DeadEnd;
  refundId?: string;
  refundIds?: string[];
};

const DEAD_ENDS: readonly string[] = ["refused", "base", "forgotten", "provider_pending"];

/** Where holds are kept. The shared store survives the form; a memory store lives as long as the hook that made it (for writes that cannot double). */
export interface HeldStore {
  get(prefix: string): Held | null;
  set(prefix: string, held: Held | null): void;
}

/** A stored value, or null when it is not a hold (corrupt, from another version of the page, or absent). */
export function parseHeld(raw: string | null): Held | null {
  if (!raw) return null;
  try {
    const h = JSON.parse(raw) as Partial<Held> | null;
    if (!h || typeof h.key !== "string" || !h.key || typeof h.fingerprint !== "string" || typeof h.locked !== "boolean" || typeof h.startedAt !== "number") return null;
    const refundIds = Array.isArray(h.refundIds)
      ? [...new Set(h.refundIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
      : [];
    return {
      key: h.key, fingerprint: h.fingerprint, locked: h.locked, startedAt: h.startedAt,
      ...(typeof h.requestId === "string" && h.requestId ? { requestId: h.requestId } : {}),
      ...(typeof h.deadEnd === "string" && DEAD_ENDS.includes(h.deadEnd) ? { deadEnd: h.deadEnd as DeadEnd } : {}),
      ...(typeof h.refundId === "string" && h.refundId ? { refundId: h.refundId } : {}),
      ...(refundIds.length > 0 ? { refundIds } : {}),
    };
  } catch {
    return null;
  }
}

export function memoryStore(): HeldStore {
  const held = new Map<string, Held>();
  return { get: (prefix) => held.get(prefix) ?? null, set: (prefix, h) => { if (h) held.set(prefix, h); else held.delete(prefix); } };
}

const SLOT = "archway.held:";
export const REFUND_INTENT_STORAGE_PREFIX = "archway:refund-intent:";
/** Whose holds this page reads and writes: `<org>:<principal>`, set by the admin layout before any screen reads. Unset (a test, a page outside the admin) is no scope. */
let scope = "";
export function setHeldScope(next: string) { scope = next; }
export function getHeldScope(): string { return scope; }
const slotOf = (prefix: string) => `${SLOT}${scope ? `${scope}:` : ""}${prefix}`;

/** The copy in memory, by slot (so it is scoped like storage is). */
const mirror = new Map<string, string>();
const listeners = new Set<() => void>();
const redactCallbacks = new Set<() => void>();
export function onHeldRedact(callback: () => void): () => void {
  redactCallbacks.add(callback);
  return () => { redactCallbacks.delete(callback); };
}

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The stored text of a hold. Storage when it has one; the copy in memory when it has none, which is what a full or blocked storage leaves after a write was refused. */
function readRaw(prefix: string): string | null {
  const slot = slotOf(prefix);
  const s = storage();
  if (s) {
    try {
      const stored = s.getItem(slot);
      if (stored !== null) return stored;
    } catch { /* blocked after all: use the copy */ }
  }
  return mirror.get(slot) ?? null;
}

export const sharedStore: HeldStore = {
  get: (prefix) => parseHeld(readRaw(prefix)),
  set(prefix, held) {
    const slot = slotOf(prefix);
    const raw = held ? JSON.stringify(held) : null;
    if (raw) mirror.set(slot, raw); else mirror.delete(slot);
    const s = storage();
    if (s) {
      try { if (raw) s.setItem(slot, raw); else s.removeItem(slot); } catch { /* the copy in memory holds it */ }
    }
    for (const listener of listeners) listener();
  },
};

// What a sign-out leaves of a request's details: a digest, enough to know the same request again and nothing a reader of storage can read.
const REDACTED = "h:";
function digest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}
export const isRedacted = (fingerprint: string) => fingerprint.startsWith(REDACTED);
/** Is `sent` the request a hold's fingerprint stands for? True for the same text, and for the digest a sign-out left in its place. */
export const sameFingerprint = (stored: string, sent: string) => stored === sent || (isRedacted(stored) && stored === `${REDACTED}${digest(sent)}`);

/**
 * Takes the readable request out of every hold of this tab (the sign-in page runs it on the way in: after a sign-out, an expired session, or a first visit).
 * The key, the time and the answer's request id stay, so the same person who signs in again still sends the same request; a reader of storage sees no
 * amount and no note. The copy in memory and storage that cannot be listed are handled too.
 */
export function redactHeldBodies() {
  const redact = (raw: string | null): string | null => {
    const h = parseHeld(raw);
    return h && !isRedacted(h.fingerprint) ? JSON.stringify({ ...h, fingerprint: `${REDACTED}${digest(h.fingerprint)}` }) : null;
  };
  for (const [slot, raw] of [...mirror]) {
    const next = redact(raw);
    if (next) mirror.set(slot, next);
  }
  for (const callback of redactCallbacks) callback();
  const s = storage();
  if (!s) return;
  try {
    const slots: string[] = [];
    const intentSlots: string[] = [];
    for (let i = 0; i < s.length; i += 1) {
      const name = s.key(i);
      if (name?.startsWith(SLOT)) slots.push(name);
      else if (name?.startsWith(REFUND_INTENT_STORAGE_PREFIX)) intentSlots.push(name);
    }
    for (const slot of slots) {
      const next = redact(s.getItem(slot));
      if (next) s.setItem(slot, next);
    }
    for (const slot of intentSlots) {
      s.removeItem(slot);
    }
  } catch { /* storage that cannot be listed or written keeps only what the copy in memory held, redacted above */ }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/**
 * The first hold among `prefixes` whose outcome is unknown, or null. Read with useSyncExternalStore so a screen that renders on the server and
 * hydrates in the browser first says nothing, then says what is held, and so every screen in the tab agrees as soon as a hold is made or let go.
 */
export function useLockedHold(prefixes: readonly string[]): { index: number; held: Held } | null {
  const snapshot = useSyncExternalStore(subscribe, () => prefixes.map((p) => readRaw(p) ?? "").join("\n"), () => "");
  const lines = snapshot.split("\n");
  for (let i = 0; i < prefixes.length; i += 1) {
    const held = parseHeld(lines[i] || null);
    if (held?.locked) return { index: i, held };
  }
  return null;
}

/** The body of a locked hold, for a form that opens again to fill itself with what the merchant sent. */
export function lockedBody<T>(prefix: string): T | null {
  const held = sharedStore.get(prefix);
  if (!held?.locked || isRedacted(held.fingerprint)) return null;
  try { return JSON.parse(held.fingerprint) as T; } catch { return null; }
}
