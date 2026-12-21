"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { SaveNotice, saveSettings, useSettingsForm, type SaveOutcome } from "../../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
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

async function saveAll(current: Values, changed: PolicyType[]): Promise<SaveOutcome> {
  let outcome: SaveOutcome = { kind: "saved" };
  const applied: string[] = [];
  for (const type of changed) {
    const result = await saveSettings("/policies", "PUT", { type, body: current[type] });
    if (result.kind === "saved") applied.push(type);
    if (result.kind !== "saved" && outcome.kind === "saved") outcome = result;
    if (result.kind === "error") return { ...result, applied };
    if (result.kind === "conflict") return result;
  }
  return outcome;
}

/** Each written policy links to its dedicated routed editor where Save commits and publishes directly. */
export function PoliciesForm({ policies }: { policies: PolicyListResponse }) {
  const router = useRouter();
  const saved = openedValues(policies);
  const form = useSettingsForm<Values>(saved, (current, changed) => saveAll(current, changed as PolicyType[]));

  // Deep links from Customer privacy (#policy-privacy_policy) navigate straight into that policy's routed editor.
  useEffect(() => {
    const type = policyFromHash(window.location.hash);
    if (type) router.replace(policyHref(type));
  }, [router]);

  return (
    <div className="space-y-4">
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.policy.set" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <SectionCard
        title="Written policies"
        description="Select a policy to edit and publish it directly to your online store footer and checkout."
      >
        <SummaryList label="Written policies">
          {WRITTEN_POLICIES.map(({ type, title, help }) => {
            const published = saved[type].trim() !== "";
            return (
              <SummaryRow
                key={type}
                label={title}
                value={help}
                aside={<Badge variant={published ? "success" : "neutral"}>{published ? "Published" : "No policy set"}</Badge>}
                href={policyHref(type)}
              />
            );
          })}
        </SummaryList>
      </SectionCard>
    </div>
  );
}
