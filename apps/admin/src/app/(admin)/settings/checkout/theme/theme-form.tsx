"use client";

import { useEffect, useState } from "react";
import { Monitor, Redo2, Smartphone, Undo2 } from "lucide-react";
import { CheckboxRow, Field, SaveNotice, SelectInput, TextInput, saveVersioned, useHeldVersions, useSettingsForm } from "../../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import type { ExchangeRateRecord, MarketRecord } from "../../../../../lib/markets.ts";
import type { CheckoutThemeResponse } from "../../../../../lib/settings-types.ts";
import { BlockEditor } from "./block-editor.tsx";
import { previewPage, type BlocksResponse, type CheckoutBlock } from "./checkout-blocks.ts";
import { Preview, type PreviewPage } from "./checkout-preview.tsx";
import { ColorField } from "./color-field.tsx";
import { buildMarketPreview, defaultPreviewMarketId, marketOptionLabel } from "./market-preview.ts";
import { createHistory, pushHistory, redoHistory, undoHistory, type HistoryState } from "./theme-history.ts";
import { asValues, contrastIssue, FONTS, themeBody, type ColorKey, type Values } from "./theme-model.ts";

export { Preview };
export { inkOn } from "./theme-model.ts";

const palette: Partial<Record<ColorKey, string>> = {
  textColor: "Text", mutedTextColor: "Muted text", backgroundColor: "Page background", summaryPanelColor: "Summary panel",
  linkColor: "Links", errorColor: "Errors", inputBackgroundColor: "Input background", inputBorderColor: "Input border",
  secondaryButtonColor: "Secondary button", secondaryButtonBorderColor: "Secondary border",
  headerBackgroundColor: "Header background", headerTextColor: "Header text",
};

const darkFallback = {
  backgroundColor: "#17191C", summaryPanelColor: "#25282B", headerBackgroundColor: "#17191C",
  headerTextColor: "#FFFFFF", textColor: "#FFFFFF", mutedTextColor: "#A3A3A3", errorColor: "#FF8585",
  inputBackgroundColor: "#1C1C1C", inputBorderColor: "#383838", secondaryButtonColor: "#333333",
  secondaryButtonBorderColor: "#525252", linkColor: "#FFFFFF",
};

function Choices({ label, value, choices, onChange }: {
  label: string; value: string; choices: Record<string, string>; onChange: (value: string) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex gap-1 rounded-[var(--radius-md)] bg-surface-strong p-1">
      {Object.entries(choices).map(([key, text]) => (
        <Button type="button" key={key} variant="ghost" aria-pressed={value === key} onClick={() => onChange(key)}
          className="flex-1 aria-pressed:bg-surface aria-pressed:shadow-sm">{text}</Button>
      ))}
    </div>
  );
}

function ThemeFields({ data, values: v, set, errors, show }: {
  data: CheckoutThemeResponse; values: Values; set: (key: keyof Values, value: string) => void;
  errors: Record<string, string>; show: (page: PreviewPage) => void;
}) {
  const legacy = !("colorScheme" in data.defaultTheme);
  const defaults = asValues(data.defaultTheme);
  const [palettes, setPalettes] = useState<Record<string, Partial<Values>>>({});
  function scheme(next: string) {
    if (next === v.colorScheme) return;
    const dark = data.darkTheme ? asValues(data.darkTheme) : { ...defaults, ...darkFallback };
    const source = palettes[next] ?? (next === "dark" ? dark : defaults);
    setPalettes({ ...palettes, [v.colorScheme]: v });
    set("colorScheme", next);
    for (const key of Object.keys(palette) as ColorKey[]) set(key, source[key] ?? defaults[key]);
  }
  function reset() {
    setPalettes({});
    for (const key of Object.keys(defaults) as (keyof Values)[]) set(key, defaults[key]);
  }
  function swatch(key: ColorKey, label: string) {
    return <ColorField key={key} id={`theme-${key}`} label={label} value={v[key]} onChange={(value) => set(key, value)} error={errors[key]} />;
  }
  function number(key: "logoMaxHeightPx" | "logoWidthPx" | "borderRadiusPx", label: string) {
    return (
      <Field id={`theme-${key}`} label={label} error={errors[key]}>
        <TextInput type="number" id={`theme-${key}`} value={v[key]} onChange={(value) => set(key, value)} error={errors[key]} />
      </Field>
    );
  }
  return (
    <>
      <SectionCard title="Appearance" actions={<Button type="button" size="sm" variant="ghost" onClick={reset}>Reset to default</Button>}>
        {!legacy && (
          <>
            <Choices label="Color scheme" value={v.colorScheme} choices={{ light: "Light", dark: "Dark" }} onChange={scheme} />
            <Choices label="Header layout" value={v.headerLayout} choices={{ bar: "Bar", inline: "Inline" }} onChange={(value) => set("headerLayout", value)} />
            <CheckboxRow id="theme-inputTransparent" label="Transparent inputs" checked={v.inputTransparent === "true"}
              onChange={(value) => set("inputTransparent", String(value))} />
            <CheckboxRow id="theme-compactPolicyLinks" label="Combine policy links" checked={v.compactPolicyLinks === "true"}
              onChange={(value) => set("compactPolicyLinks", String(value))} />
          </>
        )}
        <Field id="theme-fontFamily" label="Font" error={errors.fontFamily}>
          <SelectInput id="theme-fontFamily" value={v.fontFamily} onChange={(x) => set("fontFamily", x)} options={FONTS} />
        </Field>
        {number("borderRadiusPx", "Corner radius (0 to 16 px)")}
      </SectionCard>
      <SectionCard title="Logo and header">
        <Field id="theme-logoUrl" label="Logo address" help="Use HTTPS on your store’s domain. Save to preview a new logo, or leave blank to show the store name." error={errors.logoUrl}>
          <TextInput id="theme-logoUrl" value={v.logoUrl} onChange={(x) => set("logoUrl", x)} error={errors.logoUrl} placeholder="https://" />
        </Field>
        {number("logoMaxHeightPx", legacy ? "Logo height (20 to 64 px)" : "Maximum height (20 to 80 px)")}
        {!legacy && (
          <>
            {number("logoWidthPx", "Width (40 to 300 px, optional)")}
            <Choices label="Logo alignment" value={v.logoAlignment} choices={{ left: "Left", center: "Center" }} onChange={(value) => set("logoAlignment", value)} />
            <Field id="theme-cartLinkStyle" label="Cart link">
              <SelectInput id="theme-cartLinkStyle" value={v.cartLinkStyle} onChange={(value) => set("cartLinkStyle", value)}
                options={[{ value: "text", label: "Text" }, { value: "icon", label: "Bag icon" }, { value: "hidden", label: "Hidden" }]} />
            </Field>
          </>
        )}
      </SectionCard>
      <SectionCard title="Colors" description="Choose a color or enter a six-digit hex value.">
        {swatch("accentColor", legacy ? "Buttons and links" : "Primary button")}
        {swatch("accentHoverColor", "Buttons on hover")}
        {Object.entries(palette).map(([key, label]) => {
          if (legacy && !(key in data.defaultTheme)) return null;
          if (v.headerLayout === "inline" && key.startsWith("header")) return null;
          if (v.inputTransparent === "true" && key === "inputBackgroundColor") return null;
          return swatch(key as ColorKey, label);
        })}
      </SectionCard>
      <SectionCard title="Email notes" description="Use plain text up to 280 characters. Links and template code are not allowed.">
        {(["emailHeaderNote", "emailFooterNote"] as const).map((key) => (
          <Field key={key} id={`theme-${key}`} label={key === "emailHeaderNote" ? "Above the email" : "Below the email"} error={errors[key]}>
            <textarea id={`theme-${key}`} value={v[key]} maxLength={280} rows={2} onFocus={() => show("Email")}
              onChange={(e) => set(key, e.target.value)} aria-invalid={errors[key] ? true : undefined} className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
          </Field>
        ))}
      </SectionCard>
    </>
  );
}

export function ThemeForm({ data, placements, shopName = "Your store", initialPage = "Checkout", markets = [], exchangeRates = [], shopCurrency = "USD" }: {
  data: CheckoutThemeResponse; placements: BlocksResponse | null; shopName?: string; initialPage?: PreviewPage;
  markets?: MarketRecord[]; exchangeRates?: ExchangeRateRecord[]; shopCurrency?: string;
}) {
  const [page, show] = useState<PreviewPage>(initialPage);
  const [device, setDevice] = useState<"desktop" | "mobile">("desktop");
  const [marketId, setMarketId] = useState<string>(() => defaultPreviewMarketId(markets));
  const [section, select] = useState("theme");
  const [showError, setShowError] = useState(false);
  const [themeRevision, resetDraft] = useState(0);
  const [variants, setVariants] = useState<Record<string, number>>({});
  const { held, onVersion } = useHeldVersions({ theme: data.version, blocks: placements?.version ?? null });
  const initialThemeValues = asValues(data.theme);
  const initialBlocks = placements?.blocks.toSorted((a, b) => a.order - b.order) ?? [];
  const theme = useSettingsForm(initialThemeValues, (current) =>
    saveVersioned("/checkout-theme", "PUT", themeBody(current, held.theme, !("colorScheme" in data.defaultTheme)), "theme", onVersion));
  const blocks = useSettingsForm({ blocks: initialBlocks }, async (current) => {
    if (held.blocks === null) return { kind: "error", message: "Reload checkout blocks before saving.", fields: {} };
    return saveVersioned("/checkout-blocks", "PUT", { blocks: current.blocks, expectedVersion: held.blocks }, "blocks", onVersion);
  });
  const [themeHistory, setThemeHistory] = useState<HistoryState<Values>>(() => createHistory(initialThemeValues));
  const [blocksHistory, setBlocksHistory] = useState<HistoryState<CheckoutBlock[]>>(() => createHistory(initialBlocks));

  function setThemeField(key: keyof Values, value: string) {
    const next = { ...theme.values, [key]: value };
    theme.set(key, value);
    setThemeHistory((h) => pushHistory(h, next));
  }

  function applyThemeSnapshot(snapshot: Values) {
    for (const key of Object.keys(snapshot) as (keyof Values)[]) {
      theme.set(key, snapshot[key]);
    }
  }

  function setBlocksTracked(next: CheckoutBlock[]) {
    blocks.set("blocks", next);
    setBlocksHistory((h) => pushHistory(h, next));
  }

  const canUndo = section === "blocks" ? blocksHistory.past.length > 0 : themeHistory.past.length > 0;
  const canRedo = section === "blocks" ? blocksHistory.future.length > 0 : themeHistory.future.length > 0;

  function handleUndo() {
    if (section === "blocks") {
      setBlocksHistory((h) => {
        const next = undoHistory(h);
        if (next !== h) blocks.set("blocks", next.present);
        return next;
      });
    } else {
      setThemeHistory((h) => {
        const next = undoHistory(h);
        if (next !== h) applyThemeSnapshot(next.present);
        return next;
      });
    }
  }

  function handleRedo() {
    if (section === "blocks") {
      setBlocksHistory((h) => {
        const next = redoHistory(h);
        if (next !== h) blocks.set("blocks", next.present);
        return next;
      });
    } else {
      setThemeHistory((h) => {
        const next = redoHistory(h);
        if (next !== h) applyThemeSnapshot(next.present);
        return next;
      });
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if ((key === "z" && e.shiftKey) || key === "y") {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const savingBlocks = blocks.dirty && (!theme.dirty || section === "blocks");
  const active = savingBlocks ? blocks : theme;
  const issue = contrastIssue(theme.values);
  const selectedMarket =
    markets.find((m) => m.id === marketId) ?? markets.find((m) => m.primary) ?? markets[0] ?? null;
  const marketPreview = markets.length > 0 ? buildMarketPreview(selectedMarket, shopCurrency, exchangeRates) : null;
  return (
    <div className="@container/customize space-y-3">
      <SaveBar gutter="settings" dirty={active.dirty} saving={blocks.busy || theme.busy} onSave={active.submit} onDiscard={() => {
        if (savingBlocks) {
          setVariants({});
          setBlocksHistory(createHistory(blocks.base.blocks));
        } else {
          resetDraft(themeRevision + 1);
          setThemeHistory(createHistory(theme.base));
        }
        active.discard();
      }}
        note={savingBlocks ? "Blocks only" : "Theme only"} action={savingBlocks ? "cm.checkout.blocks_set" : "cm.checkout.theme_set"} />
      {theme.outcome && (
        <div aria-label="Theme save" role="group">
          <p className="mb-1 text-xs font-semibold">Theme</p>
          <SaveNotice outcome={theme.outcome} onReload={() => { resetDraft(themeRevision + 1); theme.reload(); }} />
        </div>
      )}
      {blocks.outcome && (
        <div aria-label="Block save" role="group">
          <p className="mb-1 text-xs font-semibold">Checkout blocks</p>
          <SaveNotice outcome={blocks.outcome} onReload={() => { setVariants({}); blocks.reload(); }} />
        </div>
      )}
      {!placements && <p role="alert" className="banner banner-err">Checkout blocks could not load. Reload to edit blocks. You can still edit the theme.</p>}
      <div className="grid items-start gap-4 @min-[45rem]/customize:grid-cols-[minmax(17rem,2fr)_minmax(0,3fr)]">
        <div id="checkout-editor" className="min-w-0 scroll-mt-20 space-y-3">
          <div className="flex items-center gap-2">
            {placements && <div className="min-w-0 grow">
              <Choices label="Customize" value={section} onChange={select} choices={{ theme: theme.dirty ? "Theme •" : "Theme", blocks: blocks.dirty ? "Blocks •" : "Blocks" }} />
            </div>}
            <div className="flex shrink-0 items-center gap-1" role="group" aria-label="History">
              <button
                type="button"
                aria-label="Undo"
                title="Undo"
                disabled={!canUndo}
                onClick={handleUndo}
                className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] border border-line bg-surface text-fg hover:bg-hover disabled:opacity-40"
              >
                <Undo2 className="size-3.5" aria-hidden />
              </button>
              <button
                type="button"
                aria-label="Redo"
                title="Redo"
                disabled={!canRedo}
                onClick={handleRedo}
                className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] border border-line bg-surface text-fg hover:bg-hover disabled:opacity-40"
              >
                <Redo2 className="size-3.5" aria-hidden />
              </button>
            </div>
            <a href="#checkout-preview" className="text-xs font-medium underline @min-[45rem]/customize:hidden">Preview</a>
          </div>
          {section === "blocks" && placements ? (
            <BlockEditor blocks={blocks.values.blocks} setBlocks={setBlocksTracked}
              onPlacement={(slot) => show(previewPage(slot))} variants={variants} selectVariant={(id, index) => setVariants({ ...variants, [id]: index })} />
          ) : (
            <ThemeFields key={themeRevision} data={data} values={theme.values} set={setThemeField} errors={theme.fieldErrors} show={show} />
          )}
        </div>
        <div id="checkout-preview" className="min-w-0 scroll-mt-20 space-y-2 @min-[45rem]/customize:sticky @min-[45rem]/customize:top-16">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="preview-page" className="shrink-0 text-sm font-semibold">Live preview</label>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <div role="group" aria-label="Preview device" className="inline-flex rounded-[var(--radius-sm)] border border-line bg-surface p-0.5">
                <button
                  type="button"
                  aria-label="Desktop preview"
                  aria-pressed={device === "desktop"}
                  onClick={() => setDevice("desktop")}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium ${device === "desktop" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"}`}
                >
                  <Monitor className="size-3.5" aria-hidden />
                  <span className="hidden sm:inline">Desktop</span>
                </button>
                <button
                  type="button"
                  aria-label="Mobile preview"
                  aria-pressed={device === "mobile"}
                  onClick={() => setDevice("mobile")}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium ${device === "mobile" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"}`}
                >
                  <Smartphone className="size-3.5" aria-hidden />
                  <span className="hidden sm:inline">Mobile</span>
                </button>
              </div>
              {markets.length > 0 && (
                <div className="min-w-0 max-w-48">
                  <label htmlFor="preview-market" className="sr-only">Preview market</label>
                  <SelectInput
                    id="preview-market"
                    value={selectedMarket?.id ?? ""}
                    onChange={setMarketId}
                    options={markets.map((m) => ({ value: m.id, label: marketOptionLabel(m) }))}
                  />
                </div>
              )}
              <div className="min-w-0 max-w-44">
                <SelectInput id="preview-page" value={page} onChange={(value) => show(value as PreviewPage)}
                  options={["Checkout", "Thank you", "Order status", "Email"].map((value) => ({ value, label: value }))} />
              </div>
            </div>
            <a href="#checkout-editor" className="text-xs font-medium underline @min-[45rem]/customize:hidden">Edit</a>
          </div>
          {issue && <p role="alert" className="banner banner-warn">{issue}</p>}
          <div className="@min-[45rem]/customize:max-h-[calc(100dvh-12rem)] @min-[45rem]/customize:overflow-y-auto">
            <div className={device === "mobile" ? "mx-auto w-full max-w-[390px] rounded-[var(--radius-lg)] border-4 border-line-strong p-1 shadow-sm" : ""}>
              <Preview v={theme.values} shopName={shopName} savedLogo={data.theme.logoUrl} page={page} showError={showError}
                blocks={blocks.values.blocks} savedBlocks={placements?.blocks ?? []} variants={variants} marketPreview={marketPreview} />
            </div>
          </div>
          {page === "Checkout" && (
            <CheckboxRow id="sample-error" checked={showError} onChange={setShowError} label="Show a sample error" />
          )}
          <p className="text-xs text-muted">
            Sample order. No payments or discounts are applied.
            {marketPreview?.summaryNote ? ` Previewing ${marketPreview.summaryNote}.` : ""}
          </p>
        </div>
      </div>
    </div>
  );
}
