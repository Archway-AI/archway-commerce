"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import Link from "next/link";
import { PolicyEditor } from "./[type]/policy-editor.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { Badge } from "../../../../components/ui/badge.tsx";
import { POLICY_ORDER, type PolicyType } from "../../../../lib/settings-form.ts";
import type { PolicyListResponse } from "../../../../lib/settings-types.ts";
import { WRITTEN_POLICIES, policyFromHash, policyHref } from "./policy-labels.ts";

type Values = Record<PolicyType, string>;

export function openedValues(list: PolicyListResponse): Values {
  const out = Object.fromEntries(POLICY_ORDER.map((t) => [t, ""])) as Values;
  for (const p of list.policies) if (p.type) out[p.type] = p.bodyHtml;
  return out;
}

/** Each written policy links to its dedicated routed editor where Save commits and publishes directly. */
export function PoliciesForm({ policies, combined = false, selected }: { policies: PolicyListResponse; combined?: boolean; selected?: string | undefined }) {
  const router = useRouter();
  const saved = openedValues(policies);

  // Deep links from Customer privacy (#policy-privacy_policy) navigate straight into that policy's routed editor.
  useEffect(() => {
    const type = policyFromHash(window.location.hash);
    if (type) router.replace(policyHref(type));
  }, [router]);

  const active = WRITTEN_POLICIES.find(({ type }) => type.toLowerCase() === selected);
  function rows(entries: typeof WRITTEN_POLICIES) {
    return entries.map(({ type, title }) => {
      const published = saved[type].trim() !== "";
      return (
        <li key={type}>
          <Link href={combined ? `/settings/return-policy?policy=${type.toLowerCase()}` : policyHref(type)}
            className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-hover">
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{title}</span>
              <span className="block text-[13px] text-muted">{published ? "Last updated · Not known" : "Not written"}</span>
            </span>
            <Badge variant={published ? "success" : "neutral"}>{published ? "Published" : "Not published"}</Badge>
            <span className="rounded border border-line px-3 py-1 text-[13px] font-medium">{published ? "Edit" : "Write"}</span>
          </Link>
        </li>
      );
    });
  }

  return (
    <>
      <SectionCard title="Written policies" description="Linked in the store footer and at checkout" actions={combined && (
        <Link className="text-[13px] font-medium text-muted hover:underline" href="/settings/policies">All policies</Link>
      )}>
        <ul aria-label="Written policies" className="settings-rows divide-y divide-line">
          {rows(combined ? WRITTEN_POLICIES.slice(0, 4) : WRITTEN_POLICIES)}
        </ul>
      </SectionCard>
      {active && <PolicyEditor key={active.type} back="/settings/return-policy" type={active.type} title={active.title} initialBody={saved[active.type]} />}
    </>
  );
}
