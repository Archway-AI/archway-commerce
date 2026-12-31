"use client";

import Link from "next/link";
import { Tabs, TabsList, TabsTrigger } from "@archwayai/ui/ui";

const groups = {
  fields: [["Fields", "/settings/custom-data"], ["Content types", "/settings/custom-data?tab=types"]],
  people: [["People", "/users"], ["Agent keys", "/keys"]],
  billing: [["Plan", "/settings/plan"], ["Billing", "/settings/billing"], ["Partner charges", "/settings/partner-billing"]],
  notifications: [["Customer emails", "/settings/notifications"], ["Staff emails", "/settings/notifications/staff"], ["Webhooks", "/settings/notifications/webhooks"]],
} as const;

export function SettingsTabs({ group, active, counts }: { group: keyof typeof groups; active: string; counts?: Record<string, number> | undefined }) {
  return <Tabs value={active} activationMode="manual">
    <TabsList variant="page" aria-label={group} className="max-w-full overflow-x-auto">
      {groups[group].map(([label, href]) => <TabsTrigger key={href} value={href} asChild>
        <Link href={href} aria-current={href === active ? "page" : undefined}>{counts?.[href] == null ? label : `${label} ${counts[href]}`}</Link>
      </TabsTrigger>)}
    </TabsList>
  </Tabs>;
}
