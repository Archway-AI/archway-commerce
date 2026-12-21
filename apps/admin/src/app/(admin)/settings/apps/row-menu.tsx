"use client";

// The menu at the end of each row lists actions for that app.
import Link from "next/link";
import { MoreHorizontal } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.tsx";

export type RowMenuItem =
  | { label: string; href: string; onSelect?: undefined; destructive?: undefined }
  | { label: string; onSelect: () => void; destructive?: boolean; href?: undefined };

export function RowMenu({ label, items }: { label: string; items: readonly RowMenuItem[] }) {
  if (items.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-hover"
      >
        <MoreHorizontal className="size-4" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {items.map((item, index) =>
          item.href !== undefined ? (
            <DropdownMenuItem key={item.label} asChild>
              <Link href={item.href}>{item.label}</Link>
            </DropdownMenuItem>
          ) : (
            <span key={item.label}>
              {item.destructive && index > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem destructive={item.destructive === true} onSelect={item.onSelect}>{item.label}</DropdownMenuItem>
            </span>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
