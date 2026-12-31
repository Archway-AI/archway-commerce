import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { Pill, SectionCard } from "../../../../components/settings-screen.tsx";
import type { NotificationView } from "../../../../lib/engine-types.ts";

export const featured = [
  { title: "Orders", rows: [
    ["order_confirmation", "Order confirmation", "Sent when a customer places an order"],
    ["order_refund", "Order refund", "Sent when you refund an order"],
    ["order_cancelled", "Order canceled", "Sent when an order is canceled"],
  ] },
  { title: "Shipping", rows: [
    ["shipping_confirmation", "Shipping confirmation", "Sent when an order is fulfilled"],
    ["out_for_delivery", "Out for delivery", "Sent on the day of delivery"],
  ] },
  { title: "Accounts and checkout", rows: [
    ["abandoned_checkout", "Abandoned checkout", "Sent to shoppers who left"],
    ["gift_card_created", "Gift card created", "Sent to the person who gets the card"],
  ] },
] as const;

export const featuredHandles = new Set<string>(featured.flatMap(group => group.rows.map(([handle]) => handle)));

export function TemplateRow({ template, handle, label, description }: {
  template: NotificationView | undefined; handle: string; label: string; description: string;
}) {
  return <SummaryRow label={label} value={template?.topic === null ? `${description}. Not sent automatically yet` : description}
    aside={template?.enabled == null ? "—" : <span className="flex flex-wrap items-center justify-end gap-2">
      {template.recentOpsNotice && <Pill tone="warning">Fallback alert</Pill>}
      {template.customized && <span className="rounded bg-surface-strong px-2 py-1 text-xs">Customized</span>}
      {template.topic === null ? <Pill>Preview only</Pill> : <Pill tone={template.enabled ? "success" : "neutral"}>{template.enabled ? "On" : "Off"}</Pill>}
    </span>} href={`/settings/notifications/${encodeURIComponent(handle)}`} />;
}

export function FeaturedTemplates({ templates, showMissing = false }: { templates: NotificationView[]; showMissing?: boolean }) {
  const byHandle = new Map(templates.map(t => [t.handle, t]));
  return featured.map(({ title, rows }) => {
    const visible = rows.filter(([handle]) => showMissing || byHandle.has(handle));
    return visible.length ? <SectionCard key={title} title={title}>
      <SummaryList>{visible.map(([handle, label, description]) => <TemplateRow key={handle} handle={handle}
        label={label} description={description} template={byHandle.get(handle)} />)}</SummaryList>
    </SectionCard> : null;
  });
}
