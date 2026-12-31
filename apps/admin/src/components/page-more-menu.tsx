"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { ChevronDown, MoreHorizontal } from "lucide-react";
import { BUTTON_QUIET, BUTTON_OUTLINE, type PageAction } from "./page.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";

export function PageMoreMenu({ items }: { items: readonly PageAction[] }) {
  const compact = items.some(a => a.action.startsWith("cm.order.") || a.action === "cm.customer.merge" || a.action.startsWith("drafts."));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-archway-menu-actions={items.map((a) => a.action).join(",")} aria-label="More actions" className={compact ? BUTTON_OUTLINE : BUTTON_QUIET}>
          {compact ? <>More <ChevronDown size={14} aria-hidden /></> : <>More actions <MoreHorizontal className="size-3.5" aria-hidden /></>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map((a) => {
          const isPlainLink = a.href.startsWith("/api/") || a.href.startsWith("#") || a.href.includes("#");
          return (
            <DropdownMenuItem key={a.label} asChild disabled={a.disabled} destructive={a.tone === "danger"}>
              {isPlainLink ? (
                <a
                  href={a.href}
                  {...(a.href.startsWith("/api/") ? { download: true } : {})}
                  data-archway-action={a.action}
                >
                  {a.label}
                </a>
              ) : (
                <Link href={a.href} data-archway-action={a.action}>
                  {a.label}
                </Link>
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function PhoneActions({ children }: { children: ReactNode }) {
  return (
    <details className="group relative sm:hidden" onClick={event => {
      if (event.target instanceof Element && event.target.closest("a[href]")) event.currentTarget.open = false;
    }}>
      {children}
    </details>
  );
}
