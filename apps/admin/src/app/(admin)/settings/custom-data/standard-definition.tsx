"use client";

import { Button } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { NoticeBanner, Row, SectionCard, Toggle, secondaryButton } from "../../../../components/settings-screen.tsx";
import type { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import {
  LIST_VALIDATION_FIELDS, VALIDATION_FIELDS, splitType, typeLabel, validationToText,
  type DefinitionOwner, type MetafieldDefinitionView, type StandardMetafieldTemplateView,
} from "../../../../lib/custom-data.ts";
import { DeleteDefinition } from "./definition-actions.tsx";

export function StandardDefinition({ definition, owner, readOnly, write }: {
  definition: StandardMetafieldTemplateView | MetafieldDefinitionView;
  owner: DefinitionOwner;
  readOnly: boolean;
  write: ReturnType<typeof useSettingsWrite>;
}) {
  const router = useRouter();
  const { run, busy, notice } = write;
  const activating = "activated" in definition;
  const unavailable = activating && (definition.activated || definition.existingDefinitionId !== null);
  const privateOnly = owner.type === "CUSTOMER";
  const [storefront, setStorefront] = useState(!activating && definition.access.storefront === "PUBLIC_READ");
  const [pin, setPin] = useState(false);
  const listPath = `/settings/custom-data/metafields/${owner.slug}`;
  const fields = [...(VALIDATION_FIELDS[splitType(definition.type).base] ?? []), ...LIST_VALIDATION_FIELDS];
  const canSave = !readOnly && !unavailable && (activating || !privateOnly);
  const disabled = !canSave || busy || notice?.kind === "pending" || (activating && notice?.kind === "ok");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const access = { storefront: !privateOnly && storefront ? "PUBLIC_READ" : "NONE" };
    if (activating) {
      const body = { standardTemplateId: definition.id, ownerType: owner.type, pin, access };
      const result = await run("/metafield-definitions", { body }, "Definition activated.");
      if (result.kind === "ok") router.push(listPath);
    } else {
      const body = { expectedVersion: definition.version, access };
      await run(`/metafield-definitions/${definition.id}`, { method: "PATCH", body }, "Access saved.");
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4 [&_dt]:text-[13px] [&_dt]:font-normal [&_h2]:font-medium">
      <NoticeBanner notice={notice} />
      <SectionCard title={definition.name} description={definition.description}>
        <dl className="[overflow-wrap:anywhere]">
          <Row label="Namespace and key">{definition.namespace}.<wbr />{definition.key}</Row>
          <Row label="Type">{typeLabel(definition.type)}</Row>
          {definition.validations.map(rule => {
            const field = fields.find(f => f.name === rule.name);
            return (
              <Row key={rule.name} label={field?.label ?? rule.name}>
                <span className="whitespace-pre-wrap">{field ? validationToText(field, rule.value) : rule.value}</span>
              </Row>
            );
          })}
        </dl>
        <p className="text-[13px] text-muted">The standard definition sets the name, description, type and rules for all {owner.plural.toLowerCase()}.</p>
      </SectionCard>
      {unavailable ? (
        <div role="status" className="banner banner-info">
          {definition.activated ? "This standard definition is already active." : "Another definition uses this namespace and key."}{" "}
          {definition.existingDefinitionId && <Link href={`${listPath}/${definition.existingDefinitionId}`} className="underline underline-offset-4">View existing definition</Link>}
        </div>
      ) : (
        <SectionCard title="Access and options">
          {readOnly && <p className="text-sm text-muted">This definition is read-only.</p>}
          {privateOnly ? <p className="text-sm text-muted">Customer metafields are private on the storefront.</p> : (
            <Toggle id="md-storefront" checked={storefront} onChange={setStorefront} disabled={disabled} label="Allow the online store to read this field" />
          )}
          {activating && <Toggle id="md-pin" checked={pin} onChange={setPin} disabled={disabled} label="Add this field to the end of the pinned list" />}
        </SectionCard>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {!activating && !readOnly && (
            <DeleteDefinition path={`/metafield-definitions/${definition.id}`} version={definition.version} name={definition.name}
              after={listPath} warning="Staff will no longer see this field. Saved values stay stored." />
          )}
        </div>
        <div className="flex gap-2">
          <Link href={listPath} className={secondaryButton}>{readOnly || unavailable ? "Back" : "Cancel"}</Link>
          {canSave && (
            <Button type="submit" disabled={disabled} variant="primary" size="sm">
              {activating ? busy ? "Activating…" : "Activate definition" : busy ? "Saving…" : "Save"}
            </Button>
          )}
        </div>
      </div>
    </form>
  );
}
