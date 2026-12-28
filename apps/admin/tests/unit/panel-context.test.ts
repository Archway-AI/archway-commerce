import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import BrandPage from "../../src/app/(admin)/settings/general/branding/page.tsx";
import ChannelsPage from "../../src/app/(admin)/settings/sales-channels/page.tsx";
import PreferencesPage from "../../src/app/(admin)/settings/sales-channels/preferences/page.tsx";

vi.mock("../../src/components/settings-gate.tsx", () => ({ settingsSession: async () => ({ session: { principal: { role: "owner" } } }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: async () => ({ ok: true, data: { settings: {}, channels: [] } }) }));
vi.mock("../../src/components/settings-screen.tsx", () => ({ SettingsFrame: ({children}: {children: ReactNode}) => children }));
vi.mock("../../src/app/(admin)/settings/general/page.tsx", () => ({ default: () => "Store contact details" }));
vi.mock("../../src/app/(admin)/settings/apps/page.tsx", () => ({ default: () => "Installed apps" }));
vi.mock("../../src/app/(admin)/settings/general/branding/brand-form.tsx", () => ({ BrandForm: () => "Brand editor" }));
vi.mock("../../src/app/(admin)/settings/sales-channels/channels-manager.tsx", () => ({ ChannelsManager: () => "Manage channels" }));
vi.mock("../../src/app/(admin)/settings/sales-channels/preferences/preferences-form.tsx", () => ({ PreferencesForm: () => "Edit preferences" }));

it.each([
  [BrandPage, "Store contact details", "Brand editor"],
  [ChannelsPage, "Installed apps", "Manage channels"],
  [PreferencesPage, "Store contact details", "Edit preferences"],
] as const)("shows the parent behind the editor for %s", async (page, parent, editor) => {
  const html = renderToStaticMarkup(createElement("main", null, await page()));
  expect(html).toContain(parent);
  expect(html).toContain(editor);
});
