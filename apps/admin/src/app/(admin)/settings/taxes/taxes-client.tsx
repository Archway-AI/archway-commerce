"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, ChevronRight, Plus, Search, Trash2, X } from "lucide-react";
import { ConfirmDialog, Dialog, DialogContent, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../../../components/ui/tabs.tsx";
import { unknownOutcomeMessage } from "../../../../lib/settings-write.ts";
import { BUTTON_PRIMARY, Page } from "../../../../components/page.tsx";
import { callAdminApi } from "../../../../components/governed-notice.tsx";
import { Card, EmptyState, StatusBadge } from "../../../../components/ui.tsx";
import type {
  OriginAddress,
  TaxOverrideRecord,
  TaxRegistrationRecord,
  UsNexusResponse,
} from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";
import {
  CA_REGISTRATION_HELP,
  TAX_COUNTRIES,
  collectingBadge,
  formatEffectiveDate,
  formatRegionName,
  formatRegistrationType,
  getCountryConfig,
  getRegistrationSubdivisions,
  getSubdivisionsForCountry,
  registrationStateFor,
} from "./regions-data.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import { validatePaymentConfiguration } from "../payments/capabilities.ts";
import { CompatibilityIssueList } from "../payments/capabilities.tsx";

type StatusTab = "all" | "active" | "scheduled" | "expired";

type TaxFeedback =
  | { kind: "ok"; message: string }
  | { kind: "pending"; requestId: string }
  | { kind: "error"; message: string };

type OriginFormState = {
  country: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  postalCode: string;
};

export type TaxMarketSummary = {
  name: string;
  enabled?: boolean;
  priceInclusions?: { taxPricingStrategy?: string };
};

type Props = {
  initialTaxMode: "none" | "stripe_tax";
  configured: boolean;
  initialRegistrations: TaxRegistrationRecord[];
  initialOrigin: OriginAddress | null;
  initialOriginStatus: string | null;
  initialOriginMissingFields?: string[];
  initialNexus?: UsNexusResponse | null;
  initialOverrides?: TaxOverrideRecord[];
  collections?: { id: string; title: string }[];
  markets?: TaxMarketSummary[];
  experimentalAdaptersEnabled?: boolean;
  paymentProviders?: {
    primaryProvider?: string | null | undefined;
    enabledProviders?: readonly string[] | undefined;
  } | undefined;
  loadError: string | null;
};

function originToForm(origin: OriginAddress | null): OriginFormState {
  return {
    country: origin?.country ?? "US",
    line1: origin?.line1 ?? "",
    line2: origin?.line2 ?? "",
    city: origin?.city ?? "",
    state: origin?.state ?? "",
    postalCode: origin?.postalCode ?? "",
  };
}

function originsEqual(a: OriginFormState, b: OriginFormState): boolean {
  return (
    a.country.trim().toUpperCase() === b.country.trim().toUpperCase() &&
    a.line1.trim() === b.line1.trim() &&
    a.line2.trim() === b.line2.trim() &&
    a.city.trim() === b.city.trim() &&
    a.state.trim() === b.state.trim() &&
    a.postalCode.trim() === b.postalCode.trim()
  );
}

function sanitizeMerchantError(message: string): string {
  return message
    .replace(/\btaxreg_[a-zA-Z0-9_-]+\b/g, "this registration")
    .replace(/\bcm\.[a-z0-9_.]+\b/gi, "this action")
    .replace(/^Stripe:\s*/i, "");
}

function TaxFeedbackBanner({
  feedback,
  onDismiss,
}: {
  feedback: TaxFeedback | null;
  onDismiss: () => void;
}) {
  if (!feedback) return null;

  if (feedback.kind === "pending") {
    return (
      <div role="status" className="banner banner-warn flex items-start justify-between gap-3">
        <div>
          <p className="font-medium text-fg">Needs approval from an owner</p>
          <p className="mt-0.5 text-xs text-muted">
            Your change has been sent for review and will take effect once approved.
          </p>
          <Link
            href={`/approvals/${feedback.requestId}`}
            className="mt-2 inline-block text-xs font-medium text-fg underline underline-offset-4"
          >
            View approval request
          </Link>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notice"
          className="rounded-[var(--radius-sm)] p-1 text-muted hover:bg-hover hover:text-fg"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  }

  if (feedback.kind === "ok") {
    return (
      <div role="status" className="banner banner-ok flex items-center justify-between gap-3">
        <p className="font-medium text-fg">{feedback.message}</p>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notice"
          className="rounded-[var(--radius-sm)] p-1 text-muted hover:bg-hover hover:text-fg"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div role="alert" className="banner banner-err flex items-center justify-between gap-3">
      <p className="font-medium">{feedback.message}</p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss error"
        className="rounded-[var(--radius-sm)] p-1 text-muted hover:bg-hover hover:text-fg"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

const STATUS_TABS: readonly { id: StatusTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "active", label: "Collecting" },
  { id: "scheduled", label: "Scheduled" },
  { id: "expired", label: "Expired" },
];

function DutiesLink() {
  return (
    <Link href="/settings/archway/payment-provider" className="block text-sm text-fg underline underline-offset-4">
      Configure Zonos DDP and test the connection
    </Link>
  );
}

export function TaxProviderBanner({
  provider,
  experimentalAdaptersEnabled = false,
}: {
  provider: "avalara" | "anrok";
  experimentalAdaptersEnabled?: boolean;
}) {
  const names = { avalara: "Avalara", anrok: "Anrok" };
  return (
    <div role="status" className="banner banner-info">
      <p className="text-sm font-medium text-fg">{names[provider]} is selected for tax calculation.</p>
      <Link href="/settings/archway/payment-provider" className="text-sm text-fg underline underline-offset-4">
        Manage credentials and test the connection
      </Link>
      {experimentalAdaptersEnabled && <DutiesLink />}
    </div>
  );
}

function summarizeMarketTaxInclusion(markets: readonly TaxMarketSummary[]): {
  label: string;
  tone: "success" | "info" | "neutral";
  description: string;
} {
  if (markets.length === 0) {
    return {
      label: "Configured per market",
      tone: "neutral",
      description: "Whether product prices include tax is configured per market.",
    };
  }
  const inclusiveCount = markets.filter(
    (m) => m.priceInclusions?.taxPricingStrategy === "INCLUDES_TAXES_IN_PRICE",
  ).length;
  if (inclusiveCount === markets.length) {
    return {
      label: "Prices include tax",
      tone: "success",
      description: "All markets include tax in product prices. Tax-inclusive pricing is configured per market.",
    };
  }
  if (inclusiveCount > 0) {
    return {
      label: `${inclusiveCount} of ${markets.length} markets include tax`,
      tone: "info",
      description: "Tax-inclusive pricing is configured per market. Review or change each market in Markets.",
    };
  }
  return {
    label: "Tax added at checkout",
    tone: "neutral",
    description: "Current markets add tax at checkout. Tax-inclusive pricing is configured per market.",
  };
}

export function TaxesAndDutiesClient({
  initialTaxMode,
  configured,
  initialRegistrations,
  initialOrigin,
  initialOriginStatus,
  initialOriginMissingFields = [],
  initialNexus = null,
  initialOverrides = [],
  collections = [],
  markets = [],
  experimentalAdaptersEnabled = false,
  paymentProviders,
  loadError,
}: Props) {
  const router = useRouter();
  const marketTaxSummary = summarizeMarketTaxInclusion(markets);

  const [taxMode, setTaxMode] = useState<"none" | "stripe_tax">(initialTaxMode);
  const [togglingTax, setTogglingTax] = useState(false);

  const stripeTaxCompatibility = useMemo(
    () =>
      validatePaymentConfiguration({
        primaryProvider: paymentProviders?.primaryProvider ?? null,
        enabledProviders: paymentProviders?.enabledProviders ?? [],
        taxMode: "stripe_tax",
      }),
    [paymentProviders],
  );
  const blockingTaxIssues = stripeTaxCompatibility.issues.filter((i) => i.severity === "block");
  const blockedEnablingStripeTax = taxMode === "none" && stripeTaxCompatibility.hasBlockingConflicts;

  const [registrations, setRegistrations] = useState<TaxRegistrationRecord[]>(initialRegistrations);
  const [statusTab, setStatusTab] = useState<StatusTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [nexusSearch, setNexusSearch] = useState("");
  const [showAllNexus, setShowAllNexus] = useState(false);

  const [savedOrigin, setSavedOrigin] = useState<OriginFormState>(() => originToForm(initialOrigin));
  const [originForm, setOriginForm] = useState<OriginFormState>(() => originToForm(initialOrigin));
  const [originStatus, setOriginStatus] = useState<string | null>(initialOriginStatus);
  const [originMissingFields, setOriginMissingFields] = useState<string[]>(initialOriginMissingFields);
  const [autoSaveOrigin, setAutoSaveOrigin] = useState(false);
  const [savingOrigin, setSavingOrigin] = useState(false);

  const [overrides, setOverrides] = useState<TaxOverrideRecord[]>(initialOverrides);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideKind, setOverrideKind] = useState<"collection" | "shipping">("collection");
  const [overrideCountry, setOverrideCountry] = useState("US");
  const [overrideRegion, setOverrideRegion] = useState("");
  const [overrideCollectionId, setOverrideCollectionId] = useState(() => collections[0]?.id ?? "");
  const [overrideRatePct, setOverrideRatePct] = useState("0");
  const [overrideLabel, setOverrideLabel] = useState("");
  const [savingOverride, setSavingOverride] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const [deleteOverrideTarget, setDeleteOverrideTarget] = useState<TaxOverrideRecord | null>(null);
  const [deletingOverride, setDeletingOverride] = useState(false);

  const [feedback, setFeedback] = useState<TaxFeedback | null>(
    loadError ? { kind: "error", message: loadError } : null,
  );

  // Add registration dialog state
  const [addOpen, setAddOpen] = useState(false);
  const [addCountry, setAddCountry] = useState("US");
  const [addType, setAddType] = useState("state_sales_tax");
  const [addState, setAddState] = useState("WA");
  const [addingReg, setAddingReg] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // Stop collecting confirmation dialog state
  const [expireTarget, setExpireTarget] = useState<TaxRegistrationRecord | null>(null);
  const [expiringReg, setExpiringReg] = useState(false);

  const originDirty = useMemo(
    () => !originsEqual(originForm, savedOrigin),
    [originForm, savedOrigin],
  );

  const activeUsStateCodes = useMemo(
    () =>
      new Set(
        registrations
          .filter((r) => r.country === "US" && (r.status === "active" || r.status === "scheduled") && r.state)
          .map((r) => r.state!.toUpperCase()),
      ),
    [registrations],
  );

  const filteredNexusStates = useMemo(() => {
    if (!initialNexus) return [];
    const needle = nexusSearch.trim().toLowerCase();
    const list = initialNexus.states.filter((st) => {
      if (needle) {
        return st.stateCode.toLowerCase().includes(needle) || st.stateName.toLowerCase().includes(needle);
      }
      if (showAllNexus) return true;
      return st.status === "exceeded" || st.status === "approaching" || st.orderCount > 0 || activeUsStateCodes.has(st.stateCode);
    });
    return list.length > 0 || needle || showAllNexus ? list : initialNexus.states.slice(0, 10);
  }, [initialNexus, nexusSearch, showAllNexus, activeUsStateCodes]);

  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveOriginRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    saveOriginRef.current = () => handleSaveOrigin();
  });
  useEffect(() => {
    if (!autoSaveOrigin || !configured || !originDirty || savingOrigin) return;
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = setTimeout(() => {
      void saveOriginRef.current?.();
    }, 800);
    return () => {
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    };
  }, [autoSaveOrigin, configured, originDirty, savingOrigin, originForm]);

  const tabCounts = useMemo(() => {
    const counts: Record<StatusTab, number> = {
      all: registrations.length,
      active: 0,
      scheduled: 0,
      expired: 0,
    };
    for (const reg of registrations) {
      if (reg.status === "active") counts.active += 1;
      else if (reg.status === "scheduled") counts.scheduled += 1;
      else if (reg.status === "expired") counts.expired += 1;
    }
    return counts;
  }, [registrations]);

  const filteredRegistrations = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return registrations
      .filter((reg) => {
        if (statusTab !== "all" && reg.status !== statusTab) return false;
        if (!needle) return true;
        const regionName = formatRegionName(reg.country, reg.state).toLowerCase();
        const typeLabel = formatRegistrationType(reg.type).toLowerCase();
        const code = (reg.state ? `${reg.country}-${reg.state}` : reg.country).toLowerCase();
        return (
          regionName.includes(needle) ||
          typeLabel.includes(needle) ||
          code.includes(needle)
        );
      })
      .sort((a, b) => {
        const order = (s: string) => (s === "active" ? 0 : s === "scheduled" ? 1 : 2);
        const diff = order(a.status) - order(b.status);
        if (diff !== 0) return diff;
        return formatRegionName(a.country, a.state).localeCompare(
          formatRegionName(b.country, b.state),
        );
      });
  }, [registrations, statusTab, searchQuery]);

  const taxStatusBadge = useMemo(() => {
    if (!configured) return { label: "Not connected", tone: "neutral" as const };
    if (taxMode === "none") return { label: "Off", tone: "neutral" as const };
    if (originStatus === "active") return { label: "Active", tone: "success" as const };
    return { label: "Setup required", tone: "warning" as const };
  }, [configured, taxMode, originStatus]);

  const selectedAddCountryConfig = useMemo(
    () => getCountryConfig(addCountry) ?? TAX_COUNTRIES[0]!,
    [addCountry],
  );
  const selectedAddTypeOption = useMemo(
    () =>
      selectedAddCountryConfig.types.find((t) => t.value === addType) ??
      selectedAddCountryConfig.types[0],
    [selectedAddCountryConfig, addType],
  );
  const addSubdivisions = useMemo(
    () => getRegistrationSubdivisions(selectedAddCountryConfig.code, addType),
    [selectedAddCountryConfig.code, addType],
  );
  const addNeedsState =
    selectedAddCountryConfig.stateMode === "required" ||
    Boolean(selectedAddTypeOption?.requiresState);

  const originSubdivisions = useMemo(
    () => getSubdivisionsForCountry(originForm.country),
    [originForm.country],
  );

  function openAddDialog(preselectUsState?: string) {
    setAddError(null);
    const defaultCountry = "US";
    const cfg = getCountryConfig(defaultCountry) ?? TAX_COUNTRIES[0]!;
    setAddCountry(cfg.code);
    setAddType(cfg.types[0]?.value ?? "state_sales_tax");
    if (preselectUsState) {
      setAddState(preselectUsState);
    } else {
      const firstAvailable = getSubdivisionsForCountry("US").find(
        (s) => !activeUsStateCodes.has(s.code),
      );
      setAddState(firstAvailable?.code ?? "AL");
    }
    setAddOpen(true);
  }

  async function handleCreateOverride(e: FormEvent) {
    e.preventDefault();
    setOverrideError(null);
    const pct = Number(overrideRatePct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      setOverrideError("Enter a tax rate between 0% and 100%.");
      return;
    }
    if (overrideKind === "collection" && !overrideCollectionId) {
      setOverrideError("Choose a collection for this override.");
      return;
    }
    setSavingOverride(true);
    try {
      const body: Record<string, unknown> = {
        kind: overrideKind,
        countryCode: overrideCountry.trim().toUpperCase(),
        ...(overrideRegion.trim() ? { regionCode: overrideRegion.trim().toUpperCase() } : {}),
        ...(overrideKind === "collection" ? { collectionId: overrideCollectionId } : {}),
        rateBp: Math.round(pct * 100),
        label: overrideLabel.trim(),
        active: true,
      };
      const res = await callAdminApi<{ override?: TaxOverrideRecord }>("/tax/overrides", {
        method: "POST",
        body,
      }).catch(() => null);
      if (!res) return setOverrideError(unknownOutcomeMessage(false));
      if (res.pending) {
        setOverrideOpen(false);
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (!res.ok) {
        setOverrideError(sanitizeMerchantError(res.error ?? "Could not create tax override."));
      } else {
        if (res.data?.override) setOverrides((prev) => [...prev, res.data!.override!]);
        setOverrideOpen(false);
        setOverrideLabel("");
        setOverrideRegion("");
        setOverrideRatePct("0");
        setFeedback({ kind: "ok", message: "Tax override created." });
        router.refresh();
      }
    } finally {
      setSavingOverride(false);
    }
  }

  async function handleToggleOverrideActive(ov: TaxOverrideRecord) {
    setFeedback(null);
    const res = await callAdminApi<{ override?: TaxOverrideRecord }>(
      `/tax/overrides/${encodeURIComponent(ov.id)}`,
      { method: "PATCH", body: { expectedVersion: ov.version, active: !ov.active } },
    ).catch(() => null);
    if (!res) return setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
    if (res.pending) {
      setFeedback({ kind: "pending", requestId: res.pending.requestId });
    } else if (!res.ok) {
      setFeedback({ kind: "error", message: sanitizeMerchantError(res.error ?? "Could not update tax override.") });
    } else if (res.data?.override) {
      setOverrides((prev) => prev.map((item) => (item.id === ov.id ? res.data!.override! : item)));
      setFeedback({ kind: "ok", message: res.data.override.active ? "Tax override enabled." : "Tax override paused." });
      router.refresh();
    }
  }

  async function handleDeleteOverride() {
    if (!deleteOverrideTarget) return;
    setDeletingOverride(true);
    setFeedback(null);
    try {
      const res = await callAdminApi(
        `/tax/overrides/${encodeURIComponent(deleteOverrideTarget.id)}?expectedVersion=${deleteOverrideTarget.version}`,
        { method: "DELETE" },
      ).catch(() => null);
      if (!res) {
        setDeleteOverrideTarget(null);
        return setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
      }
      if (res.pending) {
        setDeleteOverrideTarget(null);
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (!res.ok) {
        setDeleteOverrideTarget(null);
        setFeedback({ kind: "error", message: sanitizeMerchantError(res.error ?? "Could not delete tax override.") });
      } else {
        setOverrides((prev) => prev.filter((item) => item.id !== deleteOverrideTarget.id));
        setDeleteOverrideTarget(null);
        setFeedback({ kind: "ok", message: "Tax override deleted." });
        router.refresh();
      }
    } finally {
      setDeletingOverride(false);
    }
  }

  function handleAddCountryChange(nextCountry: string) {
    setAddCountry(nextCountry);
    setAddError(null);
    const cfg = getCountryConfig(nextCountry);
    const firstType = cfg?.types[0]?.value ?? "standard";
    setAddType(firstType);
    setAddState(registrationStateFor(nextCountry, firstType));
  }

  function handleAddTypeChange(nextType: string) {
    setAddType(nextType);
    setAddError(null);
    setAddState(registrationStateFor(selectedAddCountryConfig.code, nextType, addState));
  }

  async function handleToggleTaxMode() {
    const nextMode: "none" | "stripe_tax" = taxMode === "stripe_tax" ? "none" : "stripe_tax";
    if (nextMode === "stripe_tax" && stripeTaxCompatibility.hasBlockingConflicts) {
      setFeedback({
        kind: "error",
        message: blockingTaxIssues[0]?.message ?? "Turn off PayPal or Braintree before enabling automatic Stripe Tax.",
      });
      return;
    }
    setFeedback(null);
    setTogglingTax(true);
    try {
      const res = await callAdminApi<{ taxMode: "none" | "stripe_tax" }>("/tax", {
        method: "PUT",
        body: { mode: nextMode },
      }).catch(() => null);
      if (!res) return setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
      if (res.pending) {
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (!res.ok) {
        setFeedback({
          kind: "error",
          message: sanitizeMerchantError(res.error ?? "Could not update tax calculation."),
        });
      } else {
        setTaxMode(res.data?.taxMode ?? nextMode);
        setFeedback({
          kind: "ok",
          message:
            nextMode === "stripe_tax"
              ? "Automatic tax calculation turned on."
              : "Automatic tax calculation turned off.",
        });
        router.refresh();
      }
    } finally {
      setTogglingTax(false);
    }
  }

  async function handleAddRegistration(e: FormEvent) {
    e.preventDefault();
    setAddError(null);
    if (addNeedsState && !addState.trim()) {
      setAddError(`Select a ${selectedAddCountryConfig.stateLabel?.toLowerCase() ?? "region"}.`);
      return;
    }

    setAddingReg(true);
    try {
      const payload: Record<string, unknown> = {
        country: selectedAddCountryConfig.code,
        type: addType,
        activeFrom: "now",
      };
      if (addNeedsState) {
        payload.state = addState.trim().toUpperCase();
      }

      const res = await callAdminApi<{ registration?: TaxRegistrationRecord }>(
        "/tax/registrations",
        { method: "POST", body: payload },
      ).catch(() => null);

      if (!res) return setAddError(unknownOutcomeMessage(false));
      if (res.pending) {
        setAddOpen(false);
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (!res.ok) {
        setAddError(sanitizeMerchantError(res.error ?? "Could not add tax registration."));
      } else {
        const created = res.data?.registration;
        if (created) {
          setRegistrations((prev) => [created, ...prev.filter((r) => r.id !== created.id)]);
        }
        const label = formatRegionName(
          selectedAddCountryConfig.code,
          addNeedsState ? addState : null,
        );
        setAddOpen(false);
        setFeedback({ kind: "ok", message: `Now collecting tax in ${label}.` });
        router.refresh();
      }
    } finally {
      setAddingReg(false);
    }
  }

  async function handleConfirmExpire() {
    if (!expireTarget) return;
    setExpiringReg(true);
    setFeedback(null);
    const regionLabel = formatRegionName(expireTarget.country, expireTarget.state);
    try {
      const res = await callAdminApi<{ registration?: TaxRegistrationRecord }>(
        `/tax/registrations/${encodeURIComponent(expireTarget.id)}/expire`,
        { method: "POST", body: { expiresAt: "now" } },
      ).catch(() => null);
      if (!res) {
        setExpireTarget(null);
        return setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
      }
      if (res.pending) {
        setExpireTarget(null);
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (!res.ok) {
        setExpireTarget(null);
        setFeedback({
          kind: "error",
          message: sanitizeMerchantError(res.error ?? "Could not stop tax collection."),
        });
      } else {
        const updated = res.data?.registration;
        setRegistrations((prev) =>
          prev.map((r) =>
            r.id === expireTarget.id
              ? updated ?? { ...r, status: "expired", expiresAt: Math.floor(Date.now() / 1000) }
              : r,
          ),
        );
        setExpireTarget(null);
        setFeedback({ kind: "ok", message: `Stopped collecting tax in ${regionLabel}.` });
        router.refresh();
      }
    } finally {
      setExpiringReg(false);
    }
  }

  async function handleSaveOrigin(e?: FormEvent) {
    if (e) e.preventDefault();
    setFeedback(null);
    setSavingOrigin(true);
    try {
      const body: Record<string, string> = {
        country: originForm.country.trim().toUpperCase(),
      };
      if (originForm.line1.trim()) body.line1 = originForm.line1.trim();
      if (originForm.line2.trim()) body.line2 = originForm.line2.trim();
      if (originForm.city.trim()) body.city = originForm.city.trim();
      if (originForm.state.trim()) body.state = originForm.state.trim();
      if (originForm.postalCode.trim()) body.postalCode = originForm.postalCode.trim();

      const res = await callAdminApi<{ status?: string; missingFields?: string[]; origin?: OriginAddress | null }>(
        "/tax/origin",
        { method: "PUT", body },
      ).catch(() => null);

      if (!res) return setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
      if (res.pending) {
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (!res.ok) {
        setFeedback({
          kind: "error",
          message: sanitizeMerchantError(res.error ?? "Could not save business origin address."),
        });
      } else {
        const nextSaved = res.data?.origin ? originToForm(res.data.origin) : { ...originForm };
        setSavedOrigin(nextSaved);
        setOriginForm(nextSaved);
        if (res.data?.status) setOriginStatus(res.data.status);
        if (Array.isArray(res.data?.missingFields)) setOriginMissingFields(res.data.missingFields);
        setFeedback({ kind: "ok", message: "Business origin address saved." });
        router.refresh();
      }
    } finally {
      setSavingOrigin(false);
    }
  }

  function handleDiscardOrigin() {
    setOriginForm(savedOrigin);
    setFeedback(null);
  }

  return (
    <Page
      title="Taxes and duties"
      primary={
        <button type="button" disabled={!configured} onClick={() => openAddDialog()} className={BUTTON_PRIMARY}>
          <Plus className="size-4" aria-hidden="true" />
          Add registration
        </button>
      }
    >
    <div className="space-y-6">
      {experimentalAdaptersEnabled && <DutiesLink />}
      {/* Contextual save bar */}
      {originDirty && (
        <div
          role="region"
          aria-label="Unsaved changes"
          className="sticky top-2 z-30 flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-line-strong bg-surface px-4 py-2.5 shadow-md"
        >
          <p className="text-sm font-medium text-fg">Unsaved changes</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={savingOrigin}
              onClick={handleDiscardOrigin}
              className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
            >
              Discard
            </button>
            <button
              type="button"
              disabled={savingOrigin}
              onClick={() => void handleSaveOrigin()}
              className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
            >
              {savingOrigin ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}

      <TaxFeedbackBanner feedback={feedback} onDismiss={() => setFeedback(null)} />

      {/* Section 1: Tax calculation */}
      <Card>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="calc-tax-label" className="text-sm font-semibold text-fg">
                Calculate tax automatically
              </h2>
              <StatusBadge label={taxStatusBadge.label} tone={taxStatusBadge.tone} />
            </div>
            <p className="text-xs text-muted">
              Powered by Stripe Tax. Automatically calculate sales tax, VAT, and GST at checkout based on your registered regions.
            </p>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              role="switch"
              aria-checked={taxMode === "stripe_tax"}
              aria-labelledby="calc-tax-label"
              disabled={togglingTax || blockedEnablingStripeTax}
              onClick={() => void handleToggleTaxMode()}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-50 ${
                taxMode === "stripe_tax"
                  ? "border-primary bg-primary"
                  : "border-line-strong bg-surface-strong"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-bg shadow-xs transition-transform ${
                  taxMode === "stripe_tax" ? "translate-x-5" : "translate-x-1"
                }`}
              />
            </button>
            <span className="text-xs font-medium text-fg">
              {taxMode === "stripe_tax" ? "On" : "Off"}
            </span>
          </div>
        </div>

        {blockingTaxIssues.length > 0 && (
          <div className="mt-4 space-y-1.5" data-testid="tax-payment-compatibility-alert">
            <CompatibilityIssueList issues={blockingTaxIssues} testId="tax-payment-conflicts" />
            <Link href="/settings/archway/payment-provider" className="inline-block text-xs font-medium text-fg underline underline-offset-4">
              Review payment provider settings
            </Link>
          </div>
        )}

        {taxMode === "stripe_tax" && configured && originStatus !== "active" && (
          <div className="mt-4 rounded-[var(--radius-md)] border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-fg">
            Add your business origin address below to activate automatic tax calculation.
          </div>
        )}

        {!configured && (
          <div className="mt-4 rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2 text-xs text-muted">
            Connect Stripe Tax for your store to manage tax registrations and business origin settings.
          </div>
        )}
      </Card>

      {/* Section 2: Tax regions (IndexTable pattern: no outer card title, tabs + search on one line) */}
      <section
        aria-label="Tax regions"
        className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 sm:flex-nowrap">
          <Tabs value={statusTab} onValueChange={(value) => setStatusTab(value as StatusTab)}>
            <TabsList aria-label="Filter tax regions" className="flex-wrap">
              {STATUS_TABS.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id} className="gap-1.5 text-xs">
                  {tab.label}
                  <span className="text-[11px] text-dim">{tabCounts[tab.id]}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search tax regions"
              aria-label="Search tax regions"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1 pl-8 pr-2.5 text-xs text-fg placeholder:text-muted"
            />
          </div>
        </div>

        {filteredRegistrations.length === 0 ? (
          <div className="p-4">
            <EmptyState
              title={
                registrations.length === 0
                  ? "No tax registrations yet"
                  : "No matching tax regions"
              }
              description={
                registrations.length === 0
                  ? "Add the countries or states where your business is registered to collect tax."
                  : "Try a different filter or search term."
              }
              action={
                registrations.length === 0 && configured ? (
                  <button
                    type="button"
                    onClick={() => openAddDialog()}
                    className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover"
                  >
                    Add registration
                  </button>
                ) : searchQuery || statusTab !== "all" ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery("");
                      setStatusTab("all");
                    }}
                    className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover"
                  >
                    Show all regions
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
                  <th className="px-4 py-2">Tax region</th>
                  <th className="px-4 py-2">Collecting</th>
                  <th className="px-4 py-2">Tax type</th>
                  <th className="px-4 py-2">Effective</th>
                  <th className="px-4 py-2 text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredRegistrations.map((reg) => {
                  const badge = collectingBadge(reg.status);
                  const regionLabel = formatRegionName(reg.country, reg.state);
                  const codePill = reg.state ? `${reg.country}-${reg.state}` : reg.country;
                  const canExpire = reg.status === "active" || reg.status === "scheduled";

                  return (
                    <tr key={reg.id} className="hover:bg-hover">
                      <td className="whitespace-nowrap px-4 py-2">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-fg">{regionLabel}</span>
                          <span className="shrink-0 whitespace-nowrap rounded bg-surface-strong px-1.5 py-0.5 text-[11px] font-medium text-muted">
                            {codePill}
                          </span>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2">
                        <StatusBadge label={badge.label} tone={badge.tone} />
                      </td>
                      <td className="whitespace-nowrap px-4 py-2 text-xs text-fg">
                        {formatRegistrationType(reg.type)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2 text-xs text-muted">
                        {reg.status === "expired" && reg.expiresAt
                          ? `Ended ${formatEffectiveDate(reg.expiresAt)}`
                          : formatEffectiveDate(reg.activeFrom)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2 text-right">
                        {canExpire ? (
                          <button
                            type="button"
                            onClick={() => setExpireTarget(reg)}
                            className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover"
                          >
                            Stop collecting
                          </button>
                        ) : (
                          <span className="text-xs text-dim">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 2b: US economic nexus & liability thresholds */}
      {initialNexus && (
        <Card
          title="US economic nexus & liability thresholds"
          description={`Trailing ${initialNexus.windowDays}-day non-cancelled US sales compared against state economic nexus thresholds.`}
          actions={
            <div className="flex items-center gap-2 text-xs">
              {initialNexus.summary.exceeded > 0 && (
                <StatusBadge label={`${initialNexus.summary.exceeded} exceeded`} tone="danger" />
              )}
              {initialNexus.summary.approaching > 0 && (
                <StatusBadge label={`${initialNexus.summary.approaching} approaching`} tone="warning" />
              )}
              <button
                type="button"
                onClick={() => setShowAllNexus((v) => !v)}
                className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover"
              >
                {showAllNexus ? "Show active states" : `Show all ${initialNexus.summary.monitored} states`}
              </button>
            </div>
          }
        >
          <div className="space-y-3" data-testid="us-nexus-panel">
            <div className="relative max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" aria-hidden />
              <input
                type="search"
                value={nexusSearch}
                onChange={(e) => setNexusSearch(e.target.value)}
                placeholder="Search US state"
                aria-label="Search US nexus states"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1 pl-8 pr-2.5 text-xs text-fg placeholder:text-muted"
              />
            </div>

            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line bg-surface-strong font-medium text-muted">
                    <th className="px-3 py-2">State</th>
                    <th className="px-3 py-2">Trailing 12m sales</th>
                    <th className="px-3 py-2">Threshold</th>
                    <th className="px-3 py-2">Liability &amp; registration</th>
                    <th className="px-3 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {filteredNexusStates.map((st) => {
                    const registered = activeUsStateCodes.has(st.stateCode);
                    const needsId = !st.noSalesTax && !registered && (st.status === "exceeded" || st.status === "approaching");
                    return (
                      <tr key={st.stateCode} className="hover:bg-hover">
                        <td className="whitespace-nowrap px-3 py-2 font-medium text-fg">
                          {st.stateName}{" "}
                          <span className="rounded bg-surface-strong px-1.5 py-0.5 text-[11px] text-muted">US-{st.stateCode}</span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 tabular-nums text-fg">
                          {formatMoney(st.salesMinor, "USD")}{" "}
                          <span className="text-muted">({st.orderCount} {st.orderCount === 1 ? "order" : "orders"})</span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-muted">
                          {st.noSalesTax ? (
                            "No state sales tax"
                          ) : (
                            <div className="space-y-1">
                              <div>
                                {st.salesThresholdMinor ? formatMoney(String(st.salesThresholdMinor), "USD") : "—"}
                                {st.orderThreshold ? ` or ${st.orderThreshold} orders` : ""}
                              </div>
                              <div className="h-1.5 w-28 overflow-hidden rounded-full bg-surface-strong">
                                <div
                                  className={`h-full rounded-full ${
                                    st.status === "exceeded"
                                      ? "bg-danger"
                                      : st.status === "approaching"
                                        ? "bg-warning"
                                        : "bg-primary"
                                  }`}
                                  style={{ width: `${Math.min(100, st.pctOfThreshold)}%` }}
                                />
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {st.noSalesTax ? (
                              <StatusBadge label="No state sales tax" tone="neutral" />
                            ) : st.status === "exceeded" ? (
                              <StatusBadge label="Threshold exceeded" tone="danger" />
                            ) : st.status === "approaching" ? (
                              <StatusBadge label={`Approaching (${st.pctOfThreshold}%)`} tone="warning" />
                            ) : (
                              <StatusBadge label={`${st.pctOfThreshold}% of threshold`} tone="neutral" />
                            )}
                            {registered && <StatusBadge label="Collecting" tone="success" />}
                            {needsId && (
                              <span className="inline-flex items-center gap-1 rounded bg-danger/10 px-1.5 py-0.5 text-[11px] font-medium text-danger">
                                <AlertTriangle className="size-3" aria-hidden />
                                Missing registration ID
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right">
                          {!st.noSalesTax && !registered && configured ? (
                            <button
                              type="button"
                              onClick={() => openAddDialog(st.stateCode)}
                              className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover"
                            >
                              Collect tax
                            </button>
                          ) : (
                            <span className="text-muted">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </Card>
      )}

      {/* Section 2c: Tax overrides */}
      <Card
        title="Tax overrides"
        description="Override automatic tax rates for specific product collections or shipping in a country or state."
        actions={
          <button
            type="button"
            onClick={() => {
              setOverrideError(null);
              setOverrideKind(collections.length > 0 ? "collection" : "shipping");
              setOverrideCollectionId(collections[0]?.id ?? "");
              setOverrideOpen(true);
            }}
            className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover"
            data-testid="add-tax-override-btn"
          >
            <Plus className="size-3.5" aria-hidden />
            Add override
          </button>
        }
      >
        {overrides.length === 0 ? (
          <p className="text-xs text-muted">
            No tax overrides configured. Add a collection or shipping override to apply custom or 0% exempt rates.
          </p>
        ) : (
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full border-collapse text-left text-xs" data-testid="tax-overrides-table">
              <thead>
                <tr className="border-b border-line bg-surface-strong font-medium text-muted">
                  <th className="px-3 py-2">Target</th>
                  <th className="px-3 py-2">Region</th>
                  <th className="px-3 py-2">Rate</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {overrides.map((ov) => (
                  <tr key={ov.id} className="hover:bg-hover">
                    <td className="px-3 py-2">
                      <div className="font-medium text-fg">
                        {ov.kind === "shipping" ? "Shipping" : `Collection: ${ov.collectionTitle ?? "Collection"}`}
                      </div>
                      {ov.label && <div className="text-[11px] text-muted">{ov.label}</div>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-fg">
                      {formatRegionName(ov.countryCode, ov.regionCode)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-medium tabular-nums text-fg">
                      {(ov.rateBp / 100).toFixed(2)}%
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <StatusBadge label={ov.active ? "Active" : "Paused"} tone={ov.active ? "success" : "neutral"} />
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleToggleOverrideActive(ov)}
                          className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-xs font-medium text-fg hover:bg-hover"
                        >
                          {ov.active ? "Pause" : "Enable"}
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete override ${ov.label || ov.kind}`}
                          onClick={() => setDeleteOverrideTarget(ov)}
                          className="inline-flex items-center rounded-[var(--radius-sm)] border border-line-strong bg-bg p-1 text-muted hover:text-danger"
                        >
                          <Trash2 className="size-3.5" aria-hidden />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Section 3: Business origin address */}
      <Card
        title="Business origin address"
        description="The primary address your store operates and ships from. Used to determine tax obligations."
        actions={
          configured ? (
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted">
              <input
                type="checkbox"
                checked={autoSaveOrigin}
                onChange={(e) => setAutoSaveOrigin(e.target.checked)}
                className="size-3.5 accent-[var(--color-primary)]"
              />
              <span>Auto-save{savingOrigin && autoSaveOrigin ? " (saving…)" : ""}</span>
            </label>
          ) : undefined
        }
      >
        {originMissingFields.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-[var(--radius-md)] border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-fg">
            <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden />
            <span className="font-medium">Missing required details:</span>
            {originMissingFields.map((f) => (
              <span key={f} className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">{f}</span>
            ))}
          </div>
        )}
        <form onSubmit={(e) => void handleSaveOrigin(e)} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="origin-country" className="mb-1 block text-xs font-medium text-fg">
                Country or region
              </label>
              <NativeSelect
                id="origin-country"
                disabled={!configured || savingOrigin}
                value={originForm.country}
                onChange={(e) =>
                  setOriginForm((prev) => ({
                    ...prev,
                    country: e.target.value,
                    state: "",
                  }))
                }
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50"
              >
                {TAX_COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div>
              <label htmlFor="origin-line1" className="mb-1 block text-xs font-medium text-fg">
                Street address
              </label>
              <input
                id="origin-line1"
                type="text"
                disabled={!configured || savingOrigin}
                value={originForm.line1}
                onChange={(e) =>
                  setOriginForm((prev) => ({ ...prev, line1: e.target.value }))
                }
                placeholder="548 Market St"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50"
              />
            </div>

            <div>
              <label htmlFor="origin-line2" className="mb-1 block text-xs font-medium text-fg">
                Apartment, suite, etc.
              </label>
              <input
                id="origin-line2"
                type="text"
                disabled={!configured || savingOrigin}
                value={originForm.line2}
                onChange={(e) =>
                  setOriginForm((prev) => ({ ...prev, line2: e.target.value }))
                }
                placeholder="Suite 200"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50"
              />
            </div>

            <div>
              <label htmlFor="origin-city" className="mb-1 block text-xs font-medium text-fg">
                City
              </label>
              <input
                id="origin-city"
                type="text"
                disabled={!configured || savingOrigin}
                value={originForm.city}
                onChange={(e) =>
                  setOriginForm((prev) => ({ ...prev, city: e.target.value }))
                }
                placeholder="San Francisco"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50"
              />
            </div>

            <div>
              <label htmlFor="origin-state" className="mb-1 block text-xs font-medium text-fg">
                {originForm.country === "US"
                  ? "State"
                  : originForm.country === "CA"
                    ? "Province or territory"
                    : "State or region"}
              </label>
              {originSubdivisions.length > 0 ? (
                <NativeSelect
                  id="origin-state"
                  disabled={!configured || savingOrigin}
                  value={originForm.state}
                  onChange={(e) =>
                    setOriginForm((prev) => ({ ...prev, state: e.target.value }))
                  }
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50"
                >
                  <option value="">Select…</option>
                  {originSubdivisions.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.name}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <input
                  id="origin-state"
                  type="text"
                  disabled={!configured || savingOrigin}
                  value={originForm.state}
                  onChange={(e) =>
                    setOriginForm((prev) => ({ ...prev, state: e.target.value }))
                  }
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50"
                />
              )}
            </div>

            <div>
              <label htmlFor="origin-postal" className="mb-1 block text-xs font-medium text-fg">
                Postal / ZIP code
              </label>
              <input
                id="origin-postal"
                type="text"
                disabled={!configured || savingOrigin}
                value={originForm.postalCode}
                onChange={(e) =>
                  setOriginForm((prev) => ({ ...prev, postalCode: e.target.value }))
                }
                placeholder="94104"
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50"
              />
            </div>
          </div>
        </form>
      </Card>

      {/* Section 4: Global tax settings */}
      <Card title="Global tax settings">
        <div className="divide-y divide-line">
          <div className="flex flex-col gap-3 pb-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-medium text-fg">Include tax in prices</p>
                <StatusBadge label={marketTaxSummary.label} tone={marketTaxSummary.tone} />
              </div>
              <p className="mt-1 text-xs text-muted">{marketTaxSummary.description}</p>
            </div>
            <Link
              href="/markets"
              className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover"
            >
              Manage markets
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>

          <div className="flex flex-col gap-3 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-sm font-medium text-fg">Customer tax exemptions</p>
              <p className="mt-1 text-xs text-muted">
                Individual customers can be marked tax-exempt on their customer profile. Verified tax-exempt customers do not pay tax at checkout.
              </p>
            </div>
            <Link
              href="/customers"
              className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover"
            >
              Manage customer tax exemptions
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </Card>

      <Dialog open={addOpen} onOpenChange={(open) => { if (!addingReg) setAddOpen(open); }}>
        <DialogContent showClose={!addingReg} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Add tax registration</DialogTitle>
          </DialogHeader>
          <form onSubmit={(e) => void handleAddRegistration(e)} className="space-y-4 p-5">
            {addError && (
              <div role="alert" className="banner banner-err text-xs">
                {addError}
              </div>
            )}

            <div>
              <label htmlFor="add-reg-country" className="mb-1 block text-xs font-medium text-fg">
                Country or region
              </label>
              <NativeSelect
                id="add-reg-country"
                value={addCountry}
                onChange={(e) => handleAddCountryChange(e.target.value)}
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
              >
                {TAX_COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div>
              <label htmlFor="add-reg-type" className="mb-1 block text-xs font-medium text-fg">
                Registration type
              </label>
              <NativeSelect
                id="add-reg-type"
                aria-describedby={selectedAddCountryConfig.code === "CA" ? "add-reg-type-help" : undefined}
                value={addType}
                onChange={(e) => handleAddTypeChange(e.target.value)}
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
              >
                {selectedAddCountryConfig.types.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </NativeSelect>
              {selectedAddCountryConfig.code === "CA" && (
                <p id="add-reg-type-help" className="mt-1 text-xs text-muted">{CA_REGISTRATION_HELP}</p>
              )}
            </div>

            {addNeedsState && (
              <div>
                <label htmlFor="add-reg-state" className="mb-1 block text-xs font-medium text-fg">
                  {selectedAddCountryConfig.stateLabel ?? "State or province"}
                </label>
                <NativeSelect
                  id="add-reg-state"
                  value={addState}
                  onChange={(e) => setAddState(e.target.value)}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
                >
                  {addSubdivisions.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-line pt-4">
              <button
                type="button"
                disabled={addingReg}
                onClick={() => setAddOpen(false)}
                className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={addingReg}
                className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
              >
                {addingReg ? "Saving…" : "Collect tax"}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={overrideOpen} onOpenChange={(open) => { if (!savingOverride) setOverrideOpen(open); }}>
        <DialogContent showClose={!savingOverride} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Add tax override</DialogTitle>
          </DialogHeader>
          <form onSubmit={(e) => void handleCreateOverride(e)} className="space-y-4 p-5">
            {overrideError && (
              <div role="alert" className="banner banner-err text-xs">
                {overrideError}
              </div>
            )}

            <div>
              <label htmlFor="override-kind" className="mb-1 block text-xs font-medium text-fg">
                Override type
              </label>
              <NativeSelect
                id="override-kind"
                value={overrideKind}
                onChange={(e) => setOverrideKind(e.target.value as "collection" | "shipping")}
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
              >
                <option value="collection">Product collection override</option>
                <option value="shipping">Shipping tax override</option>
              </NativeSelect>
            </div>

            {overrideKind === "collection" && (
              <div>
                <label htmlFor="override-collection" className="mb-1 block text-xs font-medium text-fg">
                  Collection
                </label>
                <NativeSelect
                  id="override-collection"
                  value={overrideCollectionId}
                  onChange={(e) => setOverrideCollectionId(e.target.value)}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
                >
                  {collections.length === 0 ? (
                    <option value="">No collections available</option>
                  ) : (
                    collections.map((c) => (
                      <option key={c.id} value={c.id}>{c.title}</option>
                    ))
                  )}
                </NativeSelect>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="override-country" className="mb-1 block text-xs font-medium text-fg">
                  Country
                </label>
                <NativeSelect
                  id="override-country"
                  value={overrideCountry}
                  onChange={(e) => {
                    setOverrideCountry(e.target.value);
                    setOverrideRegion("");
                  }}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
                >
                  {TAX_COUNTRIES.map((c) => (
                    <option key={c.code} value={c.code}>{c.name}</option>
                  ))}
                </NativeSelect>
              </div>
              <div>
                <label htmlFor="override-region" className="mb-1 block text-xs font-medium text-fg">
                  State or province (optional)
                </label>
                {getSubdivisionsForCountry(overrideCountry).length > 0 ? (
                  <NativeSelect
                    id="override-region"
                    value={overrideRegion}
                    onChange={(e) => setOverrideRegion(e.target.value)}
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
                  >
                    <option value="">All regions in {overrideCountry}</option>
                    {getSubdivisionsForCountry(overrideCountry).map((s) => (
                      <option key={s.code} value={s.code}>{s.name}</option>
                    ))}
                  </NativeSelect>
                ) : (
                  <input
                    id="override-region"
                    type="text"
                    value={overrideRegion}
                    onChange={(e) => setOverrideRegion(e.target.value)}
                    placeholder="Optional region code"
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
                  />
                )}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="override-rate" className="mb-1 block text-xs font-medium text-fg">
                  Override tax rate (%)
                </label>
                <input
                  id="override-rate"
                  type="number"
                  min={0}
                  max={100}
                  step="0.01"
                  value={overrideRatePct}
                  onChange={(e) => setOverrideRatePct(e.target.value)}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
                />
              </div>
              <div>
                <label htmlFor="override-label" className="mb-1 block text-xs font-medium text-fg">
                  Label (optional)
                </label>
                <input
                  id="override-label"
                  type="text"
                  maxLength={120}
                  value={overrideLabel}
                  onChange={(e) => setOverrideLabel(e.target.value)}
                  placeholder="e.g. Exempt children's books"
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-line pt-4">
              <button
                type="button"
                disabled={savingOverride}
                onClick={() => setOverrideOpen(false)}
                className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingOverride}
                className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
              >
                {savingOverride ? "Saving…" : "Save override"}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleteOverrideTarget}
        onOpenChange={(open) => { if (!open && !deletingOverride) setDeleteOverrideTarget(null); }}
        title="Delete tax override?"
        description="Future checkouts will fall back to automatic tax rules for this region."
        confirmLabel="Delete"
        danger
        busy={deletingOverride}
        onConfirm={() => void handleDeleteOverride()}
      />

      <ConfirmDialog
        open={!!expireTarget}
        onOpenChange={(open) => { if (!open && !expiringReg) setExpireTarget(null); }}
        title={expireTarget ? `Stop collecting tax in ${formatRegionName(expireTarget.country, expireTarget.state)}?` : "Stop collecting tax?"}
        description="Future checkouts in this region will no longer have tax collected automatically."
        confirmLabel="Confirm"
        danger
        busy={expiringReg}
        onConfirm={() => void handleConfirmExpire()}
      />
    </div>
    </Page>
  );
}
