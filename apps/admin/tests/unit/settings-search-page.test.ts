import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SynonymSection, BoostSection } from "../../src/app/(admin)/settings/search/search-forms.tsx";
import { saveSettingsWithAnswer } from "../../src/components/settings-kit.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));

it("shows the search rules and opens creation only on demand", () => {
  const group = { id: "1", name: "Shoes", terms: ["trainers", "sneakers"], enabled: true, createdAt: "", updatedAt: "" };
  const html = renderToStaticMarkup(createElement(SynonymSection, { groups: [group], limit: 2 }));
  expect(html).toContain("Shoes");
  expect(html).toContain("Add group");
  expect(html).not.toContain("More actions");
  expect(html).toContain("Turn off");
  expect(html).not.toContain("<form");
  const boosts = renderToStaticMarkup(createElement(BoostSection, { rules: [], limit: 2 }));
  expect(boosts).toContain("Add rule");
  expect(boosts).not.toContain("<form");
});

it("treats a broken success reply as unconfirmed", async () => {
  vi.stubGlobal("fetch", async () => new Response("truncated"));
  try {
    const { outcome } = await saveSettingsWithAnswer("/shop", "PATCH", { name: "Store" }, "request");
    expect(outcome).toMatchObject({ kind: "error", code: "uncertain" });
  } finally {
    vi.unstubAllGlobals();
  }
});
