"use client";

// The pieces the settings pages share: the answer to a save (done, needs approval, someone else changed the page, a field is wrong) and plain
// form fields in our tokens. Settings and the product editor share components/save-bar.tsx.
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { callAdminApi } from "./governed-notice.tsx";
import { errorsByField, landedValues, type UserError } from "../lib/settings-form.ts";
import { unknownOutcomeMessage } from "../lib/settings-write.ts";
import { SettingsSelect } from "./settings-select.tsx";

export type SaveOutcome = { parts?: string[]; applied?: string[] } & (
  | { kind: "saved" }
  | { kind: "approval"; requestId: string }
  | { kind: "conflict" }
  /** `applied` names the values of a multi-step save that were saved before the step that failed. */
  | { kind: "error"; message: string; fields: Record<string, string>; code?: string });

export const SHOP_SETTINGS_ACTION = "cm.shop.settings_update";

/**
 * Sends one settings write through the admin proxy and sorts the answer into what the page should say. `answer` is the engine's body when the write
 * was done: a form that must send the version or digest it carries with its next write reads it there.
 */
export async function saveSettingsWithAnswer(path: string, method: "PATCH" | "PUT" | "POST", body: unknown, idempotencyKey?: string): Promise<{ outcome: SaveOutcome; answer?: unknown }> {
  const res = await callAdminApi<{ userErrors?: UserError[]; code?: string }>(path, { method, body, settingsWrite: true, signal: AbortSignal.timeout(60000), ...(idempotencyKey ? { idempotencyKey } : {}) }).catch(() => null);
  // The request was sent and no answer came back: the engine may have run it, so the message does not say it failed (lesson 2).
  if (!res || (res.ok && !res.data) || res.status >= 500 || res.status === 408 || (res.status === 202 && !res.pending) || /in.progress/i.test(res.error ?? "")) return { outcome: { kind: "error", code: "uncertain", message: unknownOutcomeMessage(Boolean(idempotencyKey)), fields: {} } };
  if (res.pending) return { outcome: { kind: "approval", requestId: res.pending.requestId } };
  if (res.ok) return { outcome: { kind: "saved" }, answer: res.data };
  // Only the engine's "version" refusal means the page is out of date; other 409s (a duplicate, a destination) are errors with their own words.
  if (res.status === 409 && /version/i.test(res.error ?? "")) return { outcome: { kind: "conflict" } };
  const fields = errorsByField(res.data?.userErrors);
  return { outcome: { kind: "error", message: res.error ?? "We could not save your changes.", fields, ...(res.data?.code ? { code: res.data.code } : {}) } };
}

/** Each part has its own version and approval. Keep unanswered requests scoped to this form. */
export type SettingsPart = {
  label: string; keys: string[]; path: string; body: unknown;
  version?: (next: number) => void;
};
export function usePartSave() {
  const pending = useRef(new Map<string, { key: string; body: unknown }>());
  return async (steps: SettingsPart[]): Promise<SaveOutcome> => {
    const applied: string[] = [];
    const parts: string[] = [];
    let failure: SaveOutcome | undefined;
    let approval: SaveOutcome | undefined;
    let refused = false;
    for (const step of steps) {
      if (!step.keys.length) continue;
      if (refused) {
        parts.push(step.label + " not sent");
        continue;
      }
      const retry = pending.current.get(step.path);
      const request = retry ?? { key: crypto.randomUUID(), body: step.body };
      if (retry && JSON.stringify(request.body) !== JSON.stringify(step.body)) {
        failure = { kind: "error", fields: {}, message: "An earlier change is unconfirmed. Restore the same values to retry it." };
        parts.push(step.label + " unconfirmed");
        continue;
      }
      const { outcome, answer } = await saveSettingsWithAnswer(step.path, "PATCH", request.body, request.key);
      if (outcome.kind === "saved" || outcome.kind === "approval") {
        pending.current.delete(step.path);
        applied.push(...step.keys);
        parts.push(step.label + (outcome.kind === "saved" ? " saved" : " awaiting approval"));
        if (outcome.kind === "approval") approval = outcome;
        else {
          const next = versionIn(answer);
          if (next !== undefined) step.version?.(next);
        }
      } else if (retry || (outcome.kind === "error" && outcome.code === "uncertain")) {
        pending.current.set(step.path, request);
        parts.push(step.label + " unconfirmed");
        failure = { kind: "error", fields: {}, message: unknownOutcomeMessage(true) };
      } else {
        refused = true;
        parts.push(step.label + " refused");
        if (failure?.kind === "error") {
          const reason = outcome.kind === "error" ? outcome.message : "This item changed since you opened it.";
          failure = { ...failure, message: failure.message + " " + step.label + " refused. " + reason };
        } else failure = outcome;
      }
    }
    return { ...(failure ?? approval ?? { kind: "saved" as const }), parts, applied: failure ? applied : [] };
  };
}

/** The `version` in the engine's answer to a write that was done, or undefined. PATCH /shop, /checkout-settings and /customer-account/settings all answer with it. */
const versionIn = (answer: unknown): number | undefined => {
  const version = (answer as { version?: unknown } | null | undefined)?.version;
  return typeof version === "number" ? version : undefined;
};

/**
 * Sends one write that carries a version, and reports the version the engine answered with (`onVersion`). The next save of this tab must send that one,
 * not the version the page was opened with, which stays old until the page's refresh lands (`useHeldVersions`).
 */
export async function saveVersioned<K extends string>(path: string, method: "PATCH" | "PUT" | "POST", body: unknown, which: K, onVersion: (which: K, version: number) => void): Promise<SaveOutcome> {
  const sent = await saveSettingsWithAnswer(path, method, body);
  const next = versionIn(sent.answer);
  if (sent.outcome.kind === "saved" && next !== undefined) onVersion(which, next);
  return sent.outcome;
}

/**
 * The versions a form sends with its writes, by name (a null is a record the page could not load). They start as the page's, follow the page when its
 * data is refreshed (a version never goes back, so a refresh that was asked for before a later save landed does not undo it), and move on with every
 * write of this tab at once (`saveVersioned`): a second save made before the refresh lands is not a false conflict.
 */
export function useHeldVersions<V extends Record<string, number | null>>(page: V) {
  const [held, setHeld] = useState<V>(page);
  const signature = JSON.stringify(page);
  const [seen, setSeen] = useState(signature);
  if (signature !== seen) {
    setSeen(signature);
    setHeld((h) => Object.fromEntries(Object.keys(page).map((k) => [k, page[k] === null ? null : Math.max(h[k] ?? 0, page[k]!)])) as V);
  }
  const onVersion = useCallback((which: keyof V & string, version: number) => setHeld((h) => ({ ...h, [which]: Math.max(h[which] ?? 0, version) })), []);
  return { held, onVersion };
}

export async function saveSettings(path: string, method: "PATCH" | "PUT" | "POST", body: unknown, idempotencyKey?: string): Promise<SaveOutcome> {
  return (await saveSettingsWithAnswer(path, method, body, idempotencyKey)).outcome;
}

/** The banner under the page header after a save. */
export function SaveNotice({ outcome, onReload }: { outcome: SaveOutcome | null; onReload: () => void }) {
  if (!outcome) return null;
  if (outcome.parts) {
    const { parts, ...result } = outcome;
    return <div className="space-y-2"><p role="status" className="text-sm">{parts.join(" · ")}</p>
      <SaveNotice outcome={result} onReload={onReload} /></div>;
  }
  if (outcome.kind === "saved") return <div role="status" className="banner banner-ok"><p className="font-medium text-fg">Saved</p></div>;
  if (outcome.kind === "approval") {
    return (
      <div role="status" className="banner banner-warn">
        <p className="font-medium text-fg">Needs approval from an owner</p>
        <p className="mt-0.5 text-xs text-muted">Your change will apply once an owner approves it.</p>
        <Link href={`/approvals/${outcome.requestId}`} className="mt-2 inline-block text-xs font-medium text-fg underline underline-offset-4">View the approval request</Link>
      </div>
    );
  }
  if (outcome.kind === "conflict") {
    return (
      <div role="alert" className="banner banner-err">
        <p className="font-medium">This page changed since you opened it</p>
        <p className="mt-0.5 text-xs">Someone saved different settings. Reload to see them before you save again.</p>
        <button type="button" onClick={onReload} className="mt-2 rounded-[var(--radius-sm)] border border-danger/40 bg-surface px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger/10">Reload</button>
      </div>
    );
  }
  return <div role="alert" className="banner banner-err"><p className="font-medium">{outcome.message}</p></div>;
}

const CONFLICT: SaveOutcome = { kind: "conflict" };

/**
 * Holds one page's form: the values as opened, the values now, and what a save did. `save` is given the changed values only.
 * After a save that was done or sent for approval the opened values become the current ones, so the save bar goes away.
 *
 * A save ends by refreshing the page, and the page's data lands some time later. The user may have typed again in between, so when the data lands the
 * form takes the server's value for every field the user has not edited since the save, and keeps the value on screen for every field they have
 * (`landedValues`): the Save bar stays while edits remain, and nothing typed after "Saved" is wiped.
 *
 * Unless the server's value of a field the user is editing moved meanwhile (another tab saved it). Then the form is `stale`: it keeps what was typed,
 * takes nothing from the landed data, shows the conflict notice and sends no write, because the versions the page now carries belong to data this form
 * never showed. Reload (or Discard) takes the server's copy, and no edit is kept: that is what Reload asks for.
 */
export function useSettingsForm<T extends Record<string, unknown>>(opened: T, save: (current: T, changed: (keyof T)[]) => Promise<SaveOutcome>, { hasReplacement = false } = {}) {
  const router = useRouter();
  const [base, setBase] = useState<T>(opened);
  const [values, setValues] = useState<T>(opened);
  const [stale, setStale] = useState(false);
  // What the server holds now. When it differs from what this form last saw (after a save, or Reload), the form starts again from it.
  const signature = JSON.stringify(opened);
  const [seen, setSeen] = useState(signature);
  if (signature !== seen) {
    const landed = landedValues(opened, base, values);
    setSeen(signature);
    setBase(landed.base);
    setValues(landed.values);
    setStale(landed.moved.length > 0);
  }
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const changed = (Object.keys(values) as (keyof T)[]).filter((k) => JSON.stringify(base[k] ?? null) !== JSON.stringify(values[k] ?? null));
  const set = useCallback(<K extends keyof T>(key: K, value: T[K]) => { setOutcome(null); setValues((v) => ({ ...v, [key]: value })); }, []);
  // The server's copy as this page holds it, and then a fresh one: the data that is on the way lands over it without edits to keep, unless the user typed meanwhile.
  const reload = () => { setBase(opened); setValues(opened); setStale(false); setOutcome(null); router.refresh(); };
  const discard = () => { if (stale) return reload(); setValues(base); setOutcome(null); };
  const sending = useRef(false);
  const submit = useCallback(async () => {
    if (stale || sending.current || (!changed.length && !hasReplacement)) return;
    sending.current = true;
    setBusy(true);
    try {
      const result = await save(values, changed);
      setOutcome(result);
      if (result.kind === "saved" || result.kind === "approval") setBase(values);
      if (result.applied?.length) {
        setBase((b) => ({ ...b, ...Object.fromEntries(result.applied!.map((key) => [key, values[key as keyof T]])) }));
        // Part of the save went through, so the versions this page holds are old. Fetch the current ones: the next save sends them.
        router.refresh();
      }
      if (result.kind === "saved") router.refresh();
    } finally { sending.current = false; setBusy(false); }
  }, [stale, save, values, changed, router, hasReplacement]);
  const fieldErrors = outcome?.kind === "error" ? outcome.fields : {};
  return { values, base, set, changed, dirty: changed.length > 0, busy, outcome: stale ? CONFLICT : outcome, submit, discard, reload, fieldErrors };
}

const INPUT = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg";

export function Field({ id, label, help, error, children }: { id: string; label: string; help?: string | undefined; error?: string | undefined; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-[13px] leading-[18px] font-medium text-fg">{label}</label>
      {children}
      {error ? <p id={`${id}-error`} className="mt-1 text-[13px] text-danger">{error}</p> : help ? <p className="mt-1 text-[13px] leading-[18px] text-dim">{help}</p> : null}
    </div>
  );
}

export function TextInput({ id, value, onChange, error, placeholder, type = "text", disabled }: { id: string; value: string; onChange: (v: string) => void; error?: string | undefined; placeholder?: string | undefined; type?: string; disabled?: boolean }) {
  return <input id={id} type={type} value={value} disabled={disabled} placeholder={placeholder} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined} onChange={(e) => onChange(e.target.value)} className={`${INPUT} ${error ? "border-danger" : ""} disabled:opacity-60`} />;
}

export function SelectInput({ id, value, onChange, options }: { id: string; value: string; onChange: (v: string) => void; options: readonly { value: string; label: string }[] }) {
  return (
    <SettingsSelect id={id} value={value} onValueChange={onChange}>{options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</SettingsSelect>
  );
}

/** Show a line of help below each radio option. */
export function RadioGroup<V extends string>({ name, legend, value, onChange, options }: { name: string; legend: string; value: V; onChange: (v: V) => void; options: readonly { value: V; label: string; help?: string }[] }) {
  return (
    <fieldset className="space-y-2.5">
      <legend className="mb-1 text-xs font-medium text-fg">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className="flex cursor-pointer items-start gap-2.5">
          <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} className="mt-0.5 h-4 w-4 accent-[var(--ds-primary,currentColor)]" />
          <span>
            <span className="block text-sm text-fg">{o.label}</span>
            {o.help ? <span className="block text-[13px] leading-[18px] text-muted">{o.help}</span> : null}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export function CheckboxRow({ id, checked, onChange, label, help }: { id: string; checked: boolean; onChange: (v: boolean) => void; label: string; help?: string }) {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-start gap-2.5">
      <SharedCheckbox id={id} checked={checked} onCheckedChange={selectedValue => onChange(selectedValue === true)} className="mt-0.5 h-4 w-4 accent-[var(--ds-primary,currentColor)]" />
      <span>
        <span className="block text-sm text-fg">{label}</span>
        {help ? <span className="block text-[13px] leading-[18px] text-muted">{help}</span> : null}
      </span>
    </label>
  );
}
