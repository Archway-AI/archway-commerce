"use client";

import Link from "next/link";
import { DataTable } from "@archwayai/ui/ui";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { btn } from "../../../../components/inv-ui/styles.ts";
import type { WaitlistRow } from "../../../../lib/inv/types.ts";
import { waitlistVariantLabel } from "../../../../lib/inv/waitlist.ts";

export function WaitlistTable({ rows }: { rows: WaitlistRow[] }) {
  return (
    <div className="[&_col:last-child]:w-60! max-sm:[&_td[data-phone=extra]]:flex! max-sm:[&_td[data-phone=extra]]:items-center max-sm:[&_td[data-phone=extra]]:justify-between">
    <DataTable label="Waitlist" rows={rows} rowId={r => r.variantId}
      columns={[
        { id: "product", label: "Product", width: "36%", phone: "primary", cell: r => <span className="flex items-center gap-2"><ProductThumb url={null} showPlaceholderIcon={false} /><span className="min-w-0 wrap-anywhere">{r.productTitle}<span className="block text-[13px] text-muted">{waitlistVariantLabel(r.variantTitle)}</span></span></span> },
        { id: "sku", label: "SKU", phone: "secondary", cell: r => r.sku ?? "No SKU" },
        { id: "waiting", label: "Waiting", align: "right", phone: "value", cell: r => <>{r.waitingCount}<span className="stock-phone"> waiting · {r.notifiedCount} notified</span></> },
        { id: "notified", label: "Notified", align: "right", cell: r => r.notifiedCount },
        { id: "available", label: "In stock", align: "right", phone: "state", cell: r => <span className={r.available <= 0 ? "text-danger" : ""}>{r.available}<span className="stock-phone"> ready to sell</span></span> },
        { id: "manage", label: "Manage", align: "right", phone: "extra", cell: r => <div className="flex flex-wrap justify-end whitespace-nowrap lg:flex-nowrap max-sm:items-center">
          <Link href={`/inventory/items/${encodeURIComponent(r.variantId)}`} className={`${btn.plain} text-muted!`}>Adjust stock</Link>
          <Link href={`/products/${encodeURIComponent(r.productId)}`} className={`${btn.plain} text-muted!`}>Product</Link>
        </div> },
      ]}
    />
    </div>
  );
}
