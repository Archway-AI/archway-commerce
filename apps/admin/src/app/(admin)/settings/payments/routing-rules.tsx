"use client";

import { useMemo, useRef, useState } from "react";
import { dangerButton, inputClass, NoticeBanner, Pill, primaryButton, secondaryButton, SectionCard } from "../../../../components/settings-screen.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import type { TaxModeResponse } from "../../../../lib/engine-types.ts";
import type { SettingsRetry } from "../../../../lib/settings-write.ts";
import { validatePaymentConfiguration } from "./capabilities.ts";
import { CompatibilityIssueList } from "./capabilities.tsx";
import { checkoutConditions, conditions, routingRequest, type RoutingSettings } from "./routing.ts";

type DraftRoutes = {
  primary: string;
  first: string;
  second: string;
  shippingCountry: string;
};

export function RoutingRuleFields({
  targets,
  draft,
  onDraftChange,
}: Pick<RoutingSettings, "targets"> & {
  draft: DraftRoutes;
  onDraftChange: (patch: Partial<DraftRoutes>) => void;
}) {
  return (
    <div className="grid gap-3 text-[13px] leading-[18px] sm:grid-cols-2">
      <label>Rule name<input className={inputClass} name="name" required maxLength={255} pattern=".*\S.*" /></label>
      <label>Priority (1–1000)<input className={inputClass} name="priority" required type="number" min={1} max={1000} /></label>
      {(["primary", "first", "second"] as const).map((key, i) => (
        <label key={key}>
          {["Primary merchant account", "First fallback", "Second fallback"][i]}
          <NativeSelect
            className={inputClass}
            name={key}
            required={i === 0}
            value={draft[key]}
            onChange={(e) => onDraftChange({ [key]: e.target.value })}
          >
            <option value="">{i === 0 ? "Choose account" : "None"}</option>
            {targets.map((t) => (
              <option key={t.merchantAccountId} value={t.merchantAccountId}>{t.live ? "Live" : "Test"} · {t.paymentProvider} · {t.name} · {t.merchantAccountId}</option>
            ))}
          </NativeSelect>
        </label>
      ))}
      <label>If the primary is inactive
        <NativeSelect className={inputClass} name="onInactiveTarget">
          <option value="skip_to_next">Try the next rule</option>
          <option value="refuse">Refuse checkout</option>
        </NativeSelect>
      </label>
      <p className="text-muted sm:col-span-2">Rules created here apply to new checkout sessions. Leave a condition blank to match any value.</p>
      {checkoutConditions.map((key) => (
        <label key={key}>{conditions[key]}
          {key.endsWith("Minor") ? (
            <input className={inputClass} name={key} inputMode="numeric" pattern="[0-9]+" maxLength={19} />
          ) : key === "productTag" ? (
            <input className={inputClass} name={key} maxLength={64} />
          ) : key === "shippingCountry" ? (
            <input
              className={inputClass}
              name={key}
              placeholder="US"
              pattern="[A-Za-z]{2}"
              value={draft.shippingCountry}
              onChange={(e) => onDraftChange({ shippingCountry: e.target.value })}
            />
          ) : (
            <input className={inputClass} name={key} placeholder={key === "currency" ? "USD" : "US"} pattern={key === "currency" ? "[A-Za-z]{3}" : "[A-Za-z]{2}"} />
          )}
        </label>
      ))}
    </div>
  );
}

const EMPTY_DRAFT: DraftRoutes = { primary: "", first: "", second: "", shippingCountry: "" };

export function RoutingRules({
  rules,
  targets,
  taxMode = null,
  shopCountry = null,
}: RoutingSettings & { taxMode?: TaxModeResponse["taxMode"] | null; shopCountry?: string | null }) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice, setNotice } = useSettingsWrite(retry);
  const [creating, setCreating] = useState(false);
  const [retiring, setRetiring] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftRoutes>(EMPTY_DRAFT);
  const [acknowledged, setAcknowledged] = useState(false);
  const full = rules.filter((r) => !r.retiredAt).length >= 50;

  const draftValidation = useMemo(() => {
    const selectedIds = [draft.primary, draft.first, draft.second].filter(Boolean);
    const providers = selectedIds
      .map((id) => targets.find((t) => t.merchantAccountId === id)?.paymentProvider ?? "")
      .filter(Boolean);
    if (providers.length === 0) {
      return validatePaymentConfiguration({ taxMode, shopCountry });
    }
    return validatePaymentConfiguration({
      primaryProvider: providers[0],
      routingProviders: providers,
      taxMode,
      shopCountry,
      shippingCountry: draft.shippingCountry || null,
    });
  }, [draft, targets, taxMode, shopCountry]);

  const updateDraft = (patch: Partial<DraftRoutes>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setAcknowledged(false);
    setNotice(null);
  };

  const saveBlocked =
    draftValidation.hasBlockingConflicts ||
    (draftValidation.requiresAcknowledgment && !acknowledged);

  return (
    <SectionCard
      title="Smart payment routing rules"
      description="Checkout uses the first matching rule, starting at the lowest priority number. Fallbacks apply only before a session starts. Subscription renewals stay on their original account."
      actions={!creating && targets.length > 0 && !full && (
        <button className={secondaryButton} disabled={busy} onClick={() => { setCreating(true); setRetiring(null); setDraft(EMPTY_DRAFT); setAcknowledged(false); setNotice(null); }}>Create rule</button>
      )}
    >
      {!targets.length && <p className="text-sm">Activate a merchant account to create a rule.</p>}
      {full && <p className="text-sm">Retire a rule to add another. The limit is 50 active rules.</p>}
      {creating && (
        <form className="space-y-3" onSubmit={async (event) => {
          event.preventDefault();
          const request = routingRequest(new FormData(event.currentTarget), targets);
          if ("error" in request) return setNotice({ kind: "error", message: request.error });
          const providers = [
            request.body.paymentProvider,
            ...request.body.fallbacks.map((fb) => fb.paymentProvider),
          ].filter((provider): provider is string => typeof provider === "string" && provider.length > 0);
          const rawShippingCountry = (request.body as Record<string, unknown>).shippingCountry;
          const check = validatePaymentConfiguration({
            primaryProvider: providers[0],
            routingProviders: providers,
            taxMode,
            shopCountry,
            shippingCountry: typeof rawShippingCountry === "string" ? rawShippingCountry : null,
          });
          if (check.hasBlockingConflicts) {
            return setNotice({ kind: "error", message: check.issues.find((i) => i.severity === "block")?.message ?? "Incompatible payment routing combination." });
          }
          if (check.requiresAcknowledgment && !acknowledged) {
            return setNotice({ kind: "error", message: "Acknowledge the provider limitations before saving this routing rule." });
          }
          const result = await run("/payments/routing-rules", { body: request.body }, "Rule created.");
          if (result.kind === "ok" || result.kind === "pending") {
            setCreating(false);
            setDraft(EMPTY_DRAFT);
            setAcknowledged(false);
          }
        }}>
          <fieldset disabled={busy}><RoutingRuleFields targets={targets} draft={draft} onDraftChange={updateDraft} /></fieldset>
          <CompatibilityIssueList issues={draftValidation.issues} testId="routing-compatibility-alerts" />
          {draftValidation.requiresAcknowledgment && (
            <label className="flex items-start gap-2 rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2 text-xs text-fg">
              <input
                type="checkbox"
                checked={acknowledged}
                data-testid="routing-compatibility-ack"
                onChange={(e) => setAcknowledged(e.target.checked)}
                className="mt-0.5 size-4"
              />
              <span>I understand these checkout limitations and want to save this routing rule.</span>
            </label>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={busy} className={secondaryButton} onClick={() => { setCreating(false); setDraft(EMPTY_DRAFT); setAcknowledged(false); setNotice(null); }}>Cancel</button>
            <button disabled={busy || saveBlocked} className={primaryButton}>Save rule</button>
          </div>
        </form>
      )}
      <NoticeBanner notice={notice} />
      {!rules.length && <p className="text-sm text-muted">No rules yet. Checkout uses the default payment route.</p>}
      <ul className="divide-y divide-line">
        {rules.map((rule) => {
          const filters = (Object.keys(conditions) as (keyof typeof conditions)[])
            .filter((key) => rule[key] != null).map((key) => `${conditions[key]} ${rule[key]}`);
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
