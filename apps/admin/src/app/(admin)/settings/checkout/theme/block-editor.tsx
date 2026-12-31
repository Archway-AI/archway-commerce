import { Disclosure, SidePanel } from "@archwayai/ui/ui";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight, GripVertical, Plus } from "lucide-react";
import { CheckboxRow, Field, SelectInput, TextInput } from "../../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import { callAdminApi } from "../../../../../components/governed-notice.tsx";
import type { AppView } from "../../../../../lib/engine-types.ts";
import { providerOptions, variantOptions, trafficProblem, blockNames, iconNames, moveBlock, newContent, previewPage, slots, type CheckoutBlock, type Content, type Highlight, type Slot } from "./checkout-blocks.ts";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { ColorField } from "./color-field.tsx";

const options = (names: Record<string, string>) => Object.entries(names).map(([value, label]) => ({ value, label }));

function TextField({ id, label, value, onChange, help }: {
  id: string; label: string; value: string; onChange: (value: string) => void; help?: string;
}) {
  return (
    <Field id={id} label={label} help={help}>
      <TextInput id={id} value={value} onChange={onChange} />
    </Field>
  );
}

function Highlights({ grid, onChange, enabled }: {
  enabled?: ReactNode;
  grid: Extract<Content, { type: "trust_grid" }>; onChange: (value: Content) => void;
}) {
  const set = (index: number, item: Highlight) => onChange({ ...grid, items: grid.items.toSpliced(index, 1, item) });
  return (
    <>
      {grid.items.map((item, i) => (
        <TextField key={i} id={`title-${i}`} label={`${["First", "Second", "Third", "Fourth", "Fifth", "Sixth"][i]} highlight`} value={item.title} onChange={(title) => set(i, { ...item, title })} />
      ))}
      {enabled}
      {grid.items.map((item, i) => {
        const icon = item.icon;
        return (
          <fieldset key={i} className="grid min-w-0 grid-cols-2 gap-2">
            <TextField id={`subtitle-${i}`} label={`Subtitle ${i + 1}`} value={item.subtitle} onChange={(subtitle) => set(i, { ...item, subtitle })} />
            <Field id={`icon-${i}`} label={`Icon ${i + 1}`}>
              <SelectInput id={`icon-${i}`} value={typeof icon === "string" ? icon : "custom"}
                options={[...iconNames.map((value) => ({ value, label: value.replace("-", " ") })), { value: "custom", label: "Store image" }]}
                onChange={(value) => set(i, { ...item, icon: iconNames.find((name) => name === value) ?? { url: "", alt: "" } })} />
            </Field>
            {typeof icon !== "string" && (
              <>
                <TextField id={`icon-url-${i}`} label="Image address" value={icon.url} help="Use HTTPS on a verified store or media domain. Save to preview the image."
                  onChange={(url) => set(i, { ...item, icon: { ...icon, url } })} />
                <TextField id={`icon-alt-${i}`} label="Alternative text" value={icon.alt}
                  onChange={(alt) => set(i, { ...item, icon: { ...icon, alt } })} />
              </>
            )}
            {grid.items.length > 2 && (
              <Button type="button" variant="ghost" size="sm" onClick={() => onChange({ ...grid, items: grid.items.toSpliced(i, 1) })}>
                Remove highlight {i + 1}
              </Button>
            )}
          </fieldset>
        );
      })}
      <Field id="grid-columns" label="Columns">
        <SelectInput id="grid-columns" value={String(grid.columns)} options={options({ 1: "One", 2: "Two" })}
          onChange={(value) => onChange({ ...grid, columns: value === "1" ? 1 : 2 })} />
      </Field>
      <Button type="button" variant="secondary" disabled={grid.items.length >= 6}
        onClick={() => onChange({ ...grid, items: [...grid.items, { icon: "star", title: "", subtitle: "" }] })}>
        Add highlight
      </Button>
    </>
  );
}

function ContentFields({ content, onChange, enabled }: { enabled?: ReactNode; content: Content; onChange: (value: Content) => void }) {
  switch (content.type) {
    case "upsell_offer":
      return (
        <>
          <TextField id="offer-heading" label="Heading" value={content.heading} onChange={heading => onChange({ ...content, heading })} />
          <TextField id="offer-variants" label="Variant IDs" help="Enter up to three IDs separated by commas. Prices and availability come from the catalog."
            value={content.variantIds.join(",")} onChange={value => onChange({ ...content, variantIds: value.split(",").map(id => id.trim()) })} />
          <TextField id="offer-cta" label="Button label" value={content.ctaLabel} onChange={ctaLabel => onChange({ ...content, ctaLabel })} />
        </>
      );
    case "sms_opt_in":
      return (
        <>
          <TextField id="sms-heading" label="Heading" value={content.heading} onChange={heading => onChange({ ...content, heading })} />
          <TextField id="sms-placeholder" label="Phone placeholder" value={content.placeholder} onChange={placeholder => onChange({ ...content, placeholder })} />
          <TextField id="sms-country" label="Default country code" value={content.defaultCountry} onChange={value => onChange({ ...content, defaultCountry: value.toUpperCase() })} />
          <TextField id="sms-disclosure" label="Consent disclosure" help="The shopper must check this box before signing up." value={content.consentCopy} onChange={consentCopy => onChange({ ...content, consentCopy })} />
          <TextField id="sms-list" label="SMS list key" value={content.listKey} onChange={listKey => onChange({ ...content, listKey })} />
          <TextField id="sms-cta" label="Button label" value={content.ctaLabel} onChange={ctaLabel => onChange({ ...content, ctaLabel })} />
        </>
      );
    case "support_launcher":
      return (
        <>
          <TextField id="support-label" label="Link label" value={content.label} onChange={label => onChange({ ...content, label })} />
          <TextField id="support-url" label="Shop help URL" help="Use an HTTPS address on your verified domain." value={content.supportUrl} onChange={supportUrl => onChange({ ...content, supportUrl })} />
        </>
      );
    case "control_holdout":
      return <p className="text-xs text-muted">Shoppers see no content here. Use a holdout to measure a control group.</p>;
    case "quote_card":
      return (
        <>
          <TextField id="quote" label="Quote" value={content.quote} onChange={(quote) => onChange({ ...content, quote })} />
          <TextField id="attribution" label="Attribution" value={content.attribution} onChange={(attribution) => onChange({ ...content, attribution })} />
        </>
      );
    case "callout_banner":
      return (
        <>
          <TextField id="callout-body" label="Message" value={content.body} onChange={(body) => onChange({ ...content, body })} />
          <Field id="tone" label="Tone">
            <SelectInput id="tone" value={content.tone} options={options({ info: "Information", success: "Success", warning: "Warning", neutral: "Neutral" })}
              onChange={(value) => onChange({ ...content, tone: value as typeof content.tone })} />
          </Field>
          <TextField id="callout-title" label="Title" value={content.title} onChange={(title) => onChange({ ...content, title })} />
        </>
      );
    case "rating_banner":
      return (
        <>
          <TextField id="rating-score" label="Score" value={content.score} onChange={(score) => onChange({ ...content, score })} />
          <TextField id="rating-label" label="Rating label" value={content.label} onChange={(label) => onChange({ ...content, label })} />
          <Field id="stars" label="Star style">
            <SelectInput id="stars" value={content.starStyle} options={options({ stars: "Stars", trustpilot: "Square tiles" })}
              onChange={(value) => onChange({ ...content, starStyle: value === "stars" ? "stars" : "trustpilot" })} />
          </Field>
          {([["starColor", "Stars"], ["backgroundColor", "Background"], ["backgroundEndColor", "Gradient end (optional)"],
            ["borderColor", "Border (optional)"], ["textColor", "Text (optional)"]] as const).map(([key, label]) => (
            <ColorField key={key} id={`rating-${key}`} label={label} value={content[key] ?? ""} onChange={(value) => {
              const next = { ...content, [key]: value };
              if (!value && key !== "starColor" && key !== "backgroundColor") delete next[key];
              onChange(next);
            }} />
          ))}
        </>
      );
    case "trust_grid":
      return <Highlights enabled={enabled} grid={content} onChange={onChange} />;
  }
}

function ProviderSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [apps, setApps] = useState<ReturnType<typeof providerOptions> | null>(null);
  const [problem, setProblem] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    async function load() {
      const result = await callAdminApi<{ apps: AppView[] }>("/apps", {}).catch(() => null);
      if (!current) return;
      if (!result?.ok || !result.data) {
        setProblem(result?.error || "Could not load apps.");
        return;
      }
      setApps(providerOptions(result.data.apps));
    }
    void load();
    return () => { current = false; };
  }, [attempt]);
  if (problem) return <>
    <p role="alert" className="text-sm">{problem}</p>
    <Button variant="secondary" onClick={() => { setProblem(""); retry(attempt + 1); }}>Try again</Button>
    <TextField id="app-id" label="Installed app ID" help="Use the UUID of an installed app with order read access." value={value} onChange={onChange} />
  </>;
  if (!apps) return <p role="status">Loading apps…</p>;
  const missing = value && !apps.some(app => app.value === value);
  return <Field id="app-id" label="App" error={missing ? "This app is unavailable. Check its address and order access." : undefined}
    help={!apps.length ? "Install an app with a registered address and order access." : undefined}>
    <SelectInput id="app-id" value={value} onChange={onChange}
      options={[{ value: "", label: "Select an app" }, ...(missing ? [{ value, label: "Unavailable app" }] : []), ...apps]} />
  </Field>;
}

function BlockFields({ block, update, variant, selectVariant, settings, remove }: {
  settings: ReactNode; remove: () => void;
  block: CheckoutBlock; update: (block: CheckoutBlock) => void; variant: number; selectVariant: (index: number) => void;
}) {
  const [ending, setEnding] = useState<"keep" | "remove" | null>(null);
  if ("source" in block) {
    return (
      <>
        <ProviderSelect value={block.appId} onChange={appId => update({ ...block, appId })} />
        {settings}
        <Field id="fallback" label="If the app is unavailable">
          <SelectInput id="fallback" value={block.fallbackBlock?.type ?? ""} options={options({ "": "Show nothing", ...blockNames, callout_banner: "Show a message" })}
            onChange={value => update({ ...block, fallbackBlock: value ? newContent(value as Content["type"]) : undefined })} />
        </Field>
        {block.fallbackBlock && <ContentFields content={block.fallbackBlock} onChange={fallbackBlock => update({ ...block, fallbackBlock })} />}
        <div className="space-y-3">
          <h3 className="text-sm font-medium">For developers</h3>
          <TextField id="app-url" label="Block provider address" help="Use the HTTPS origin registered by the app." value={block.endpointUrl} onChange={endpointUrl => update({ ...block, endpointUrl })} />
          <Field id="app-timeout" label="Time limit in milliseconds" help="From 1 to 800.">
            <TextInput id="app-timeout" type="number" value={String(block.timeoutMs)} onChange={ms => update({ ...block, timeoutMs: Number(ms) })} />
          </Field>
        </div>
      </>
    );
  }
  if ("variants" in block) {
    const index = block.variants[variant] ? variant : 0;
    const current = block.variants[index]!;
    const problem = trafficProblem(block.variants);
    const change = (edit: Partial<typeof current>) => update({ ...block, variants: block.variants.toSpliced(index, 1, { ...current, ...edit }) });
    return (
      <>
        <TextField id="experiment" label="Name" help="Use up to 64 letters, digits, hyphens or underscores. Start with a letter or digit." value={block.experiment.experimentId}
          onChange={(experimentId) => update({ ...block, experiment: { ...block.experiment, experimentId } })} />
        <Field id="variant" label="Variant to edit and preview">
          <SelectInput id="variant" value={String(index)} onChange={(value) => selectVariant(Number(value))}
            options={variantOptions(block.variants.map(v => v.block))} />
        </Field>

        <Field id="weight" label="Traffic (%)" help="Use whole percentages that add up to 100.">
          <input id="weight" type="number" min={1} max={100} step={1} value={current.weight || ""}
            className="h-9 w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 text-sm [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
            onChange={event => change({ weight: Number(event.target.value) })} />
        </Field>
        {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
        <Button type="button" className="w-full" variant="secondary" onClick={() => setEnding("keep")}>
          {current.block.type === "control_holdout" ? "Show nothing to everyone" : "Keep this version for everyone"}
        </Button>
        <Button type="button" className="w-full" variant="secondary" onClick={() => setEnding("remove")}>Remove experiment</Button>
        <Disclosure summary="More" openOnError>
          <div className="space-y-3">
            {settings}
            <ContentFields content={current.block} onChange={(value) => change({ block: value })} />
            <Disclosure summary="For developers" openOnError>
              <TextField id="variant-key" label="Variant key" value={current.variantKey} onChange={(variantKey) => change({ variantKey })} />
            </Disclosure>
          </div>
        </Disclosure>
        {ending && <ConfirmDialog open onOpenChange={open => { if (!open) setEnding(null); }}
          title={ending === "remove" ? `Remove experiment ${block.experiment.experimentId}?` : "End experiment?"}
          description={ending === "remove" ? "Saving will remove the experiment and all its variants from checkout." : "Saving will end the experiment and keep only the selected variant for everyone."}
          confirmLabel={ending === "remove" ? "Remove experiment" : "Keep this version"}
          onConfirm={() => {
            setEnding(null);
            if (ending === "remove") return remove();
            selectVariant(0);
            update({ id: block.id, slot: block.slot, enabled: block.enabled, order: block.order, ...current.block });
          }} />}
      </>
    );
  }
  const { id, slot, enabled, order, experiment, ...content } = block;
  return (
    <>
      <ContentFields enabled={settings} content={content} onChange={(value) => update({
        id, slot, enabled, order, ...value, ...(experiment ? { experiment } : {}),
      })} />
      {content.type !== "trust_grid" && settings}
      {experiment ? (
        <>
          <TextField id="experiment" label="Name" value={experiment.experimentId}
            onChange={(experimentId) => update({ ...block, experiment: { ...experiment, experimentId } })} />
          <TextField id="variant-key" label="Variant key" value={experiment.variantKey}
            onChange={(variantKey) => update({ ...block, experiment: { ...experiment, variantKey } })} />
          <Button type="button" variant="secondary" onClick={() => update({ id, slot, enabled, order, ...content })}>
            Remove experiment details
          </Button>
        </>
      ) : (
        <Disclosure summary="More" openOnError>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={() => update({ ...block, experiment: { experimentId: id, variantKey: block.type === "control_holdout" ? "control" : "treatment" } })}>
              Add experiment details
            </Button>
          {block.type !== "control_holdout" && (
            <Button type="button" variant="secondary" onClick={() => update({
              id, slot, enabled, order, experiment: { experimentId: id },
              variants: [{ block: content, variantKey: "treatment", weight: 50 }, { block: { type: "control_holdout" }, variantKey: "control", weight: 50 }],
            })}>Test against a holdout</Button>
          )}
          </div>
        </Disclosure>
      )}
    </>
  );
}

function experimentTitle(variants: { type: string }[]) {
  return variants.some(v => v.type === "trust_grid") ? "Trust points experiment" : "Block experiment";
}

export function BlockEditor({ compact, manage, page, onEditing, saving, dirty, save, conflict, notice, blocks, setBlocks, onPlacement, variants, selectVariant }: {
  compact: boolean; manage: () => void; page: string;
  onEditing: (active: boolean) => void; saving: boolean; dirty: boolean; save: () => void; conflict: boolean; notice: ReactNode;
  blocks: CheckoutBlock[]; setBlocks: (blocks: CheckoutBlock[]) => void; onPlacement: (slot: Slot) => void;
  variants: Record<string, number>; selectVariant: (id: string, index: number) => void;
}) {
  const [type, setType] = useState<Content["type"] | "app">("rating_banner");
  const [before, setBefore] = useState<CheckoutBlock[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [announcement, announce] = useState("");
  const active = blocks.find((block) => block.id === selected);
  const [dismissed, dismiss] = useState(false);
  const [moving, startMove] = useState<string | null>(null);
  const showOrder = conflict && !active && !dismissed;
  useEffect(() => { onEditing(Boolean(active) || showOrder); }, [active, showOrder, onEditing]);
  function update(next: CheckoutBlock) {
    // A successful save can leave the panel open. Cancel must preserve that save.
    if (!dirty) setBefore(blocks);
    setBlocks(blocks.map(block => block.id === next.id ? next : block));
  }
  function select(block: CheckoutBlock) {
    setBefore(blocks);
    setSelected(block.id);
    onPlacement(block.slot);
  }
  function add() {
    const id = crypto.randomUUID();
    const thankYou = type === "sms_opt_in" || type === "support_launcher";
    const slot: Slot = thankYou ? "thank_you_after_details" : type === "upsell_offer" ? "after_order_summary" : "before_express_checkout";
    const next: CheckoutBlock = {
      ...(type === "app" ? { source: "app" as const, appId: "", endpointUrl: "", timeoutMs: 500 } : newContent(type)),
      id, slot, enabled: true, order: blocks.length,
    };
    setBlocks([...blocks, next].map((block, order) => ({ ...block, order })));
    select(next);
  }
  function move(from: number, to: number) {
    const next = moveBlock(blocks, from, to);
    if (next === blocks) return;
    setBlocks(next);
    announce(`Moved block ${from + 1} to position ${to + 1} of ${blocks.length}.`);
  }
  const remove = () => setBlocks(blocks.filter(block => block.id !== selected));
  const placement = active && (
    <>
      <Field id="placement" label="Placement">
        <SelectInput id="placement" value={active.slot} options={options(slots).filter(({ value }) => {
            const contents = "variants" in active ? active.variants.map(v => v.block) : "source" in active ? [active.fallbackBlock] : [active];
            if ("source" in active && value === "order_status_after_details") return false;
            return contents.every(item => {
              if (item?.type === "support_launcher" || item?.type === "sms_opt_in") return value === "thank_you_after_details";
              return item?.type !== "upsell_offer" || value !== "order_status_after_details";
            });
          })}
          onChange={(slot) => { update({ ...active, slot: slot as Slot }); onPlacement(slot as Slot); }} />
      </Field>
    </>
  );
  const enabled = active && (
      <CheckboxRow id="enabled" label="Enabled" checked={active.enabled} onChange={(enabled) => update({ ...active, enabled })} />
  );
  return (
    <>
      {compact ? (
        <SectionCard title="Blocks on this page" actions={
          <Button variant="secondary" size="sm" disabled={blocks.length >= 10} onClick={manage}>Add block</Button>
        }>
          <ul className="settings-rows divide-y divide-line">
            {blocks.filter(block => previewPage(block.slot) === page).map(block => (
              <li key={block.id}>
                <button className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left hover:bg-hover"
                  type="button" onClick={() => { manage(); select(block); }}>
                  <span className="min-w-0 break-words text-sm font-medium">
                    {"variants" in block ? "Experiment" : "source" in block ? "App block" : block.type === "trust_grid" ? "Trust points" : block.type === "callout_banner" && block.title ? block.title : blockNames[block.type]}
                    {!block.enabled && " · Off"}
                    <span className="block text-[13px] font-normal text-muted">{slots[block.slot]}</span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </SectionCard>
      ) : <SectionCard title="Blocks on this page" description="Drag to reorder or use the arrows. Blocks in each placement follow this order.">
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <Field id="block-type" label={`Block type · ${blocks.length} of 10`}>
              <SelectInput id="block-type" value={type} options={options({ ...blockNames, app: "App block" })} onChange={(value) => setType(value as Content["type"])} />
            </Field>
          </div>
          <Button type="button" disabled={blocks.length >= 10} onClick={add}><Plus size={14} aria-hidden />Add block</Button>
        </div>
        <p role="status" className="sr-only">{announcement}</p>
        <ol className="space-y-1" aria-label="Block order">
          {blocks.map((block, index) => {
            const label = "variants" in block ? "Experiment" : "source" in block ? "App block" : blockNames[block.type];
            return (
              <li key={block.id} className={`flex items-center gap-1 rounded-[var(--radius-sm)] border p-1 ${block.id === selected ? "border-line-strong bg-surface-strong" : "border-line"}`}
                onDragOver={(e) => { if (dragId) e.preventDefault(); }}
                onDrop={(e) => { e.preventDefault(); move(blocks.findIndex((b) => b.id === dragId), index); setDragId(null); }}>
                <span draggable className="cursor-grab p-1 text-muted" aria-hidden
                  onDragStart={(e) => { e.dataTransfer.setData("text/plain", block.id); setDragId(block.id); }} onDragEnd={() => setDragId(null)}>
                  <GripVertical size={15} />
                </span>
                <button type="button" className="min-w-0 flex-1 rounded p-1 text-left hover:bg-hover" onClick={() => select(block)} aria-pressed={block.id === selected}>
                  <span className="block text-sm font-medium">{label}{!block.enabled && " · Off"}</span>
                  <span className="block text-[13px] text-muted">{slots[block.slot]}</span>
                </button>
                <Button type="button" variant="ghost" size="icon" aria-label={`Move ${label} ${index + 1} up`} disabled={!index} onClick={() => move(index, index - 1)}><ArrowUp size={14} /></Button>
                <Button type="button" variant="ghost" size="icon" aria-label={`Move ${label} ${index + 1} down`} disabled={index === blocks.length - 1} onClick={() => move(index, index + 1)}><ArrowDown size={14} /></Button>
              </li>
            );
          })}
        </ol>
      </SectionCard>}
      {showOrder && <SidePanel title="Block order" onClose={() => dismiss(true)}
        footer={<div className="flex w-full justify-end gap-2">
          <Button variant="secondary" onClick={() => dismiss(true)}>Cancel</Button>
          <Button disabled>Save</Button>
        </div>}>
        <div className="space-y-4">
          {notice}
          {blocks.map((block, index) => (
            <div key={block.id} className="flex items-center gap-2">
              <span className="flex-1 text-sm">{"variants" in block ? "Experiment" : "source" in block ? "App block" : block.type === "callout_banner" && block.title ? block.title : blockNames[block.type]}</span>
              {moving === block.id ? <>
                <Button size="icon" variant="secondary" aria-label="Move up" disabled={!index} onClick={() => move(index, index - 1)}><ArrowUp size={14} /></Button>
                <Button size="icon" variant="secondary" aria-label="Move down" disabled={index === blocks.length - 1} onClick={() => move(index, index + 1)}><ArrowDown size={14} /></Button>
              </> : <Button variant="secondary" disabled={blocks.length < 2} onClick={() => startMove(block.id)}>Move</Button>}
              <Button variant="secondary" onClick={() => select(block)}>Edit</Button>
            </div>
          ))}
        </div>
      </SidePanel>}
      {active && (
        <SidePanel recordKey={active.id} onClose={() => setSelected(null)} title={"variants" in active ? experimentTitle(active.variants.map(v => v.block)) : "source" in active ? "App block" : blockNames[active.type]}
          footer={<div className="flex w-full justify-end gap-2">
            <Button variant="secondary" disabled={saving} onClick={() => { if (dirty) setBlocks(before); setSelected(null); }}>Cancel</Button>
            <Button disabled={saving || !dirty || conflict || ("variants" in active && !!trafficProblem(active.variants))} onClick={() => { dismiss(false); save(); }} data-archway-action="cm.checkout.blocks_set">{saving ? "Saving…" : "Save"}</Button>
          </div>}>
          <div className="space-y-4">
            {notice}
            {!("variants" in active) && !("source" in active) && placement}
            <BlockFields block={active} update={update} variant={variants[active.id] ?? 0} selectVariant={(index) => selectVariant(active.id, index)}
              settings={"variants" in active ? <>{placement}{enabled}</> : enabled} remove={remove} />
            {"source" in active && placement}
            {!("variants" in active) && (
              <div className="border-t border-line pt-3">
                <Button type="button" variant="secondary" onClick={remove}>Remove block</Button>
              </div>
            )}
            {dirty && <p className="text-xs text-muted">Save applies all block changes to checkout immediately. Cancel discards edits made in this panel.</p>}
          </div>
        </SidePanel>
      )}
    </>
  );
}
