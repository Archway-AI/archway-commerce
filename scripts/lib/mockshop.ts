// Reads the whole public catalog of mock.shop (Shopify's demo store) through its Storefront GraphQL API.
// No token needed. Every list is paginated to the end. Nothing here touches the database.

const ENDPOINT = "https://mock.shop/api";

export type Money = { amount: string; currencyCode: string };
export type Img = { id: string; url: string; altText: string | null; width: number | null; height: number | null };
export type Policy = { id: string | null; title: string; handle: string; body: string };

export type MockVariant = {
  id: string; title: string; sku: string | null; barcode: string | null; availableForSale: boolean;
  requiresShipping: boolean; taxable: boolean; weight: number | null; weightUnit: string;
  price: Money; compareAtPrice: Money | null; selectedOptions: { name: string; value: string }[]; image: Img | null;
};
export type MockProduct = {
  id: string; handle: string; title: string; description: string; descriptionHtml: string;
  vendor: string; productType: string; tags: string[]; isGiftCard: boolean; availableForSale: boolean;
  createdAt: string; updatedAt: string; publishedAt: string | null;
  seo: { title: string | null; description: string | null };
  category: { id: string; name: string; ancestors: { id: string; name: string }[] } | null;
  featuredImage: Img | null;
  media: { nodes: { __typename: string; id: string; mediaContentType: string; alt: string | null; image?: Img | null }[] };
  options: { id: string; name: string; optionValues: { id: string; name: string; swatch: { color: string | null; image: unknown } | null }[] }[];
  variants: { nodes: MockVariant[] };
};
export type MockCollection = {
  id: string; handle: string; title: string; description: string; descriptionHtml: string; updatedAt: string;
  image: Img | null; seo: { title: string | null; description: string | null };
  products: { nodes: { id: string; handle: string }[] };
};
export type MockPage = {
  id: string; handle: string; title: string; body: string; bodySummary: string; updatedAt: string;
  seo: { title: string | null; description: string | null };
};
export type MockArticle = {
  id: string; handle: string; title: string; content: string; contentHtml: string; excerpt: string | null;
  publishedAt: string; authorV2: { name: string } | null; image: Img | null;
};
export type MockBlog = {
  id: string; handle: string; title: string; seo: { title: string | null; description: string | null };
  articles: { nodes: MockArticle[] };
};
export type MockShop = {
  name: string; description: string | null; currencyCode: string; countryCode: string;
  policies: Record<string, Policy | null>;
};
export type SitemapType = "BLOG" | "ARTICLE";
export type Snapshot = {
  shop: MockShop; products: MockProduct[]; collections: MockCollection[]; pages: MockPage[]; blogs: MockBlog[];
  /** Sitemap `updatedAt` by resource handle: the only place the Storefront API exposes a blog's or article's last change. */
  sitemap: Record<SitemapType, Record<string, string>>;
};

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    if (res.ok) {
      const json = JSON.parse(text) as { data?: T; errors?: unknown };
      if (json.errors) throw new Error(`mock.shop GraphQL errors: ${JSON.stringify(json.errors)}`);
      return json.data as T;
    }
    if (attempt >= 4) throw new Error(`mock.shop HTTP ${res.status}: ${text.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
}

type Connection<N> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: N[] };

// Pages through one top-level connection. `field` is the root field name; `selection` is the node body.
async function fetchAll<N>(field: string, selection: string, pageSize: number): Promise<N[]> {
  const out: N[] = [];
  let after: string | null = null;
  for (;;) {
    const data: Record<string, Connection<N>> = await gql(
      `query($after: String) { ${field}(first: ${pageSize}, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${selection} } } }`,
      { after },
    );
    const page = data[field];
    out.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

const IMG = "id url altText width height";
const SEO = "seo { title description }";
const POLICY = "id title handle body";

const PRODUCT = `
  id handle title description descriptionHtml vendor productType tags isGiftCard availableForSale
  createdAt updatedAt publishedAt ${SEO}
  category { id name ancestors { id name } }
  featuredImage { ${IMG} }
  media(first: 250) { nodes { __typename id mediaContentType alt ... on MediaImage { image { ${IMG} } } } }
  options { id name optionValues { id name swatch { color image { id previewImage { url } } } } }
  variants(first: 250) { nodes {
    id title sku barcode availableForSale requiresShipping taxable weight weightUnit
    price { amount currencyCode } compareAtPrice { amount currencyCode }
    selectedOptions { name value } image { ${IMG} }
  } }`;

async function fetchSitemap(type: SitemapType): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let page = 1; ; page++) {
    const data = await gql<{ sitemap: { resources: { items: { handle: string; updatedAt: string }[]; hasNextPage: boolean } } }>(
      `query($type: SitemapType!, $page: Int!) { sitemap(type: $type) { resources(page: $page) { items { handle updatedAt } hasNextPage } } }`,
      { type, page },
    );
    for (const item of data.sitemap.resources.items) out[item.handle] = item.updatedAt;
    if (!data.sitemap.resources.hasNextPage) return out;
  }
}

export async function fetchSnapshot(): Promise<Snapshot> {
  const shopData = await gql<{
    shop: {
      name: string; description: string | null; paymentSettings: { currencyCode: string; countryCode: string };
    } & Record<string, Policy | null>;
  }>(`{ shop { name description paymentSettings { currencyCode countryCode }
      privacyPolicy { ${POLICY} } refundPolicy { ${POLICY} } shippingPolicy { ${POLICY} }
      termsOfService { ${POLICY} } termsOfSale { ${POLICY} } contactInformation { ${POLICY} }
      legalNotice { ${POLICY} } subscriptionPolicy { ${POLICY} } } }`);
  const s = shopData.shop;
  const policies: Record<string, Policy | null> = {
    privacy: s.privacyPolicy, refund: s.refundPolicy, shipping: s.shippingPolicy,
    terms_of_service: s.termsOfService, terms_of_sale: s.termsOfSale, contact: s.contactInformation,
    legal_notice: s.legalNotice, subscription: s.subscriptionPolicy,
  };
  return {
    shop: { name: s.name, description: s.description, currencyCode: s.paymentSettings.currencyCode, countryCode: s.paymentSettings.countryCode, policies },
    products: await fetchAll<MockProduct>("products", PRODUCT, 20),
    collections: await fetchAll<MockCollection>("collections", `
      id handle title description descriptionHtml updatedAt image { ${IMG} } ${SEO}
      products(first: 250) { nodes { id handle } }`, 20),
    pages: await fetchAll<MockPage>("pages", `id handle title body bodySummary updatedAt ${SEO}`, 50),
    sitemap: { BLOG: await fetchSitemap("BLOG"), ARTICLE: await fetchSitemap("ARTICLE") },
    blogs: await fetchAll<MockBlog>("blogs", `
      id handle title ${SEO}
      articles(first: 250, sortKey: PUBLISHED_AT, reverse: true) { nodes {
        id handle title content contentHtml excerpt publishedAt authorV2 { name } image { ${IMG} } } }`, 20),
  };
}
