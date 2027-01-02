import { useState } from "react";
import { ArrowDown, ArrowUp, GripVertical, Plus } from "lucide-react";
import { CheckboxRow, Field, SelectInput, TextInput } from "../../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { experimentConfirmation, trafficProblem, type ExperimentChoice } from "./experiment-confirmation.ts";
import { allowedSlotsForBlock, blockNames, iconNames, moveBlock, newContent, slots, upsellOfferModes, type CheckoutBlock, type Content, type Highlight, type Slot, type UpsellOfferMode } from "./checkout-blocks.ts";
import { ColorField } from "./color-field.tsx";
import { UpsellVariantPicker } from "./upsell-variant-picker.tsx";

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

function Highlights({ grid, onChange }: {
  grid: Extract<Content, { type: "trust_grid" }>; onChange: (value: Content) => void;
}) {
  const set = (index: number, item: Highlight) => onChange({ ...grid, items: grid.items.toSpliced(index, 1, item) });
  return (
    <>
      <Field id="grid-columns" label="Columns">
        <SelectInput id="grid-columns" value={String(grid.columns)} options={options({ 1: "One", 2: "Two" })}
          onChange={(value) => onChange({ ...grid, columns: value === "1" ? 1 : 2 })} />
      </Field>
      {grid.items.map((item, i) => {
        const icon = item.icon;
        return (
          <fieldset key={i} className="min-w-0 space-y-2 border-t border-line">
            <legend className="pr-2 text-xs font-semibold">Highlight {i + 1}</legend>
            <Field id={`icon-${i}`} label="Icon">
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
            <TextField id={`title-${i}`} label="Title" value={item.title} onChange={(title) => set(i, { ...item, title })} />
            <TextField id={`subtitle-${i}`} label="Subtitle" value={item.subtitle} onChange={(subtitle) => set(i, { ...item, subtitle })} />
            {grid.items.length > 2 && (
              <Button type="button" variant="ghost" size="sm" onClick={() => onChange({ ...grid, items: grid.items.toSpliced(i, 1) })}>
                Remove highlight {i + 1}
              </Button>
            )}
          </fieldset>
        );
      })}
      <Button type="button" variant="secondary" disabled={grid.items.length >= 6}
        onClick={() => onChange({ ...grid, items: [...grid.items, { icon: "star", title: "", subtitle: "" }] })}>
        Add highlight
      </Button>
    </>
  );
}

function ContentFields({ content, onChange }: { content: Content; onChange: (value: Content, nextSlot?: Slot) => void }) {
  switch (content.type) {
    case "upsell_offer":
      return (
        <>
          <Field
            id="offer-mode"
            label="Offer mode"
            help="One-click order amend charges the buyer's saved Stripe payment method on the thank-you page without re-entering card details."
          >
            <SelectInput
              id="offer-mode"
              value={content.mode ?? "new_checkout"}
              options={options(upsellOfferModes)}
              onChange={(value) => {
                const mode = value === "one_click_order_amend" ? "one_click_order_amend" : "new_checkout" as UpsellOfferMode;
                onChange(
                  { ...content, mode },
                  mode === "one_click_order_amend" ? "thank_you_after_details" : undefined,
                );
              }}
            />
          </Field>
          <TextField id="offer-heading" label="Heading" value={content.heading} onChange={heading => onChange({ ...content, heading })} />
          <UpsellVariantPicker
            variantIds={content.variantIds}
            onChange={(variantIds) => onChange({ ...content, variantIds })}
          />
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
          <Field id="tone" label="Tone">
            <SelectInput id="tone" value={content.tone} options={options({ info: "Information", success: "Success", warning: "Warning", neutral: "Neutral" })}
              onChange={(value) => onChange({ ...content, tone: value as typeof content.tone })} />
          </Field>
          <TextField id="callout-title" label="Title" value={content.title} onChange={(title) => onChange({ ...content, title })} />
          <TextField id="callout-body" label="Message" value={content.body} onChange={(body) => onChange({ ...content, body })} />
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
      return <Highlights grid={content} onChange={onChange} />;
  }
}

function BlockFields({ block, update, onPlacement, variant, selectVariant, remove }: {
  remove: () => void;
  block: CheckoutBlock; update: (block: CheckoutBlock) => void; onPlacement: (slot: Slot) => void; variant: number; selectVariant: (index: number) => void;
}) {
  const [choice, setChoice] = useState<ExperimentChoice | null>(null);
  const index = "variants" in block && block.variants[variant] ? variant : 0;
  // Undo or a different selection must not carry a confirmation into another draft.
  if (choice && (choice.block !== block || choice.variant !== index)) setChoice(null);
  if ("source" in block) {
    return (
      <>
        <TextField id="app-id" label="Installed app ID" help="Use the UUID of an installed app with order read access." value={block.appId} onChange={appId => update({ ...block, appId })} />
        <TextField id="app-url" label="Block provider URL" help="Use the HTTPS origin registered by the app." value={block.endpointUrl} onChange={endpointUrl => update({ ...block, endpointUrl })} />
        <Field id="app-timeout" label="Timeout in milliseconds" help="Use 1 to 800 milliseconds.">
          <TextInput id="app-timeout" type="number" value={String(block.timeoutMs)} onChange={ms => update({ ...block, timeoutMs: Number(ms) })} />
        </Field>
        <Field id="fallback" label="If the app is unavailable">
          <SelectInput id="fallback" value={block.fallbackBlock?.type ?? ""} options={options({ "": "Show nothing", ...blockNames })}
            onChange={value => update({ ...block, fallbackBlock: value ? newContent(value as Content["type"]) : undefined })} />
        </Field>
        {block.fallbackBlock && (
          <ContentFields
            content={block.fallbackBlock}
            onChange={(fallbackBlock, nextSlot) => {
              update({ ...block, slot: nextSlot ?? block.slot, fallbackBlock });
              if (nextSlot) onPlacement(nextSlot);
            }}
          />
        )}
      </>
    );
  }
  if ("variants" in block) {
    const current = block.variants[index]!;
    const problem = trafficProblem(block.variants);
    const keep = () => {
      selectVariant(0);
      update({ id: block.id, slot: block.slot, enabled: block.enabled, order: block.order, ...current.block });
    };
    const change = (edit: Partial<typeof current>, nextSlot?: Slot) => {
      update({ ...block, slot: nextSlot ?? block.slot, variants: block.variants.toSpliced(index, 1, { ...current, ...edit }) });
      if (nextSlot) onPlacement(nextSlot);
    };
    return (
      <>
        <TextField id="experiment" label="Experiment ID" value={block.experiment.experimentId}
          onChange={(experimentId) => update({ ...block, experiment: { ...block.experiment, experimentId } })} />
        <Field id="variant" label="Variant to edit and preview">
          <SelectInput id="variant" value={String(index)} onChange={(value) => selectVariant(Number(value))}
            options={block.variants.map((v, index) => ({ value: String(index), label: `${v.variantKey} · ${v.weight}%` }))} />
        </Field>
        <TextField id="variant-key" label="Variant key" value={current.variantKey} onChange={(variantKey) => change({ variantKey })} />
        <Field id="weight" label="Traffic (%)" help="Use whole percentages that total 100 across variants.">
          <TextInput id="weight" type="number" value={String(current.weight)} onChange={(value) => change({ weight: Number(value) })} />
        </Field>
        {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
        <ContentFields content={current.block} onChange={(value, nextSlot) => change({ block: value }, nextSlot)} />
        <Button type="button" variant="secondary" onClick={event => setChoice({ action: "keep", block, variant: index, trigger: event.currentTarget })}>
          {block.enabled && current.block.type === "control_holdout" ? "Hide this block for everyone" : "Keep this variant"}
        </Button>
        <Button type="button" variant="destructive-outline" onClick={event => setChoice({ action: "remove", block, variant: index, trigger: event.currentTarget })}>
          Remove experiment
        </Button>
        {choice && <ConfirmDialog open danger {...experimentConfirmation(choice, () => setChoice(null), keep, remove)} />}
      </>
    );
  }
  const { id, slot, enabled, order, experiment, ...content } = block;
  return (
    <>
      <ContentFields
        content={content}
        onChange={(value, nextSlot) => {
          update({
            id, slot: nextSlot ?? slot, enabled, order, ...value, ...(experiment ? { experiment } : {}),
          });
          if (nextSlot) onPlacement(nextSlot);
        }}
      />
      {experiment ? (
        <>
          <TextField id="experiment" label="Experiment ID" value={experiment.experimentId}
            onChange={(experimentId) => update({ ...block, experiment: { ...experiment, experimentId } })} />
          <TextField id="variant-key" label="Variant key" value={experiment.variantKey}
            onChange={(variantKey) => update({ ...block, experiment: { ...experiment, variantKey } })} />
          <Button type="button" variant="secondary" onClick={() => update({ id, slot, enabled, order, ...content })}>
            Remove experiment details
          </Button>
        </>
      ) : (
        <Button type="button" variant="secondary" onClick={() => update({ ...block, experiment: { experimentId: id, variantKey: block.type === "control_holdout" ? "control" : "treatment" } })}>
          Add experiment details
        </Button>
      )}
      {block.type !== "control_holdout" && !experiment && (
        <Button type="button" variant="secondary" onClick={() => update({
          id, slot, enabled, order, experiment: { experimentId: id },
          variants: [{ block: content, variantKey: "treatment", weight: 50 }, { block: { type: "control_holdout" }, variantKey: "control", weight: 50 }],
        })}>Test against a holdout</Button>
      )}
    </>
  );
}

export function BlockEditor({ blocks, setBlocks, onPlacement, variants, selectVariant }: {
  blocks: CheckoutBlock[]; setBlocks: (blocks: CheckoutBlock[]) => void; onPlacement: (slot: Slot) => void;
  variants: Record<string, number>; selectVariant: (id: string, index: number) => void;
}) {
  const [type, setType] = useState<Content["type"] | "app">("rating_banner");
  const [selected, setSelected] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [announcement, announce] = useState("");
  const active = blocks.find((block) => block.id === selected);
  const update = (next: CheckoutBlock) => setBlocks(blocks.map((block) => block.id === next.id ? next : block));
  const remove = () => {
    if (active) setBlocks(blocks.filter((block) => block.id !== active.id));
  };
  function select(block: CheckoutBlock) {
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
  return (
    <>
      <SectionCard title="Checkout blocks" description="Drag to reorder or use the arrows. Blocks in each placement follow this order.">
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <Field id="block-type" label={`Block type · ${blocks.length} of 10`}>
              <SelectInput id="block-type" value={type} options={options({ ...blockNames, app: "Installed app" })} onChange={(value) => setType(value as Content["type"])} />
            </Field>
          </div>
          <Button type="button" disabled={blocks.length >= 10} onClick={add}><Plus size={14} aria-hidden />Add block</Button>
        </div>
        <p role="status" className="sr-only">{announcement}</p>
        <ol className="space-y-1" aria-label="Block order">
          {blocks.map((block, index) => {
            const label = "variants" in block ? "Experiment" : "source" in block ? "Installed app" : blockNames[block.type];
            return (
              <li key={block.id} className={`flex items-center gap-1 rounded-[var(--radius-sm)] border p-1 ${block.id === selected ? "border-line-strong bg-surface-strong" : "border-line"}`}
                onDragOver={(e) => { if (dragId) e.preventDefault(); }}
                onDrop={(e) => { e.preventDefault(); move(blocks.findIndex((b) => b.id === dragId), index); setDragId(null); }}>
                <span draggable className="cursor-grab p-1 text-muted" aria-hidden
                  onDragStart={(e) => { e.dataTransfer.setData("text/plain", block.id); setDragId(block.id); }} onDragEnd={() => setDragId(null)}>
                  <GripVertical size={15} />
                </span>
                <button type="button" className="min-w-0 flex-1 rounded p-1 text-left hover:bg-hover" onClick={() => select(block)} aria-pressed={block.id === selected}>
                  <span className="block text-xs font-semibold">{label}{!block.enabled && " · Off"}</span>
                  <span className="block text-xs text-muted">{slots[block.slot]}</span>
                </button>
                <Button type="button" variant="ghost" size="icon" aria-label={`Move ${label} ${index + 1} up`} disabled={!index} onClick={() => move(index, index - 1)}><ArrowUp size={14} /></Button>
                <Button type="button" variant="ghost" size="icon" aria-label={`Move ${label} ${index + 1} down`} disabled={index === blocks.length - 1} onClick={() => move(index, index + 1)}><ArrowDown size={14} /></Button>
              </li>
            );
          })}
        </ol>
      </SectionCard>
      {active && (
        <SectionCard title={"variants" in active ? "Experiment" : "source" in active ? "Installed app" : blockNames[active.type]}>
          <CheckboxRow id="enabled" label="Enabled" checked={active.enabled} onChange={(enabled) => update({ ...active, enabled })} />
          <Field id="placement" label="Placement">
            <SelectInput id="placement" value={active.slot} options={allowedSlotsForBlock(active).map((value) => ({ value, label: slots[value] }))}
              onChange={(slot) => { update({ ...active, slot: slot as Slot }); onPlacement(slot as Slot); }} />
          </Field>
          <BlockFields block={active} update={update} onPlacement={onPlacement} variant={variants[active.id] ?? 0}
            selectVariant={(index) => selectVariant(active.id, index)} remove={remove} />
          {!("variants" in active) && (
            <div className="border-t border-line pt-3">
              <Button type="button" variant="destructive-outline" onClick={remove}>
                Remove block
              </Button>
            </div>
          )}
        </SectionCard>
      )}
    </>
  );
}
