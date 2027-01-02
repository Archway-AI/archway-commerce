import { formatMoney, inputToMinor } from "./format.ts";

export const MAX_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_CSV_ROWS = 500;

export type CsvImportResource = "products" | "customers";

export type CsvRowError = {
  row: number;
  key: string;
  message: string;
};

export type ParsedProductImport = {
  rowNumber: number;
  handle: string;
  title: string;
  status: "active" | "draft" | "unlisted" | "archived";
  variantCount: number;
  priceDisplay: string;
  createBody: Record<string, unknown>;
  updateBody: Record<string, unknown>;
};

export type ParsedCustomerImport = {
  rowNumber: number;
  email: string;
  displayName: string;
  marketingState: "SUBSCRIBED" | "NOT_SUBSCRIBED" | "UNSUBSCRIBED" | null;
  tagsCount: number;
  body: Record<string, unknown>;
};

export type ParsedCsvResult<T> = {
  items: T[];
  errors: CsvRowError[];
  totalDataRows: number;
  truncated: boolean;
};

const HANDLE_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const EMAIL_RE = /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/;
const PRODUCT_STATUSES = new Set(["active", "draft", "unlisted", "archived"]);

function normalizeHeader(raw: string): string {
  return raw.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** RFC-4180 CSV parser supporting BOM, CRLF/LF, quoted fields, escaped quotes, and multiline values. */
export function parseCsvText(rawText: string, maxRows = MAX_CSV_ROWS): {
  headers: string[];
  rows: { rowNumber: number; values: string[] }[];
  truncated: boolean;
} {
  const text = rawText.replace(/^\uFEFF/, "");
  const records: { rowNumber: number; values: string[] }[] = [];
  let current: string[] = [];
  let field = "";
  let inQuotes = false;
  let lineNumber = 1;
  let recordStartLine = 1;

  const pushRecord = () => {
    current.push(field);
    field = "";
    const hasContent = current.some((cell) => cell.trim() !== "");
    if (hasContent) {
      records.push({ rowNumber: recordStartLine, values: current });
    }
    current = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") lineNumber += 1;
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === ",") {
      current.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      pushRecord();
      lineNumber += 1;
      recordStartLine = lineNumber;
    } else {
      field += ch;
    }
  }
  if (field !== "" || current.length > 0) {
    pushRecord();
  }

  if (records.length === 0) {
    return { headers: [], rows: [], truncated: false };
  }
  const headers = records[0]!.values.map(normalizeHeader);
  const dataRows = records.slice(1);
  const truncated = dataRows.length > maxRows;
  return {
    headers,
    rows: truncated ? dataRows.slice(0, maxRows) : dataRows,
    truncated,
  };
}

function cellReader(headers: readonly string[]) {
  const index = new Map<string, number>();
  headers.forEach((h, i) => {
    if (h && !index.has(h)) index.set(h, i);
  });
  return (values: readonly string[], ...aliases: string[]): string => {
    for (const alias of aliases) {
      const idx = index.get(alias);
      if (idx !== undefined) return (values[idx] ?? "").trim();
    }
    return "";
  };
}

function parseOptionalBoolean(raw: string): boolean | undefined {
  if (!raw) return undefined;
  const low = raw.toLowerCase();
  if (["true", "yes", "y", "1", "subscribed"].includes(low)) return true;
  if (["false", "no", "n", "0", "unsubscribed", "not_subscribed"].includes(low)) return false;
  return undefined;
}

function parseEmailMarketingState(raw: string): "SUBSCRIBED" | "NOT_SUBSCRIBED" | "UNSUBSCRIBED" | null {
  if (!raw) return null;
  const low = raw.toLowerCase();
  if (["true", "yes", "y", "1", "subscribed"].includes(low)) return "SUBSCRIBED";
  if (low === "unsubscribed") return "UNSUBSCRIBED";
  if (["false", "no", "n", "0", "not_subscribed", "never_subscribed"].includes(low)) return "NOT_SUBSCRIBED";
  return null;
}

/** Strips the leading single quote CSV exporters prepend to formula-like values (e.g. `'+14155550199`). */
function unescapeSpreadsheetCell(raw: string): string {
  return raw.replace(/^'(?=[=+\-@\t\r])/, "");
}

function parseTags(raw: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function slugifyHandle(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseNonNegativeMoneyMinor(raw: string, currency: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, "");
  if (!cleaned || !/^\d+(?:\.\d{1,4})?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  return inputToMinor(num, currency);
}

type DraftVariant = {
  priceMinor: number;
  compareAtMinor?: number;
  sku?: string;
  barcode?: string;
  weightGrams?: number;
  taxable?: boolean;
  requiresShipping?: boolean;
  options?: { name: string; value: string }[];
};

export function parseProductsCsv(rawText: string, currency = "USD"): ParsedCsvResult<ParsedProductImport> {
  if (rawText.includes("\0")) {
    return {
      items: [],
      errors: [{ row: 1, key: "file", message: "CSV file contains invalid NUL bytes." }],
      totalDataRows: 0,
      truncated: false,
    };
  }
  const { headers, rows, truncated } = parseCsvText(rawText);
  if (headers.length === 0) {
    return { items: [], errors: [{ row: 1, key: "file", message: "CSV file is empty." }], totalDataRows: 0, truncated: false };
  }
  const read = cellReader(headers);
  const errors: CsvRowError[] = [];

  type ProductGroup = {
    rowNumber: number;
    handle: string;
    title: string;
    descriptionHtml?: string | undefined;
    vendor?: string | undefined;
    productType?: string | undefined;
    tags: string[];
    status: "active" | "draft" | "unlisted" | "archived";
    seoTitle?: string | undefined;
    seoDescription?: string | undefined;
    variants: DraftVariant[];
  };

  const groups = new Map<string, ProductGroup>();
  const orderedHandles: string[] = [];

  for (const row of rows) {
    const rawTitle = read(row.values, "title", "product title", "name");
    const rawHandle = read(row.values, "handle", "slug");
    const handle = rawHandle ? rawHandle.toLowerCase() : slugifyHandle(rawTitle);
    const keyLabel = handle || rawTitle || `Row ${row.rowNumber}`;

    if (!handle || !HANDLE_RE.test(handle)) {
      errors.push({
        row: row.rowNumber,
        key: keyLabel,
        message: "Handle must use lowercase letters, digits, hyphens, or underscores.",
      });
      continue;
    }

    const existing = groups.get(handle);
    if (!existing) {
      if (!rawTitle) {
        errors.push({ row: row.rowNumber, key: handle, message: "Title is required for the first row of a product." });
        continue;
      }
      if (rawTitle.length > 255) {
        errors.push({ row: row.rowNumber, key: handle, message: "Title must be 255 characters or fewer." });
        continue;
      }
    }

    const rawPrice = read(row.values, "variant price", "price");
    const rawCompare = read(row.values, "variant compare at price", "compare at price", "compare_at_price");
    const rawSku = read(row.values, "variant sku", "sku");
    const rawBarcode = read(row.values, "variant barcode", "barcode");
    const rawGrams = read(row.values, "variant grams", "weight grams", "weight_grams");
    const rawTaxable = read(row.values, "variant taxable", "taxable");
    const rawShipping = read(row.values, "variant requires shipping", "requires shipping", "requires_shipping");

    const options: { name: string; value: string }[] = [];
    const seenOptNames = new Set<string>();
    const inheritedOptions = existing?.variants[0]?.options ?? [];
    for (const n of [1, 2, 3]) {
      const explicitName = read(row.values, `option${n} name`, `option ${n} name`);
      const optVal = read(row.values, `option${n} value`, `option ${n} value`);
      const optName = explicitName || inheritedOptions[n - 1]?.name || "";
      if (optName && optVal && !(optName.toLowerCase() === "title" && optVal.toLowerCase() === "default title")) {
        const lowerName = optName.toLowerCase();
        if (!seenOptNames.has(lowerName)) {
          seenOptNames.add(lowerName);
          options.push({ name: optName, value: optVal });
        }
      }
    }

    // Secondary rows in Shopify exports may exist only for extra product images with no variant price/SKU/options.
    const isImageOnlyContinuation = Boolean(existing) && !rawPrice && !rawSku && !rawBarcode && options.length === 0;
    if (isImageOnlyContinuation) continue;

    let priceMinor: number | null = null;
    if (rawPrice !== "") {
      priceMinor = parseNonNegativeMoneyMinor(rawPrice, currency);
      if (priceMinor === null) {
        errors.push({ row: row.rowNumber, key: handle, message: `Invalid price "${rawPrice}". Use a non-negative number.` });
        continue;
      }
    } else {
      errors.push({ row: row.rowNumber, key: handle, message: "Variant Price is required (use 0 for free products)." });
      continue;
    }

    let compareAtMinor: number | undefined;
    if (rawCompare !== "") {
      const parsedCompare = parseNonNegativeMoneyMinor(rawCompare, currency);
      if (parsedCompare === null) {
        errors.push({ row: row.rowNumber, key: handle, message: `Invalid compare-at price "${rawCompare}".` });
        continue;
      }
      compareAtMinor = parsedCompare;
    }

    let weightGrams: number | undefined;
    if (rawGrams !== "") {
      const parsedGrams = Number(rawGrams);
      if (!Number.isInteger(parsedGrams) || parsedGrams < 0 || parsedGrams > 2_147_483_647) {
        errors.push({ row: row.rowNumber, key: handle, message: `Invalid weight "${rawGrams}" (must be whole grams).` });
        continue;
      }
      weightGrams = parsedGrams;
    }

    const parsedTaxable = parseOptionalBoolean(rawTaxable);
    const parsedShipping = parseOptionalBoolean(rawShipping);
    const variant: DraftVariant = {
      priceMinor,
      ...(compareAtMinor !== undefined ? { compareAtMinor } : {}),
      ...(rawSku ? { sku: rawSku } : {}),
      ...(rawBarcode ? { barcode: rawBarcode } : {}),
      ...(weightGrams !== undefined ? { weightGrams } : {}),
      ...(parsedTaxable !== undefined ? { taxable: parsedTaxable } : {}),
      ...(parsedShipping !== undefined ? { requiresShipping: parsedShipping } : {}),
      ...(options.length > 0 ? { options } : {}),
    };

    if (existing) {
      existing.variants.push(variant);
      continue;
    }

    const rawStatus = read(row.values, "status").toLowerCase();
    const rawPublished = parseOptionalBoolean(read(row.values, "published"));
    let status: "active" | "draft" | "unlisted" | "archived" = "draft";
    if (rawStatus) {
      if (!PRODUCT_STATUSES.has(rawStatus)) {
        errors.push({
          row: row.rowNumber,
          key: handle,
          message: `Invalid status "${rawStatus}". Use active, draft, unlisted, or archived.`,
        });
        continue;
      }
      status = rawStatus as "active" | "draft" | "unlisted" | "archived";
    } else if (rawPublished !== undefined) {
      status = rawPublished ? "active" : "draft";
    }

    const descriptionHtml = read(row.values, "body (html)", "description html", "description_html", "description") || undefined;
    const vendor = read(row.values, "vendor") || undefined;
    const productType = read(row.values, "type", "product type", "product_type") || undefined;
    const tags = parseTags(read(row.values, "tags"));
    const seoTitle = read(row.values, "seo title", "seo_title") || undefined;
    const seoDescription = read(row.values, "seo description", "seo_description") || undefined;

    groups.set(handle, {
      rowNumber: row.rowNumber,
      handle,
      title: rawTitle,
      descriptionHtml,
      vendor,
      productType,
      tags,
      status,
      seoTitle,
      seoDescription,
      variants: [variant],
    });
    orderedHandles.push(handle);
  }

  const items: ParsedProductImport[] = orderedHandles.map((handle) => {
    const g = groups.get(handle)!;
    const seo = g.seoTitle || g.seoDescription
      ? {
          ...(g.seoTitle ? { title: g.seoTitle } : {}),
          ...(g.seoDescription ? { description: g.seoDescription } : {}),
        }
      : undefined;
    const shared: Record<string, unknown> = {
      title: g.title,
      status: g.status,
      ...(g.descriptionHtml !== undefined ? { descriptionHtml: g.descriptionHtml } : {}),
      ...(g.vendor !== undefined ? { vendor: g.vendor } : {}),
      ...(g.productType !== undefined ? { productType: g.productType } : {}),
      ...(g.tags.length > 0 ? { tags: g.tags } : {}),
      ...(seo ? { seo } : {}),
    };
    const firstPrice = g.variants[0]?.priceMinor ?? 0;
    return {
      rowNumber: g.rowNumber,
      handle: g.handle,
      title: g.title,
      status: g.status,
      variantCount: g.variants.length,
      priceDisplay: formatMoney(firstPrice, currency),
      createBody: {
        ...shared,
        handle: g.handle,
        variants: g.variants,
      },
      updateBody: shared,
    };
  });

  return { items, errors, totalDataRows: rows.length, truncated };
}

export type CustomerCsvResult = ParsedCsvResult<ParsedCustomerImport> & {
  columns?: { email: string | undefined; firstName: string | undefined; lastName: string | undefined };
};

export function parseCustomersCsv(rawText: string): CustomerCsvResult {
  if (rawText.includes("\0")) {
    return {
      items: [],
      errors: [{ row: 1, key: "file", message: "CSV file contains invalid NUL bytes." }],
      totalDataRows: 0,
      truncated: false,
    };
  }
  const { headers, rows, truncated } = parseCsvText(rawText);
  if (headers.length === 0) {
    return { items: [], errors: [{ row: 1, key: "file", message: "CSV file is empty." }], totalDataRows: 0, truncated: false };
  }
  const read = cellReader(headers);
  const errors: CsvRowError[] = [];
  const items: ParsedCustomerImport[] = [];
  const seenEmails = new Map<string, number>();
  const column = (...aliases: string[]) => aliases.find((alias) => headers.includes(alias));
  const columns = {
    email: column("email", "email address", "customer email"),
    firstName: column("first name", "first_name", "firstname"),
    lastName: column("last name", "last_name", "lastname"),
  };

  for (const row of rows) {
    const rawEmail = columns.email ? read(row.values, columns.email).toLowerCase() : "";
    if (!rawEmail || !EMAIL_RE.test(rawEmail) || rawEmail.length > 254) {
      errors.push({
        row: row.rowNumber,
        key: rawEmail || `Row ${row.rowNumber}`,
        message: "A valid email address is required.",
      });
      continue;
    }
    const previousRow = seenEmails.get(rawEmail);
    if (previousRow !== undefined) {
      errors.push({
        row: row.rowNumber,
        key: rawEmail,
        message: `Same email address as row ${previousRow}.`,
      });
      continue;
    }
    seenEmails.set(rawEmail, row.rowNumber);

    const firstName = columns.firstName ? read(row.values, columns.firstName) || undefined : undefined;
    const lastName = columns.lastName ? read(row.values, columns.lastName) || undefined : undefined;
    const rawPhone = unescapeSpreadsheetCell(read(row.values, "phone", "customer phone"));
    const phone = rawPhone || undefined;
    const note = read(row.values, "note", "notes") || undefined;
    const tags = parseTags(read(row.values, "tags"));
    const taxExempt = parseOptionalBoolean(read(row.values, "tax exempt", "tax_exempt"));
    const marketingState = parseEmailMarketingState(
      read(row.values, "accepts email marketing", "accepts_marketing", "email marketing", "marketing"),
    );

    const address1 = read(row.values, "default address address1", "address1", "address 1");
    const address2 = read(row.values, "default address address2", "address2", "address 2") || undefined;
    const city = read(row.values, "default address city", "city") || undefined;
    const company = read(row.values, "default address company", "company") || undefined;
    const provinceCode = read(row.values, "default address province code", "province code", "province_code", "state") || undefined;
    const countryCode = read(row.values, "default address country code", "country code", "country_code", "country").toUpperCase();
    const zip = read(row.values, "default address zip", "zip", "postal code", "postal_code") || undefined;
    const addressPhone = unescapeSpreadsheetCell(read(row.values, "default address phone", "address phone")) || undefined;

    let addresses: Record<string, unknown>[] | undefined;
    if (address1) {
      if (!/^[A-Z]{2}$/.test(countryCode)) {
        errors.push({
          row: row.rowNumber,
          key: rawEmail,
          message: "Rows with an address require a 2-letter Country Code (for example US or CA).",
        });
        continue;
      }
      addresses = [
        {
          address1,
          countryCode,
          ...(address2 ? { address2 } : {}),
          ...(city ? { city } : {}),
          ...(company ? { company } : {}),
          ...(provinceCode ? { provinceCode } : {}),
          ...(zip ? { zip } : {}),
          ...(addressPhone ? { phone: addressPhone } : {}),
          ...(firstName ? { firstName } : {}),
          ...(lastName ? { lastName } : {}),
        },
      ];
    }

    const body: Record<string, unknown> = {
      email: rawEmail,
      source: "import",
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      ...(phone ? { phone } : {}),
      ...(note ? { note } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(taxExempt !== undefined ? { taxExempt } : {}),
      ...(marketingState ? { emailMarketingConsent: { marketingState } } : {}),
      ...(addresses ? { addresses } : {}),
    };

    const displayName = [firstName, lastName].filter(Boolean).join(" ") || rawEmail;
    items.push({
      rowNumber: row.rowNumber,
      email: rawEmail,
      displayName,
      marketingState,
      tagsCount: tags.length,
      body,
    });
  }

  return { items, errors, totalDataRows: rows.length, truncated, columns };
}

export function sampleCsvFor(resource: CsvImportResource): string {
  if (resource === "products") {
    return [
      "Handle,Title,Body (HTML),Vendor,Type,Tags,Status,Option1 Name,Option1 Value,Variant SKU,Variant Price,Variant Taxable,Variant Requires Shipping",
      'canvas-tote,Canvas Tote,"<p>Heavyweight cotton tote bag.</p>",Northwind,Bags,"accessories, everyday",active,Color,Natural,TOTE-NAT-01,28.00,true,true',
      "canvas-tote,,,,,,,Color,Slate,TOTE-SLT-01,28.00,true,true",
      'ceramic-mug,Ceramic Mug,"<p>12 oz stoneware mug.</p>",Northwind,Drinkware,"kitchen, gift",draft,Title,Default Title,MUG-12OZ,16.50,true,true',
    ].join("\n");
  }
  return [
    "First Name,Last Name,Email,Accepts Email Marketing,Phone,Default Address Address1,Default Address City,Default Address Province Code,Default Address Country Code,Default Address Zip,Tax Exempt,Tags,Note",
    'Alex,Rivera,alex.rivera@example.com,yes,+14155550199,123 Market St,San Francisco,CA,US,94105,no,"vip, wholesale",Preferred morning delivery',
    'Sam,Patel,sam.patel@example.com,no,,400 King St W,Toronto,ON,CA,M5V 1K2,no,newsletter,',
  ].join("\n");
}
