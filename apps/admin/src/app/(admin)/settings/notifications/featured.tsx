import { formatRelativeDate } from "../../../../lib/notifications.ts";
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
    ["out_for_delivery", "Out for delivery", "Sent when the carrier marks the shipment out for delivery"],
  ] },
  { title: "Accounts and checkout", rows: [
    ["abandoned_checkout", "Abandoned checkout", "Sent to shoppers who left"],
    ["gift_card_created", "Gift card created", "Sent to the person who gets the card"],
  ] },
] as const;

export const featuredHandles = new Set<string>(featured.flatMap(group => group.rows.map(([handle]) => handle)));

export function TemplateRow({ template, handle, label, description }: {
  template: NotificationView; handle: string; label: string; description: string;
}) {
  return <SummaryRow label={label} value={<>
    {template.category === "staff" && "Staff · "}
    {template.topic === null ? "Not sent automatically yet" : template.enabled ? description : template.description}
    {template.updatedAt && <span className="hidden text-xs text-muted sm:block">Edited {formatRelativeDate(template.updatedAt)}</span>}
  </>}
    aside={<span className="flex flex-wrap items-center justify-end gap-2">
      {template.recentOpsNotice && <Pill tone="warning">Fallback alert</Pill>}
      {template.customized && <span className="rounded bg-surface-strong px-2 py-1 text-xs">Customized</span>}
      {template.topic === null ? <Pill>Preview only</Pill> : template.enabled == null ? "—" :
        <Pill tone={template.enabled ? "success" : "neutral"}>{template.enabled ? "On" : "Off"}</Pill>}
    </span>} href={`/settings/notifications/${encodeURIComponent(handle)}`} />;
}

export function FeaturedTemplates({ templates }: { templates: NotificationView[] }) {
  const byHandle = new Map(templates.map(t => [t.handle, t]));
  return featured.map(({ title, rows }) => {
    const visible = rows.flatMap(([handle, label, description]) => {
      const template = byHandle.get(handle);
      return template ? [<TemplateRow key={handle} handle={handle} label={label} description={description} template={template} />] : [];
    });
    return visible.length ? <SectionCard key={title} title={title}>
      <SummaryList>{visible}</SummaryList>
    </SectionCard> : null;
  });
}
