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

export function InventoryTabs() {
  const pathname = usePathname() ?? "";
  return (
    <nav aria-label="Inventory views" className="mb-4 flex flex-wrap gap-1">
      {TABS.map((tab) => {
        const active = tab.match(pathname);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            prefetch={false}
            aria-current={active ? "page" : undefined}
            className={`inline-flex items-center rounded-[var(--radius-sm)] px-2.5 py-1 text-[13px] max-sm:min-h-11 ${active ? "font-medium bg-surface-strong text-fg" : "text-muted hover:text-fg"}`}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
