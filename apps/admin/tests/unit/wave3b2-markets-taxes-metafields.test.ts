import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFINITION_OWNERS, ownerBySlug } from "../../src/lib/custom-data.ts";
import { CustomerMetafieldsCard } from "../../src/app/(admin)/customers/[id]/customer-metafields-card.tsx";
import { TaxesAndDutiesClient } from "../../src/app/(admin)/settings/taxes/taxes-client.tsx";

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn() }) }));

describe("Wave UX-3b-2 Admin UI", () => {
  it("exposes CUSTOMER owner type in Custom data metafield definitions", () => {
    expect(DEFINITION_OWNERS.some((o) => o.type === "CUSTOMER")).toBe(true);
    expect(ownerBySlug("customers")?.type).toBe("CUSTOMER");
  });

  it("renders CustomerMetafieldsCard with definitions and existing values", () => {
    const out = html(
      createElement(CustomerMetafieldsCard, {
        customerId: "00000000-0000-4000-8000-000000000010",
        definitions: [
          {
            id: "def-1",
            namespace: "crm",
            key: "tier",
            name: "VIP tier",
            type: "single_line_text_field",
            pinnedPosition: 1,
          },
        ],
        values: [
          {
            id: "val-1",
            namespace: "crm",
            key: "tier",
            type: "single_line_text_field",
            value: "Gold",
          },
        ],
        canEdit: true,
      }),
    );
    expect(out).toContain("VIP tier");
    expect(out).toContain("Gold");
    expect(out).toContain("/settings/custom-data/metafields/customers");
  });

  it("renders US nexus thresholds, missing registration ID badges, and tax overrides", () => {
    const out = html(
      createElement(TaxesAndDutiesClient, {
        initialTaxMode: "stripe_tax",
        configured: true,
        initialRegistrations: [],
        initialOrigin: { country: "US", line1: "1 Main St", line2: null, city: "Austin", state: "TX", postalCode: null },
        initialOriginStatus: "incomplete",
        initialOriginMissingFields: ["postal_code"],
        initialNexus: {
          windowDays: 365,
          summary: { exceeded: 1, approaching: 0, activeSalesStates: 1, monitored: 51 },
          states: [
            {
              stateCode: "CA",
              stateName: "California",
              salesMinor: "60000000",
              orderCount: 120,
              salesThresholdMinor: 50000000,
              orderThreshold: null,
              pctOfThreshold: 120,
              status: "exceeded",
              noSalesTax: false,
            },
          ],
        },
        initialOverrides: [
          {
            id: "ov-1",
            kind: "shipping",
            countryCode: "US",
            regionCode: "NY",
            collectionId: null,
            collectionTitle: null,
            rateBp: 0,
            label: "NY shipping exempt",
            active: true,
            version: 1,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        collections: [],
        loadError: null,
      }),
    );
    expect(out).toContain("US economic nexus");
    expect(out).toContain("California");
    expect(out).toContain("Threshold exceeded");
    expect(out).toContain("Missing registration ID");
    expect(out).toContain("NY shipping exempt");
    expect(out).toContain("postal_code");
  });
});
