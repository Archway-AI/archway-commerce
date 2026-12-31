"use client";

import { expandDetails } from "../../../../../components/expand-details.ts";
import { useEffect, useState } from "react";
import { Disclosure, SidePanel } from "@archwayai/ui/ui";
import { Popover, PopoverTrigger, PopoverContent } from "../../../../../components/ui/popover.tsx";
import { CheckboxRow, Field, SaveNotice, SelectInput, TextInput, saveVersioned, useHeldVersions, useSettingsForm } from "../../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import type { ExchangeRateRecord, MarketRecord } from "../../../../../lib/markets.ts";
import type { CheckoutThemeResponse } from "../../../../../lib/settings-types.ts";
import { BlockEditor } from "./block-editor.tsx";
import { trafficProblem, previewPage, type BlocksResponse, type CheckoutBlock } from "./checkout-blocks.ts";
import { Preview, type PreviewPage } from "./checkout-preview.tsx";
import { ColorField } from "./color-field.tsx";
import { buildMarketPreview, defaultPreviewMarketId } from "./market-preview.ts";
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
    <div role="group" aria-label={label} className={`flex max-w-full gap-1 overflow-x-auto ${label === "Customize" ? "border-b border-line" : ""}`}>
      {Object.entries(choices).map(([key, text]) => (
        <Button type="button" key={key} variant="ghost" aria-pressed={value === key} onClick={() => onChange(key)}
          className={`shrink-0 whitespace-nowrap px-2 font-normal aria-pressed:font-medium aria-pressed:text-fg ${label === "Customize" ? "text-sm rounded-none border-x-0! border-t-0! border-b-2! border-transparent aria-pressed:border-b-fg" : "text-[13px] aria-pressed:bg-surface-strong"}` }>{text}</Button>
      ))}
    </div>
  );
}

function ThemeFields({ email, data, values: v, set, errors, show }: {
  email: boolean; data: CheckoutThemeResponse; values: Values; set: (key: keyof Values, value: string) => void;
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
      {!email && <>
      <SectionCard title="Appearance" actions={<Button type="button" size="sm" variant="ghost" className="text-fg! underline" onClick={reset}>Use default</Button>}>
        <p className="mb-3 text-[13px] text-muted">Save applies the theme and email notes immediately. Save blocks separately.</p>
        {!legacy && <div className="grid grid-cols-2 gap-3">
          <Field id="theme-colorScheme" label="Color scheme">
            <SelectInput id="theme-colorScheme" value={v.colorScheme} onChange={scheme}
              options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} />
          </Field>
          <Field id="theme-headerLayout" label="Header layout">
            <SelectInput id="theme-headerLayout" value={v.headerLayout} onChange={value => set("headerLayout", value)}
              options={[{ value: "bar", label: "Bar" }, { value: "inline", label: "Inline" }]} />
          </Field>
        </div>}
        <Field id="theme-fontFamily" label="Font" error={errors.fontFamily}>
          <SelectInput id="theme-fontFamily" value={v.fontFamily} onChange={(x) => set("fontFamily", x)} options={FONTS} />
        </Field>
        {!legacy && (
          <>
            <CheckboxRow id="theme-inputTransparent" label="See-through inputs" checked={v.inputTransparent === "true"}
              onChange={(value) => set("inputTransparent", String(value))} />
            <CheckboxRow id="theme-compactPolicyLinks" label="Show policy links on one line" checked={v.compactPolicyLinks === "true"}
              onChange={(value) => set("compactPolicyLinks", String(value))} />
          </>
        )}
      </SectionCard>
      <SectionCard title="Logo and header">
        <Field id="theme-logoUrl" label="Logo address" help="Use HTTPS on your store’s domain. Save to preview a new logo, or leave blank to show the store name." error={errors.logoUrl}>
          <TextInput id="theme-logoUrl" value={v.logoUrl} onChange={(x) => set("logoUrl", x)} error={errors.logoUrl} placeholder="https://" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field id="theme-logoMaxHeightPx" label="Logo height" help={legacy ? "20 to 64 px" : "20 to 80 px"} error={errors.logoMaxHeightPx}>
            <TextInput type="number" id="theme-logoMaxHeightPx" value={v.logoMaxHeightPx} onChange={value => set("logoMaxHeightPx", value)} error={errors.logoMaxHeightPx} />
          </Field>
          {!legacy && <Field id="theme-logoAlignment" label="Logo alignment">
            <SelectInput id="theme-logoAlignment" value={v.logoAlignment} onChange={value => set("logoAlignment", value)}
              options={[{ value: "left", label: "Left" }, { value: "center", label: "Center" }]} />
          </Field>}
        </div>
        {!legacy && (
          <>
            <Field id="theme-cartLinkStyle" label="Cart link">
              <SelectInput id="theme-cartLinkStyle" value={v.cartLinkStyle} onChange={(value) => set("cartLinkStyle", value)}
                options={[{ value: "text", label: "Text" }, { value: "icon", label: "Bag icon" }, { value: "hidden", label: "Hidden" }]} />
            </Field>
          </>
        )}
      </SectionCard>
      <SectionCard title="Colors">
        <div className="grid grid-cols-2 gap-3">
          {swatch("accentColor", "Buttons and links")}
          {swatch("accentHoverColor", "Buttons on hover")}
        </div>
        <Disclosure summary="More" openOnError ref={expandDetails(["borderRadiusPx", "logoWidthPx", ...Object.keys(palette)].some(key => !!errors[key]))}>
          <div className="mt-3 grid grid-cols-2 gap-3">
            {number("borderRadiusPx", "Corner radius (0 to 16 px)")}
            {!legacy && number("logoWidthPx", "Logo width (40 to 300 px, optional)")}
        {Object.entries(palette).map(([key, label]) => {
          if (legacy && !(key in data.defaultTheme)) return null;
          if (v.headerLayout === "inline" && key.startsWith("header")) return null;
          if (v.inputTransparent === "true" && key === "inputBackgroundColor") return null;
          return swatch(key as ColorKey, label);
        })}
          </div>
        </Disclosure>
      </SectionCard>
      </>}
      {email && <>
        {(["emailHeaderNote", "emailFooterNote"] as const).map((key) => (
          <Field key={key} id={`theme-${key}`} label={key === "emailHeaderNote" ? "Above each email" : "Below each email"}
            error={/cannot hold (a web address|template code)/.test(errors[key] ?? "") ? "Use plain text without links or template code." : errors[key]}>
            <textarea id={`theme-${key}`} value={v[key]} maxLength={280} rows={3} onFocus={() => show("Email")}
              onChange={(e) => set(key, e.target.value)} aria-invalid={errors[key] ? true : undefined} className="aria-invalid:border-danger w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
          </Field>
        ))}
        <p className="text-[13px] text-muted">Use plain text up to 280 characters. Links and template code are not allowed.</p>
      </>}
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
  const [notes, openNotes] = useState<Values | null>(null);
  const [orderConflict, setOrderConflict] = useState(false);
  const [editingBlock, setEditingBlock] = useState(false);
  const [showError, setShowError] = useState(false);
  const [themeRevision, resetDraft] = useState(0);
  const [variants, setVariants] = useState<Record<string, number>>({});
  const { held, onVersion } = useHeldVersions({ theme: data.version, blocks: placements?.version ?? null });
  const initialThemeValues = asValues(data.theme);
  const initialBlocks = placements?.blocks.toSorted((a, b) => a.order - b.order) ?? [];
  const theme = useSettingsForm(initialThemeValues, (current) =>
    saveVersioned("/checkout-theme", "PUT", themeBody(current, held.theme, !("colorScheme" in data.defaultTheme)), "theme", onVersion));
  const blocks = useSettingsForm({ blocks: initialBlocks }, async (current) => {
    for (const block of current.blocks) {
      if ("variants" in block) {
        const problem = trafficProblem(block.variants);
        if (problem) return { kind: "error", message: `${block.experiment.experimentId} · ${problem}`, fields: {} };
      }
    }
    if (held.blocks === null) return { kind: "error", message: "Reload checkout blocks before saving.", fields: {} };
    const result = await saveVersioned("/checkout-blocks", "PUT", { blocks: current.blocks, expectedVersion: held.blocks }, "blocks", onVersion);
    setOrderConflict(result.kind === "conflict");
    return result;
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

  const noteErrors = Object.keys(theme.fieldErrors);
  const inlineNoteError = theme.outcome?.kind === "error" && theme.outcome.message === "Check your email notes." &&
    noteErrors.length > 0 && noteErrors.every(key => (key === "emailHeaderNote" || key === "emailFooterNote") && theme.fieldErrors[key]);
  const savingBlocks = section === "blocks";
  const active = savingBlocks ? blocks : theme;
  const issue = contrastIssue(theme.values);
  const selectedMarket =
    markets.find((m) => m.id === marketId) ?? markets.find((m) => m.primary) ?? markets[0] ?? null;
  const marketPreview = markets.length > 0 ? buildMarketPreview(selectedMarket, shopCurrency, exchangeRates) : null;
  return (
    <div className="@container/customize space-y-3">
      <SaveBar gutter="settings" alwaysVisible guard={blocks.dirty || theme.dirty}
        secondary={
            <div className="flex shrink-0 items-center gap-1" role="group" aria-label="History">
              <Popover>
                <PopoverTrigger asChild><Button type="button" size="sm" variant="secondary">History</Button></PopoverTrigger>
                <PopoverContent className="w-52 text-sm">
                  This session · {section === "blocks" ? "Blocks" : "Look and email notes"}<br />
                  Undo · {section === "blocks" ? blocksHistory.past.length : themeHistory.past.length}<br />
                  Redo · {section === "blocks" ? blocksHistory.future.length : themeHistory.future.length}
                </PopoverContent>
              </Popover>
              <button
                type="button"
                aria-label="Undo"
                title="Undo"
                disabled={!canUndo}
                onClick={handleUndo}
                className="inline-flex h-8 items-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50"
              >
                Undo
              </button>
              <button
                type="button"
                aria-label="Redo"
                title="Redo"
                disabled={!canRedo}
                onClick={handleRedo}
                className="inline-flex h-8 items-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50"
              >
                Redo
              </button>
            </div>
        }
        dirty={active.dirty} saving={blocks.busy || theme.busy} onSave={active.submit} onDiscard={() => {
        if (savingBlocks) {
          setVariants({});
          setBlocksHistory(createHistory(blocks.base.blocks));
        } else {
          resetDraft(themeRevision + 1);
          setThemeHistory(createHistory(theme.base));
        }
        if (savingBlocks) setOrderConflict(false);
        active.discard();
      }}
        note={savingBlocks ? "Save applies all block changes to checkout immediately." : "Save applies the theme and email notes immediately. Save blocks separately."} action={savingBlocks ? "cm.checkout.blocks_set" : "cm.checkout.theme_set"} />
      {theme.outcome && !notes && (
        <div aria-label="Theme save" role="group">
          <p className="mb-1 text-xs font-semibold">Theme</p>
          <SaveNotice outcome={theme.outcome} onReload={() => { resetDraft(themeRevision + 1); theme.reload(); }} />
        </div>
      )}
      {(blocks.outcome || orderConflict) && !editingBlock && (
        <div aria-label="Block save" role="group">
          <p className="mb-1 text-xs font-semibold">Checkout blocks</p>
          <SaveNotice outcome={orderConflict ? { kind: "conflict" } : blocks.outcome} onReload={() => { setVariants({}); setOrderConflict(false); blocks.reload(); }} />
        </div>
      )}
      {!placements && <p role="alert" className="banner banner-err">Checkout blocks could not load. Reload to edit blocks. You can still edit the theme.</p>}
      <div className="grid items-start gap-4 @min-[43rem]/customize:grid-cols-[minmax(17rem,1fr)_minmax(0,2fr)]">
        <div id="checkout-editor" className="min-w-0 scroll-mt-20 space-y-3">
          <div className="flex items-center gap-2">
            <div className="min-w-0 grow">
              <Choices label="Customize" value={notes ? "email" : section} onChange={value => {
                if (value === "email") { openNotes(theme.values); show("Email"); }
                else select(value);
              }} choices={{ theme: "Look", ...(placements ? { blocks: blocks.dirty && section !== "blocks" ? "Blocks •" : "Blocks" } : {}), email: "Email notes" }} />
            </div>
            <a href="#checkout-preview" className="text-[13px] font-medium underline @min-[43rem]/customize:hidden">Preview</a>
          </div>
          {section !== "blocks" && <ThemeFields email={false} key={themeRevision} data={data} values={theme.values} set={setThemeField} errors={theme.fieldErrors} show={show} />}
          {notes && <SidePanel title="Email notes" onClose={() => openNotes(null)}
            footer={<div className="flex w-full justify-end gap-2">
              <Button variant="secondary" disabled={theme.busy} onClick={() => {
                if (theme.dirty) {
                  const next = { ...theme.values, emailHeaderNote: notes.emailHeaderNote, emailFooterNote: notes.emailFooterNote };
                  theme.set("emailHeaderNote", next.emailHeaderNote);
                  theme.set("emailFooterNote", next.emailFooterNote);
                  setThemeHistory(h => pushHistory(h, next));
                }
                openNotes(null);
              }}>Cancel</Button>
              <Button disabled={theme.busy || !theme.dirty} data-archway-action="cm.checkout.theme_set" onClick={theme.submit}>{theme.busy ? "Saving…" : "Save"}</Button>
            </div>}>
            <div className="space-y-4">
              <ThemeFields email data={data} values={theme.values} set={(key, value) => {
                if (!theme.dirty) openNotes(theme.values);
                setThemeField(key, value);
              }} errors={theme.fieldErrors} show={show} />
              <p className="text-[13px] text-muted">Save applies the theme and email notes immediately.</p>
              <SaveNotice outcome={inlineNoteError ? null : theme.outcome} onReload={() => { openNotes(null); resetDraft(themeRevision + 1); theme.reload(); }} />
            </div>
          </SidePanel>}
          {placements && (
            <BlockEditor compact={section === "theme"} manage={() => select("blocks")} page={page} onEditing={setEditingBlock} saving={blocks.busy} dirty={blocks.dirty} save={blocks.submit}
              conflict={orderConflict || blocks.outcome?.kind === "conflict"}
              notice={orderConflict || blocks.outcome?.kind === "conflict" ? (
                <div role="alert" className="space-y-4 text-sm">
                  <p className="flex items-center gap-2 text-[13px] text-muted"><span className="size-1.5 rounded-full bg-warning" />Checkout blocks changed</p>
                  <p>Reload the latest blocks before applying your order. Reload discards your block edits.</p>
                  <Button className="w-full" variant="secondary" onClick={() => { setVariants({}); setOrderConflict(false); blocks.reload(); }}>Reload</Button>
                </div>
              ) : blocks.outcome && <>
                <SaveNotice outcome={orderConflict ? { kind: "conflict" } : blocks.outcome} onReload={() => { setVariants({}); setOrderConflict(false); blocks.reload(); }} />
              </>}
              blocks={blocks.values.blocks} setBlocks={setBlocksTracked}
              onPlacement={(slot) => show(previewPage(slot))} variants={variants} selectVariant={(id, index) => setVariants({ ...variants, [id]: index })} />

          )}
        </div>
        <div id="checkout-preview" className="min-w-0 scroll-mt-20 space-y-2 @min-[43rem]/customize:sticky @min-[43rem]/customize:top-16">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div id="preview-page" className="min-w-0">
              <Choices label="Preview page" value={page} onChange={value => show(value as PreviewPage)}
                choices={{ Checkout: "Checkout", "Thank you": "Thank you", "Order status": "Order status", Email: "Email" }} />
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {markets.length > 0 && <div className="flex min-w-0 items-center gap-1 rounded border border-line bg-surface pl-2">
                <label htmlFor="preview-market" className="text-[13px] text-dim">Market</label>
                <div className="w-36 [&_button]:truncate [&_button]:border-0 [&_button]:text-[13px] [&_button]:font-medium">
                  <SelectInput id="preview-market" value={selectedMarket?.id ?? ""} onChange={setMarketId}
                    options={markets.map(m => ({ value: m.id, label: m.name }))} />
                </div>
              </div>}
              <div role="group" aria-label="Preview device" className="inline-flex gap-1">
                {(["desktop", "mobile"] as const).map(value => (
                  <button key={value} type="button" aria-label={value === "desktop" ? "Desktop preview" : "Mobile preview"}
                    aria-pressed={device === value} onClick={() => setDevice(value)}
                    className="rounded px-2 py-1 text-[13px] capitalize text-muted aria-pressed:font-medium aria-pressed:bg-surface-strong aria-pressed:text-fg">{value}</button>
                ))}
              </div>
            </div>
            <a href="#checkout-editor" className="text-[13px] font-medium underline @min-[43rem]/customize:hidden">Edit</a>
          </div>
          {issue && <p role="alert" className="banner banner-warn">{issue}</p>}
          <div className="@min-[43rem]/customize:max-h-[calc(100dvh-12rem)] @min-[43rem]/customize:overflow-y-auto">
            <div className={device === "mobile" ? "mx-auto w-full max-w-[390px] rounded-[var(--radius-lg)] border-4 border-line-strong p-1 shadow-sm" : ""}>
              <Preview v={theme.values} shopName={shopName} savedLogo={data.theme.logoUrl} page={page} showError={showError}
                blocks={blocks.values.blocks} savedBlocks={placements?.blocks ?? []} variants={variants} marketPreview={marketPreview} />
            </div>
          </div>
          <p className="text-xs text-muted">
            Sample order. No payments or discounts are applied.
            {marketPreview?.summaryNote ? ` Previewing ${marketPreview.summaryNote}.` : ""}
          </p>
          {page === "Checkout" && <CheckboxRow id="sample-error" checked={showError} onChange={setShowError} label="Show a sample error" />}
        </div>
      </div>
    </div>
  );
}
