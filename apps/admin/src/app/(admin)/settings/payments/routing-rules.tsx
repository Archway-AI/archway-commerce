"use client";

import { Disclosure, SidePanel } from "@archwayai/ui/ui";
import { LeaveGuard, requestLeave } from "../../../../components/save-bar.tsx";
import { SettingsSelect } from "../../../../components/settings-select.tsx";
import { useEffect, useRef, useState, type RefObject } from "react";
import { dangerButton, inputClass, NoticeBanner, Pill, primaryButton, secondaryButton, SectionCard } from "../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import type { SettingsRetry } from "../../../../lib/settings-write.ts";
import { countryOptions } from "../../../../lib/general-form.ts";
import { fractionDigitsForCurrency } from "../../../../lib/format.ts";
import { conditions, providerLabel, routingRequest, type RoutingSettings } from "./routing.ts";

function targetLabel(t: RoutingSettings["targets"][number]) {
  const provider = providerLabel(t.paymentProvider);
  return [provider, t.name !== provider ? t.name : "", t.live ? "Live" : "Test"].filter(Boolean).join(" · ");
}

function RuleFields({ targets, storeCurrency, changed, extra }: Pick<RoutingSettings, "targets"> & {
  storeCurrency: string;
  changed: () => void;
  extra: RefObject<HTMLDetailsElement | null>;
}) {
  const [countries] = useState(() => countryOptions(""));
  const [currency, setCurrency] = useState("");
  const [otherCurrency, setOtherCurrency] = useState("");
  const [country, setCountry] = useState("");
  const currencies = Intl.supportedValuesOf("currency");
  const account = (name: string, label: string) => (
    <div>
      <label htmlFor={name}>{label}</label>
      <SettingsSelect id={name} name={name} defaultValue="" onValueChange={changed}>
        <option value="">{name === "primary" ? "Choose account" : "None"}</option>
        {targets.map(t => {
          const text = targetLabel(t);
          const duplicate = targets.some(other => other !== t && targetLabel(other) === text);
          return <option key={t.merchantAccountId} value={t.merchantAccountId}>{duplicate ? `${text} · ${t.merchantAccountId}` : text}</option>;
        })}
      </SettingsSelect>
    </div>
  );
  const denomination = currency === "other" ? otherCurrency.toUpperCase() : currency || storeCurrency;
  return (
    <div className="grid gap-4 text-[13px] [&_label]:mb-1 [&_label]:block [&_label]:font-medium">
      <div><label htmlFor="rule-name">Name</label><input id="rule-name" className={inputClass} name="name" required maxLength={255} pattern=".*\S.*" /></div>
      <div>
        <label htmlFor="priority">Priority</label>
        <input id="priority" className={`${inputClass} [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`} name="priority" required type="number" min={1} max={1000} />
        <p className="mt-1 text-xs text-muted">From 1 to 1000.</p>
      </div>
      <div>
        <label htmlFor="country">Country</label>
        <SettingsSelect id="country" {...(country === "other" ? {} : { name: "shippingCountry" })} value={country} onValueChange={v => { setCountry(v); changed(); }}>
          <option value="">Any country</option>
          {countries.filter(c => c.value).map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
          <option value="other">Other country code</option>
        </SettingsSelect>
        {country === "other" && <input className={inputClass} name="shippingCountry" aria-label="Country code" required pattern="[A-Za-z]{2}" />}
      </div>
      <div>
        <label htmlFor="currency">Currency</label>
        <SettingsSelect id="currency" {...(currency === "other" ? {} : { name: "currency" })} value={currency} onValueChange={v => { setCurrency(v); changed(); }}>
          <option value="">Any currency</option>
          {currencies.map(c => <option key={c} value={c}>{c}</option>)}
          <option value="other">Other currency code</option>
        </SettingsSelect>
        {currency === "other" && <input className={inputClass} name="currency" value={otherCurrency} onChange={e => setOtherCurrency(e.target.value)} aria-label="Currency code" required pattern="[A-Za-z]{3}" />}
      </div>
      {account("primary", "Primary provider")}
      {account("first", "Fallback provider")}
      <Disclosure ref={extra} summary="More" openOnError>
        <div className="grid gap-3">
          {account("second", "Second fallback")}
          <div>
            <label htmlFor="inactive">If the primary is inactive</label>
            <SettingsSelect id="inactive" name="onInactiveTarget" onValueChange={changed}>
              <option value="skip_to_next">Try the next rule</option>
              <option value="refuse">Refuse checkout</option>
            </SettingsSelect>
          </div>
          {(["minTotal", "maxTotal"] as const).map(key => (
            <div key={key}>
              <label htmlFor={key}>{key === "minTotal" ? "Minimum" : "Maximum"} total ({denomination})</label>
              <input id={key} className={inputClass} name={key} inputMode="decimal" maxLength={22} />
            </div>
          ))}
          {!currency && <p className="text-xs text-muted">Enter totals in {storeCurrency}. For other currencies, checkout compares the same digits. Choose a currency to limit the rule.</p>}
          <div><label htmlFor="productTag">Product tag</label><input id="productTag" className={inputClass} name="productTag" maxLength={64} /></div>
        </div>
      </Disclosure>
      <p className="text-xs text-muted">Rules apply to new checkout sessions. Leave a condition blank to match any value.</p>
    </div>
  );
}

function displayTotal(text: string, currency: string) {
  const digits = fractionDigitsForCurrency(currency);
  const padded = text.padStart(digits + 1, "0");
  return `${currency} ${digits ? padded.slice(0, -digits) + "." + padded.slice(-digits) : padded}`;
}

export function RoutingRules({ rules, targets, storeCurrency = "USD" }: RoutingSettings & { storeCurrency?: string }) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice, setNotice } = useSettingsWrite(retry);
  const extra = useRef<HTMLDetailsElement>(null);
  const [creating, setCreating] = useState(false);
  const [changed, setChanged] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (creating && notice) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [creating, notice]);
  function closeRule() {
    if (busy) return;
    const close = () => { setCreating(false); setNotice(null); };
    if (changed) requestLeave(close);
    else close();
  }
  const [retiring, setRetiring] = useState<string | null>(null);
  const full = rules.filter((r) => !r.retiredAt).length >= 50;
  return (
    <SectionCard
      title="Smart payment routing rules"
      description="Checkout uses the first matching rule, starting at the lowest priority number. Fallbacks apply only before a session starts. Subscription renewals stay on their original account."
      actions={!creating && targets.length > 0 && !full && (
        <button className={secondaryButton} disabled={busy} onClick={() => { setCreating(true); setChanged(false); setRetiring(null); setNotice(null); }}>Create rule</button>
      )}
    >
      {!targets.length && <p className="text-sm">Activate a merchant account to create a rule.</p>}
      {full && <p className="text-sm">Retire a rule to add another. The limit is 50 active rules.</p>}
      {creating && (
        <SidePanel title="Add routing rule" onClose={closeRule}
          footer={<div className="flex w-full justify-end gap-2">
            <button type="button" disabled={busy} className={secondaryButton} onClick={closeRule}>Cancel</button>
            <button type="submit" form="new-routing-rule" disabled={busy} className={primaryButton}>Add rule</button>
          </div>}>
        <LeaveGuard dirty={changed} />
        <form id="new-routing-rule" onChange={() => setChanged(true)} className="space-y-3" onSubmit={async (event) => {
          event.preventDefault();
          const request = routingRequest(new FormData(event.currentTarget), targets, storeCurrency);
          if ("error" in request) {
            if (extra.current) extra.current.open = true;
            return setNotice({ kind: "error", message: request.error });
          }
          const result = await run("/payments/routing-rules", { body: request.body }, "Rule created.");
          if (result.kind === "ok" || result.kind === "pending") setCreating(false);
          else if (extra.current) extra.current.open = true;
        }}>
          <fieldset disabled={busy}><RuleFields extra={extra} targets={targets} storeCurrency={storeCurrency} changed={() => setChanged(true)} /></fieldset>
          {notice && <div ref={feedback} className="scroll-mb-4"><NoticeBanner notice={notice} /></div>}
        </form>
        </SidePanel>
      )}
      {!creating && <NoticeBanner notice={notice} />}
      {!rules.length && <p className="text-sm text-muted">No rules yet. Checkout uses the default payment route.</p>}
      <ul className="divide-y divide-line">
        {rules.map((rule) => {
          const filters = (Object.keys(conditions) as (keyof typeof conditions)[])
            .filter((key) => rule[key] != null).map((key) => `${conditions[key]} ${key.endsWith("Minor") ? displayTotal(rule[key]!, rule.currency || storeCurrency) : rule[key]}`);
          return (
            <li key={rule.id} className="flex flex-wrap items-start justify-between gap-2 py-3 text-xs">
              <div className="min-w-0 space-y-1 break-words">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-sm">{rule.priority} · {rule.name}</strong>
                  {rule.retiredAt ? <Pill>Retired</Pill> : <Pill tone="success">Active</Pill>}
                </div>
                <p>{filters.join(" · ") || "All payments"} · {rule.onInactiveTarget === "refuse" ? "Refuse if inactive" : "Skip if inactive"}</p>
                {[rule, ...rule.fallbacks].map((route, index) => (
                  <p className="text-muted" key={route.merchantAccountId}>
                    {index ? `Fallback ${index}` : "Primary"} · {route.paymentProvider} · {route.merchantAccountId}
                  </p>
                ))}
              </div>
              {!creating && !rule.retiredAt && (retiring === rule.id ? (
                <div className="flex flex-wrap items-center gap-2">
                  Retirement is permanent.
                  <button className={secondaryButton} disabled={busy} onClick={() => setRetiring(null)}>Cancel</button>
                  <button className={dangerButton} disabled={busy} onClick={async () => {
                    const result = await run(`/payments/routing-rules/${rule.id}/retire`, { body: {} }, "Rule retired.");
                    if (result.kind === "ok" || result.kind === "pending") setRetiring(null);
                  }}>Confirm retirement</button>
                </div>
              ) : (
                <button className={secondaryButton} disabled={busy} onClick={() => { setRetiring(rule.id); setNotice(null); }}>Retire</button>
              ))}
            </li>
          );
        })}
      </ul>
    </SectionCard>
  );
}
