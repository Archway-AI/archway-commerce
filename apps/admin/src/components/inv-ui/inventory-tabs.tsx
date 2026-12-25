"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { href: "/inventory", label: "Inventory", match: (p: string) => p === "/inventory" },
  { href: "/inventory/levels", label: "By location", match: (p: string) => p.startsWith("/inventory/levels") || p.startsWith("/inventory/items") },
  { href: "/inventory/transfers", label: "Transfers", match: (p: string) => p.startsWith("/inventory/transfers") },
  { href: "/inventory/purchase-orders", label: "Purchase orders", match: (p: string) => p.startsWith("/inventory/purchase-orders") },
  { href: "/inventory/waitlist", label: "Waitlist", match: (p: string) => p.startsWith("/inventory/waitlist") },
] as const;

/** The three views of stock: what is on the shelf, what moves between locations, and what is on order. Shared by every inventory screen. */
export function InventoryTabs() {
  const pathname = usePathname() ?? "";
  return (
    <nav aria-label="Inventory views" className="mb-4 flex gap-1 border-b border-line">
      {TABS.map((tab) => {
        const active = tab.match(pathname);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            prefetch={false}
            aria-current={active ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${active ? "border-fg text-fg" : "border-transparent text-muted hover:text-fg"}`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
