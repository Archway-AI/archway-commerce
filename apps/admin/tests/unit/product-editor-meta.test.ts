import { beforeEach, expect, it, vi } from "vitest";
import EditProductPage from "../../src/app/(admin)/products/[id]/page.tsx";
import NewProductPage from "../../src/app/(admin)/products/new/page.tsx";

const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: async () => ({ principal: { role: "owner", currency: "USD" } }),
}));

const params = Promise.resolve({ id: "p/2" });
const meta = {
  vendors: ["Fieldwork"],
  productTypes: ["Books"],
  prev: { id: "p/1", title: "One" },
  next: { id: "p/3", title: "Three" },
};

function mockProducts(response: unknown) {
  read.mockImplementation(async (_, path: string) => {
    if (path.startsWith("/products?")) return response;
    if (path === "/products/p%2F2") return { ok: true, data: { title: "Two", imageUrl: "two.jpg" } };
    return { ok: false, status: 503, error: "unavailable" };
  });
}

beforeEach(() => {
  read.mockClear();
  mockProducts({ ok: true, data: meta });
});

it("edits a product with suggestions and adjacent links from a single metadata request", async () => {
  const page = await EditProductPage({ params });
  expect(read.mock.calls.map(([, path]) => path).filter((path) => path.startsWith("/products?")))
    .toEqual(["/products?fields=editor_meta&productId=p%2F2"]);
  expect(page.props.children[0].props).toMatchObject({
    vendorSuggestions: meta.vendors,
    typeSuggestions: meta.productTypes,
    prevHref: "/products/p%2F1",
    nextHref: "/products/p%2F3",
    initial: { imageUrl: "two.jpg" },
  });
});

it("requests suggestions without a product ID for a new product", async () => {
  const page = await NewProductPage();
  expect(read.mock.calls.map(([, path]) => path).filter((path) => path.startsWith("/products?")))
    .toEqual(["/products?fields=editor_meta"]);
  expect(page.props.children.props).toMatchObject({ vendorSuggestions: meta.vendors, typeSuggestions: meta.productTypes });
});

it("uses the returned list when an older engine ignores the fields parameter", async () => {
  mockProducts({ ok: true, data: { products: [
    { ...meta.prev, vendor: "Fieldwork", productType: null },
    { id: "p/2", vendor: "Fieldwork", productType: "Books" },
    meta.next,
  ] } });
  const page = await EditProductPage({ params });
  expect(page.props.children[0].props).toMatchObject({
    vendorSuggestions: meta.vendors,
    typeSuggestions: meta.productTypes,
    prevHref: "/products/p%2F1",
    nextHref: "/products/p%2F3",
  });
});

it("keeps the editor usable when metadata is unavailable", async () => {
  mockProducts({ ok: false, status: 503, error: "unavailable" });
  const page = await EditProductPage({ params });
  expect(page.props.children[0].props).toMatchObject({
    vendorSuggestions: [],
    typeSuggestions: [],
    prevHref: undefined,
    nextHref: undefined,
    initial: { title: "Two" },
  });
});
