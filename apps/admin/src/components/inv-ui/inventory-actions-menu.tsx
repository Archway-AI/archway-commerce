"use client";

import { MoreHorizontal } from "lucide-react";
import { useRef } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu.tsx";
import { btn } from "./styles.ts";

type Action = { label: string; onSelect: () => void; destructive?: boolean };

export function InventoryActionsMenu({ actions }: { actions: Action[] }) {
  const trigger = useRef<HTMLButtonElement>(null);
  if (!actions.length) return null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button ref={trigger} type="button" className={btn.secondary}>
          <MoreHorizontal className="size-4" aria-hidden />
          More actions
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {actions.map((action) => (
          <DropdownMenuItem
            key={action.label}
            destructive={action.destructive ?? false}
            onSelect={() => {
              trigger.current?.focus();
              action.onSelect();
            }}
          >
            {action.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
