"use client";

import { card } from "../../../../components/inv-ui/styles.ts";
import { Checkbox } from "../../../../components/ui/checkbox.tsx";
import { publishedSummary, type ProductChannel } from "../../../../lib/channels.ts";

/** Sales channels: which channels this product is published to (Shopify's Publishing card). A product is on every channel until it is unpublished from one. */
export function PublishingCard({ saved, desired, onChange, canEdit }: {
  saved: ProductChannel[]; desired: Record<string, boolean>; canEdit: boolean;
  onChange: (handle: string, value: boolean) => void;
}) {
  return (
    <section className={`${card} divide-y divide-line`} aria-label="Sales channels">
      <div className="px-4 py-3">
        <h3 className="text-sm font-semibold text-fg">Publishing</h3>
        <p className="text-xs text-muted">{publishedSummary(saved)}</p>
      </div>
      <ul className="divide-y divide-line">
        {saved.map((channel) => (
          <li key={channel.handle} className="flex items-center gap-3 px-4 py-2.5">
            <Checkbox
              id={`publish-${channel.handle}`}
              checked={desired[channel.handle] ?? channel.published}
              disabled={!canEdit}
              onCheckedChange={(checked) => onChange(channel.handle, checked === true)}
            />
            <label htmlFor={`publish-${channel.handle}`} className="flex-1 text-sm text-fg">
              {channel.name}
              {!channel.enabled ? <span className="ml-2 text-xs text-muted">(channel inactive)</span> : null}
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}
