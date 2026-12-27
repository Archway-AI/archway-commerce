import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import NewDefinitionPage from "../../src/app/(admin)/settings/custom-data/metafields/[owner]/new/page.tsx";
import DefinitionPage from "../../src/app/(admin)/settings/custom-data/metafields/[owner]/[id]/page.tsx";
import DefinitionsPage from "../../src/app/(admin)/settings/custom-data/metafields/[owner]/page.tsx";

const { read, session } = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));

const subtitle = {
  id: "1", name: "Product subtitle", namespace: "descriptors", key: "subtitle", ownerTypes: ["PRODUCT", "PRODUCTVARIANT"],
  type: "single_line_text_field", validations: [{ name: "max", value: "70" }], activated: false, existingDefinitionId: null,
};
const definition = {
  id: "d1", ownerType: "PRODUCT", namespace: subtitle.namespace, key: subtitle.key, name: subtitle.name,
  type: subtitle.type, validations: subtitle.validations, standardTemplateId: subtitle.id,
  access: { admin: "MERCHANT_READ_WRITE", storefront: "NONE" }, pinnedPosition: null, metafieldsCount: 0,
};
const add = async (owner: string) => html(await NewDefinitionPage({ params: Promise.resolve({ owner }) }));
const details = async () => html(await DefinitionPage({ params: Promise.resolve({ owner: "products", id: definition.id }) }));

beforeEach(() => {
  read.mockReset();
  session.mockResolvedValue({ principal: { role: "owner" } });
});

it("offers applicable templates alongside a custom definition and distinguishes conflicts from active definitions", async () => {
  read.mockResolvedValue({ ok: true, data: { templates: [
    subtitle,
    { ...subtitle, id: "2", name: "Care guide", key: "care_guide", activated: true, existingDefinitionId: "d2" },
    { ...subtitle, id: "3", name: "ISBN", namespace: "facts", key: "isbn", existingDefinitionId: "d3" },
    { ...subtitle, id: "27", name: "External URL", ownerTypes: ["PRODUCTVARIANT"] },
  ] } });
  const out = await add("products");
  expect(read).toHaveBeenCalledWith(expect.anything(), "/standard-metafield-definition-templates?ownerType=PRODUCT");
  expect(out).toContain("Custom definition");
  expect(out).toContain("Product subtitle");
  expect(out).toContain("Care guide (active)");
  expect(out).toContain("ISBN (key in use)");
  expect(out).not.toContain("External URL");
  expect(out).toContain("Product categories");
});

it("keeps custom creation available when no templates apply or the catalog cannot be loaded", async () => {
  read.mockResolvedValueOnce({ ok: true, data: { templates: [] } }).mockResolvedValueOnce({ ok: false, status: 503 });
  const out = await add("collections");
  expect(out).not.toContain("Definition template");
  expect(out).toContain("Add definition");
  const unavailable = await add("variants");
  expect(unavailable).toContain("Standard definitions could not be loaded");
  expect(unavailable).toContain("Add definition");
});

it.each(["agent", "staff"])("does not load the picker for %s without customer write access", async role => {
  session.mockResolvedValue({ principal: { role, scopes: ["read_settings"] } });
  const out = await add("customers");
  expect(out).toContain('role="alert"');
  expect(out).not.toContain("Custom definition");
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ["products", "write_products"], ["variants", "write_products"], ["collections", "write_products"],
  ["customers", "write_customers"], ["pages", "write_content"], ["blogs", "write_content"],
  ["blog-posts", "write_content"], ["locations", "write_settings"], ["shop", "write_settings"],
])("checks settings read and the owner grant on the %s list and add page", async (owner, required) => {
  read.mockResolvedValue({ ok: true, data: { definitions: [], templates: [] } });
  const allowed = required === "write_settings" ? ["write_settings"] : ["read_settings", required];
  const rejected = required === "write_settings" ? ["read_settings"] : ["write_settings"];
  for (const scopes of [allowed, rejected]) {
    session.mockResolvedValue({ principal: { role: "staff", scopes } });
    const list = html(await DefinitionsPage({ params: Promise.resolve({ owner }), searchParams: Promise.resolve({}) }));
    expect(list.includes("Add definition")).toBe(scopes === allowed);
    expect((await add(owner)).includes("Add definition")).toBe(scopes === allowed);
  }
});

it("refuses direct links without settings read and preserves legacy staff access", async () => {
  session.mockResolvedValueOnce({ principal: { role: "staff", scopes: ["write_products"] } });
  expect(await add("products")).toContain('role="alert"');
  expect(read).not.toHaveBeenCalled();
  session.mockResolvedValueOnce({ principal: { role: "staff", scopes: [] } });
  read.mockResolvedValueOnce({ ok: true, data: { templates: [subtitle] } });
  expect(await add("products")).toContain("Product subtitle");
});

it("separates custom edits from deletion and standalone pinning", async () => {
  const custom = { ...definition, standardTemplateId: null, namespace: "custom" };
  read.mockResolvedValue({ ok: true, data: { ...custom, definitions: [custom] } });
  session.mockResolvedValue({ principal: { role: "staff", scopes: ["read_settings", "write_products"] } });
  const list = html(await DefinitionsPage({ params: Promise.resolve({ owner: "products" }), searchParams: Promise.resolve({}) }));
  expect(list).toContain("Add definition");
  expect(list).not.toContain("Pin Product subtitle");
  const editable = await details();
  expect(editable).not.toContain("Delete definition");
  expect(editable).not.toContain("You cannot edit these fields.");
  session.mockResolvedValue({ principal: { role: "staff", scopes: ["write_settings"] } });
  const manageable = await details();
  expect(manageable).toContain("Delete definition");
  expect(manageable).toContain("You cannot edit these fields.");
});

it("labels linked rows and keeps their identity and validation fixed for authorized staff", async () => {
  session.mockResolvedValue({ principal: { role: "staff", scopes: ["write_settings"] } });
  read.mockResolvedValueOnce({ ok: true, data: { definitions: [definition] } }).mockResolvedValueOnce({ ok: true, data: definition });
  const list = html(await DefinitionsPage({ params: Promise.resolve({ owner: "products" }), searchParams: Promise.resolve({}) }));
  expect(list).toContain("Standard");
  expect(list).toContain("Pin Product subtitle");
  const out = await details();
  expect(out.replace(/<[^>]*>/g, "")).toContain("descriptors.subtitle");
  expect(out).toContain("Maximum length");
  expect(out).toContain(">70<");
  expect(out).toContain('id="md-storefront"');
  expect(out).toContain(">Save<");
  expect(out).not.toMatch(/id="md-(name|key|namespace|type|description|categories|v-max|unique)"/);
});

it("keeps standard definitions read-only for scoped readers and app-owned rows", async () => {
  session.mockResolvedValueOnce({ principal: { role: "staff", scopes: ["read_settings"] } });
  read.mockResolvedValueOnce({ ok: true, data: definition }).mockResolvedValueOnce({ ok: true, data: { ...definition, appId: "app1" } });
  for (const out of [await details(), await details()]) {
    expect(out).toContain("read-only");
    expect(out).not.toContain(">Save<");
    expect(out).not.toContain("Delete definition");
  }
});
