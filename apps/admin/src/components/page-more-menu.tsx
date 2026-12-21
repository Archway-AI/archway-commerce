"use client";

import Link from "next/link";
import { MoreHorizontal } from "lucide-react";
import { BUTTON_QUIET, type PageAction } from "./page.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";

export function PageMoreMenu({ items }: { items: readonly PageAction[] }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-archway-menu-actions={items.map((a) => a.action).join(",")} className={BUTTON_QUIET}>
          More actions <MoreHorizontal className="size-3.5" aria-hidden />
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
