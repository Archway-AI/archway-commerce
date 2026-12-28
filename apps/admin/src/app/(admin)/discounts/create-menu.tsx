"use client";

import Link from "next/link";
import { Button } from "../../../components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { DISCOUNT_TYPES } from "./discount-info.ts";

/** The New discount button opens a menu of four discount types. */
export function CreateDiscountMenu() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="default" type="button" data-archway-action="cm.discount.create">
          New discount
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {DISCOUNT_TYPES.map((t) => (
          <DropdownMenuItem key={t.type} asChild className="flex-col items-start gap-0.5 py-2">
            <Link href={`/discounts/new?type=${t.type}`}>
              <span className="block text-[13px] font-medium text-fg">{t.label}</span>
              <span className="block text-xs text-muted">{t.hint}</span>
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
