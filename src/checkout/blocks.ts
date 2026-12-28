// A shop controls placement and plain content. The checkout owns every element, class, icon and CSS property.
import { inboundGid } from "../format.ts";
import { createHmac } from "node:crypto";
import { UserError, object, readers } from "../admin/input.ts";
import { escapeHtml as esc } from "../http/html.ts";
import { hostAllowed, type UrlPolicy } from "../notifications/urls.ts";
import { hexColor, inkOn, parseLogoUrl } from "./theme.ts";

export const BLOCK_SLOTS = ["before_express_checkout", "after_order_summary", "before_pay_button", "thank_you_after_details", "order_status_after_details"] as const;
export type BlockSlot = typeof BLOCK_SLOTS[number];

const icons = {
  book: "M3 5Q8 3 12 6Q16 3 21 5V20Q16 18 12 21Q8 18 3 20ZM12 6V21",
  "shield-check": "M12 2L21 6V11Q21 18 12 22Q3 18 3 11V6ZM8 12L11 15L16 9",
  truck: "M2 17V5H15V17H9M15 9H19L22 13V17H21M9 18A3 3 0 1 1 3 18A3 3 0 1 1 9 18M21 18A3 3 0 1 1 15 18A3 3 0 1 1 21 18",
  sparkles: "M10 3L12 10L19 12L12 14L10 21L8 14L1 12L8 10ZM19 2V8M16 5H22",
  star: "M12 2L15 9L22 10L17 15L18 22L12 18L6 22L7 15L2 10L9 9Z",
  lock: "M5 10H19V21H5ZM8 10V6A4 4 0 1 1 16 6V10M12 14V17",
  gift: "M2 8H22V12H2ZM4 12V21H20V12M12 8V21M12 8C1 8 7 -5 12 8C23 8 17 -5 12 8",
  heart: "M12 21L4 13C-3 5 7 -1 12 6C17 -1 27 5 20 13Z",
} as const;

const invalid = (field: string, message: string) => new UserError(400, message, { field });
const plain = (limit: number) => (value: unknown, field: string) => {
  const text = readers.nonempty(value, field).trim();
  if (/[<>\u0000-\u001f\u007f\u2028\u2029]/.test(text) || [...text].length > limit) {
    throw invalid(field, `Use one line of plain text, up to ${limit} characters`);
  }
  return text;
};
export function identifier(value: unknown, field: string) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value) || Object.hasOwn(Object.prototype, value)) {
    throw invalid(field, "Use a short identifier of letters, digits, hyphens or underscores");
  }
  return value;
}
const color = (value: unknown, field: string) => hexColor(field, value);
const { fields, oneOf, optional, bool, int32 } = readers;

export function surveyPlain(value: unknown, max: number, field: string) {
  const text = readers.nonempty(value, field);
  if (/[<>\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]|https?:\/\/|javascript:|data:/iu.test(text) || [...text].length > max) {
    throw invalid(field, "Use one line of plain text without links, up to " + max + " characters");
  }
  return text.trim();
}

const surveyText = (max: number) => (value: unknown, field: string) => surveyPlain(value, max, field);

export function surveyOptions(value: unknown, min: number, field: string) {
  if (!Array.isArray(value) || value.length < min || value.length > 20) throw invalid(field, "Give " + min + " to 20 options");
  const options = value.map((entry, i) => {
    const prefix = field + "[" + i + "]";
    return fields(object(entry, prefix), { key: identifier, label: surveyText(100) }, { prefix });
  });
  if (new Set(options.map(item => item.key)).size !== options.length) throw invalid(field, "Option keys must be unique");
  return options;
}

const iconName = oneOf(...Object.keys(icons) as (keyof typeof icons)[]);
function readIcon(value: unknown, field: string) {
  if (typeof value === "string") return iconName(value, field);
  const icon = fields(object(value, field), { url: readers.nonempty, alt: plain(100) }, { prefix: field });
  try {
    const url = parseLogoUrl(icon.url);
    if (url) return { url, alt: icon.alt };
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
  }
  throw invalid(`${field}.url`, "Use an https icon on a shop host");
}

function readContent(value: unknown, field: string) {
  const body = object(value, field);
  const { type, ...data } = body;
  const options = { prefix: field };
  switch (type) {
    case "survey_card": {
      const survey = fields(data, {
        surveyKey: identifier, prompt: surveyText(200),
        questionType: oneOf("single_choice", "multi_response", "nps", "date", "open_ended"),
        options: optional((items, path) => surveyOptions(items, 2, path)),
        maxSelections: optional(int32), allowOther: optional(bool),
        otherLabel: optional(surveyText(100)), submitLabel: optional(surveyText(40)),
      }, options);
      const { questionType, allowOther, maxSelections } = survey;
      const choice = questionType === "single_choice" || questionType === "multi_response";
      if (choice !== Boolean(survey.options) || (!choice && allowOther !== undefined)) {
        throw invalid(field, "Only choice questions take options and support Other");
      }
      if (maxSelections !== undefined && (questionType !== "multi_response" || maxSelections < 1 || maxSelections > 20)) {
        throw invalid(field + ".maxSelections", "Use a limit of 1 to 20 for multiple responses only");
      }
      if (!allowOther && survey.otherLabel !== undefined) throw invalid(field + ".otherLabel", "Enable Other to label it");
      if (allowOther && survey.options?.some(item => item.key === "other")) throw invalid(field + ".options", "Other is already included");
      return { type, ...survey, submitLabel: survey.submitLabel ?? "Submit", otherLabel: allowOther ? survey.otherLabel ?? "Other" : undefined } as const;
    }
    case "upsell_offer": {
      const offer = fields(data, {
        heading: plain(100), ctaLabel: plain(40), mode: optional(oneOf("new_checkout", "one_click_order_amend")),
        variantIds: (ids, path) => {
          if (!Array.isArray(ids) || !ids.length || ids.length > 3) throw invalid(path, "Select one to three variants");
          const unique = new Set(ids.map((id: unknown) => {
            const match = typeof id === "string" && /^(?:gid:\/\/shopify\/ProductVariant\/)?([1-9]\d{0,18})$/.exec(inboundGid(id));
            if (!match || BigInt(match[1]) > 9223372036854775807n) throw invalid(path, "Use a product variant ID");
            return "gid://shopify/ProductVariant/" + match[1];
          }));
          if (unique.size !== ids.length) throw invalid(path, "Select distinct variants");
          return [...unique];
        },
        customAttributes: optional((items, path) => {
          if (!Array.isArray(items) || items.length > 5) throw invalid(path, "Use at most five line attributes");
          return items.map((entry, i) => {
            const prefix = path + "[" + i + "]";
            return fields(object(entry, prefix), { key: identifier, value: plain(128) }, { prefix });
          });
        }),
      }, options);
      return { type, ...offer } as const;
    }
    case "sms_opt_in": {
      const sms = fields(data, {
        heading: plain(120), placeholder: plain(60), defaultCountry: plain(2), ctaLabel: plain(40), consentCopy: plain(500), listKey: identifier,
      }, options);
      if (!/^[A-Z]{2}$/.test(sms.defaultCountry)) throw invalid(field + ".defaultCountry", "Use a two-letter country code");
      return { type, ...sms } as const;
    }
    case "support_launcher":
      return { type, ...fields(data, { label: plain(60), supportUrl: secureUrl }, options) } as const;
    case "rating_banner": {
      const parsed = fields(data, {
        score: plain(10), maxStars: int32, starStyle: oneOf("trustpilot", "stars"), starColor: color, label: plain(120),
        backgroundColor: color, backgroundEndColor: optional(color), borderColor: optional(color), textColor: optional(color),
      }, options);
      if (parsed.maxStars !== 5) throw invalid(`${field}.maxStars`, "A rating has five stars");
      return { type, ...parsed } as const;
    }
    case "trust_grid": {
      const { columns, items } = fields(data, {
        columns: int32,
        items: (raw, path) => {
          if (!Array.isArray(raw) || raw.length < 2 || raw.length > 6) throw invalid(path, "Give two to six highlights");
          return raw.map((item, i) => {
            const prefix = `${path}[${i}]`;
            return fields(object(item, prefix), { icon: readIcon, title: plain(60), subtitle: plain(120) }, { prefix });
          });
        },
      }, options);
      if (columns !== 1 && columns !== 2) throw invalid(`${field}.columns`, "Use one or two columns");
      return { type, columns, items } as const;
    }
    case "callout_banner":
      return { type, ...fields(data, { tone: oneOf("info", "success", "warning", "neutral"), title: plain(100), body: plain(280) }, options) } as const;
    case "quote_card":
      return { type, ...fields(data, { quote: plain(400), attribution: plain(100) }, options) } as const;
    case "control_holdout":
      fields(data, {}, options);
      return { type } as const;
    default:
      throw invalid(`${field}.type`, "Unknown checkout block type");
  }
}

type Content = ReturnType<typeof readContent>;
type Placement = { id: string; slot: BlockSlot; order: number; enabled: boolean; appId?: string };
type Experiment = { experimentId: string; sourceApp?: string };
export type Selected = Placement & Content & {
  suppliedBy?: string;
  surveyContext?: { orderId: string; subtotal: string; currencyCode: string };
  experiment?: Experiment & { variantKey: string };
};
type Split = Placement & { experiment: Experiment; variants: { variantKey: string; weight: number; block: Content }[] };
export type CheckoutBlock = Selected | Split | Provider;

function secureUrl(input: unknown, field: string) {
  const text = plain(1024)(input, field);
  let url: URL;
  try { url = new URL(text); } catch { throw invalid(field, "Use an HTTPS URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port || url.search) {
    throw invalid(field, "Use an HTTPS URL without credentials, a custom port, a query or a fragment");
  }
  return url.href;
}

function checkSurface(content: Content, slot: BlockSlot, field: string, provider = false) {
  if (content.type === "survey_card" && (!provider || slot !== "thank_you_after_details")) {
    throw invalid(field, "Only a thank-you app provider can supply a survey");
  }
  if ((content.type === "sms_opt_in" || content.type === "support_launcher") && slot !== "thank_you_after_details") {
    throw invalid(field, "SMS and support belong on the thank-you page only");
  }
  if (content.type === "upsell_offer" && slot === "order_status_after_details") {
    throw invalid(field, "Use a checkout or thank-you slot for an offer");
  }
  if (content.type === "upsell_offer" && content.mode === "one_click_order_amend" && slot !== "thank_you_after_details") {
    throw invalid(field + ".mode", "A one-click offer amends a paid order: it belongs on the thank-you page only");
  }
}

export type Provider = Placement & {
  source: "app"; appId: string; endpointUrl: string; timeoutMs: number; fallbackBlock?: Content; experiment?: never;
};

function readProvider(content: Record<string, unknown>, placement: Placement, prefix: string): Provider {
  if (placement.slot === "order_status_after_details") throw invalid(prefix, "Order status uses static content only");
  const provider = fields(content, {
    source: oneOf("app"), appId: identifier, endpointUrl: secureUrl, timeoutMs: int32, fallbackBlock: optional(readContent),
  }, { prefix });
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(provider.appId)) throw invalid(prefix + ".appId", "Use the installed app UUID");
  if (provider.timeoutMs < 1 || provider.timeoutMs > 800) throw invalid(prefix + ".timeoutMs", "Use 1–800 milliseconds");
  if (provider.fallbackBlock) checkSurface(provider.fallbackBlock, placement.slot, prefix);
  return { ...placement, ...provider };
}


function readPlacement(input: unknown, prefix: string): CheckoutBlock {
  const { id, slot, order, enabled, appId, experiment, variants, ...content } = object(input, prefix);
  const placementBase = fields({ id, slot, order, enabled }, { id: identifier, slot: oneOf(...BLOCK_SLOTS), order: int32, enabled: bool }, { prefix });
  if (content.source === "app" && experiment === undefined && variants === undefined) {
    return readProvider({ ...content, appId }, placementBase, prefix);
  }
  let ownerAppId: string | undefined;
  if (appId !== undefined) {
    if (typeof appId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(appId)) {
      throw invalid(prefix + ".appId", "Use the installed app UUID");
    }
    ownerAppId = appId;
  }
  const placement: Placement = ownerAppId ? { ...placementBase, appId: ownerAppId } : placementBase;
  const metadata = { experimentId: identifier, sourceApp: optional(identifier) };
  const path = prefix + ".experiment";
  if (variants === undefined) {
    const selection = experiment === undefined ? undefined :
      fields(object(experiment, path), { ...metadata, variantKey: identifier }, { prefix: path });
    return { ...placement, ...readContent(content, prefix), experiment: selection };
  }
  fields(content, {}, { prefix });
  const split = fields(object(experiment, path), metadata, { prefix: path });
  if (!Array.isArray(variants) || variants.length < 2 || variants.length > 10) throw invalid(prefix + ".variants", "Give two to ten variants");
  const parsed = variants.map((variant, index) => {
    const key = `${prefix}.variants[${index}]`;
    return fields(object(variant, key), { variantKey: identifier, weight: int32, block: readContent }, { prefix: key });
  });
  if (parsed.some((v) => v.weight < 1) || parsed.reduce((sum, v) => sum + v.weight, 0) !== 100) {
    throw invalid(prefix + ".variants", "Use positive integer percentages that add up to 100");
  }
  if (new Set(parsed.map((v) => v.variantKey)).size !== parsed.length) throw invalid(prefix + ".variants", "Variant keys must be unique");
  return { ...placement, experiment: split, variants: parsed };
}

export function parseProviderBlock(input: unknown): Selected {
  const block = readPlacement(input, "provider");
  if (!("type" in block)) throw invalid("provider", "Expected block content");
  checkSurface(block, block.slot, "provider", true);
  return block;
}

export function parseCheckoutBlocks(input: unknown): CheckoutBlock[] {
  if (!Array.isArray(input) || input.length > 10) throw invalid("blocks", "Give at most ten checkout blocks");
  const ids = new Set<string>();
  const experiments = new Set<string>();
  return input.map((item, index) => {
    const prefix = `blocks[${index}]`;
    const block = readPlacement(item, prefix);
    if (ids.has(block.id)) throw invalid(prefix + ".id", "Block IDs must be unique");
    ids.add(block.id);
    if ("variants" in block) {
      for (const variant of block.variants) checkSurface(variant.block, block.slot, prefix);
    } else if (!("source" in block)) checkSurface(block, block.slot, prefix);
    if (block.experiment) {
      const { experimentId } = block.experiment;
      if (experiments.has(experimentId)) throw invalid(prefix + ".experiment.experimentId", "An experiment belongs to one placement");
      experiments.add(experimentId);
    }
    return block;
  });
}

export function blockIconUrls(blocks: CheckoutBlock[]): string[] {
  const urls = new Set<string>();
  for (const block of blocks) {
    const contents = "source" in block ? (block.fallbackBlock ? [block.fallbackBlock] : [])
      : "variants" in block ? block.variants.map((v) => v.block) : [block];
    for (const content of contents) {
      if (content.type === "support_launcher") urls.add(content.supportUrl);
      if (content.type !== "trust_grid") continue;
      for (const { icon } of content.items) if (typeof icon !== "string") urls.add(icon.url);
    }
  }
  return [...urls];
}

export function selectCheckoutBlocks(blocks: CheckoutBlock[], context: { orgId: string; orgSecret?: string; cartToken?: string; assignments?: Record<string, string> }): Selected[] {
  const { orgId, orgSecret, cartToken } = context;
  const selected: Selected[] = [];
  for (const block of blocks) {
    if (!block.enabled || "source" in block) continue;
    const prior = block.experiment && context.assignments?.[block.experiment.experimentId];
    if (!("variants" in block)) {
      if (!prior || prior === block.experiment?.variantKey) selected.push(block);
      continue;
    }
    const { variants, experiment, ...placement } = block;
    if (prior) {
      const saved = variants.find((v) => v.variantKey === prior);
      if (saved) selected.push({ ...placement, ...saved.block, experiment: { ...experiment, variantKey: prior } });
      continue;
    }
    if (!orgSecret || !cartToken) continue;
    const digest = createHmac("sha256", orgSecret).update(`${orgId}:${experiment.experimentId}:${cartToken}`).digest();
    // Reduce the full big-endian digest one byte at a time without losing precision.
    let bucket = digest.reduce((remainder, byte) => (remainder * 256 + byte) % 100, 0);
    for (const variant of variants) {
      if (bucket < variant.weight) {
        selected.push({ ...placement, ...variant.block, experiment: { ...experiment, variantKey: variant.variantKey } });
        break;
      }
      bucket -= variant.weight;
    }
  }
  return selected.sort((a, b) => a.order - b.order);
}

function builtinIcon(icon: keyof typeof icons) {
  return `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${icons[icon]}"/></svg>`;
}

export const surveyStyle = `
.block-survey{overflow-wrap:anywhere}
.block-survey fieldset{border:0;padding:0;margin:0 0 .75rem;min-width:0}
.block-survey legend{padding:0;margin-bottom:.5rem;font-weight:600}
.block-survey label{display:block;padding:.35rem 0;cursor:pointer}
.block-survey input{accent-color:var(--accent)}
.block-survey :is(input[type=text],input[type=date],textarea){display:block;width:100%;padding:.75rem;font:inherit;color:var(--ink);background:var(--paper);border:1px solid var(--line);border-radius:var(--radius)}
.block-survey .survey-scale{display:flex;flex-wrap:wrap;gap:.25rem}
.block-survey .survey-scale label{display:grid;justify-items:center;min-width:2rem;gap:.25rem}
.block-survey [role=status]:empty{display:none}
.block-survey [role=status]{margin:0 0 .75rem}
.block-survey button{width:100%;min-height:44px;padding:.65rem 1rem;cursor:pointer;background:var(--accent);color:var(--accent-ink);border:0;border-radius:var(--radius);font:inherit;font-size:13px;font-weight:500}
.block-survey button:disabled{cursor:default;opacity:.65}
.block-survey code{display:block;width:fit-content;max-width:100%;margin-top:.5rem;padding:.25rem .5rem;border:1px dashed var(--accent);border-radius:var(--radius);user-select:all}`;

function surveyInputs(block: Extract<Selected, { type: "survey_card" }>) {
  switch (block.questionType) {
    case "single_choice":
    case "multi_response": {
      const single = block.questionType === "single_choice";
      const choice = (key: string, label: string) =>
        `<label><input type="${single ? "radio" : "checkbox"}" name="option" value="${esc(key)}"${single ? " required" : ""}> ${esc(label)}</label>`;
      const options = block.options!.map(({ key, label }) => choice(key, label));
      if (block.otherLabel) {
        options.push(choice("other", block.otherLabel),
          `<label>${esc(block.otherLabel)} (optional)<input type="text" name="otherText" maxlength="280"></label>`);
      }
      return options.join("");
    }
    case "nps": {
      const scale = Array.from({ length: 11 }, (_, score) =>
        `<label><input type="radio" name="npsScore" value="${score}" required> ${score}</label>`);
      return `<div class="survey-scale">${scale.join("")}</div>`;
    }
    case "date":
      return `<input type="date" name="dateAnswer" aria-label="${esc(block.prompt)}" required>`;
    case "open_ended":
      return `<textarea name="freeText" aria-label="${esc(block.prompt)}" maxlength="280" required></textarea>`;
  }
}

export function renderCheckoutBlocks(selected: Selected[], slot: BlockSlot, policy?: UrlPolicy, actions?: Map<string, import("./block-actions.ts").BlockAction[]>) {
  const origins = new Set<string>();
  const styles: string[] = [];
  const markup: string[] = [];
  for (const block of selected) {
    if (block.slot !== slot || block.type === "control_holdout") continue;
    const attr = `data-checkout-block="${block.id}"`;
    switch (block.type) {
      case "survey_card": {
        const action = actions?.get(block.id)?.[0];
        if (!action || slot !== "thank_you_after_details") break;
        if (!styles.includes(surveyStyle)) styles.push(surveyStyle);
        const limit = block.questionType === "multi_response" ? ` data-max-selections="${block.maxSelections ?? 21}"` : "";
        markup.push(`<form ${attr} class="box block-survey" data-survey="${esc(action.proof)}" data-question-type="${block.questionType}"${limit} method="post">
<fieldset><legend>${esc(block.prompt)}</legend>${surveyInputs(block)}</fieldset>
<p role="status"></p><button type="submit">${esc(block.submitLabel)}</button><div data-survey-followup hidden></div></form>`);
        break;
      }
      case "upsell_offer": {
        const items = actions?.get(block.id);
        if (!items?.length) break;
        const rows = items.map(item => {
          let image = "";
          if (item.image && policy && item.image.startsWith("https://") && hostAllowed(item.image, policy)) {
            origins.add(new URL(item.image).origin);
            image = `<img src="${esc(item.image)}" alt="" width="48" height="48">`;
          }
          return `<li>${image}<span>${esc(item.label ?? "")} · ${esc(item.price ?? "")}</span><button type="button" data-offer="${item.proof}"${item.oneClick ? " data-one-click" : ""}>${esc(block.ctaLabel)}</button></li>`;
        });
        markup.push(`<section ${attr} class="box block-offer"><h2>${esc(block.heading)}</h2><ul>${rows.join("")}</ul><p role="status"></p></section>`);
        break;
      }
      case "sms_opt_in": {
        const action = actions?.get(block.id)?.[0];
        if (action && slot === "thank_you_after_details") {
          markup.push(`<form ${attr} class="box block-sms" data-sms="${action.proof}" method="post"><h2>${esc(block.heading)}</h2>
<label>Mobile number<input type="tel" autocomplete="tel" maxlength="24" required placeholder="${esc(block.placeholder)}"></label><p role="status"></p>
<span class="hint">Include your country code. Default country: ${esc(block.defaultCountry)}.</span>
<label><input type="checkbox" required> ${esc(block.consentCopy)}</label>
<button type="submit">${esc(block.ctaLabel)}</button></form>`);
        }
        break;
      }
      case "support_launcher":
        if (slot === "thank_you_after_details" && policy && hostAllowed(block.supportUrl, policy)) {
          markup.push(`<a ${attr} class="block-support" rel="noopener noreferrer" href="${esc(block.supportUrl)}">${esc(block.label)}</a>`);
        }
        break;
      case "rating_banner": {
        const selector = `[${attr}]`;
        const bg = block.backgroundEndColor ? `linear-gradient(115deg,${block.backgroundColor},${block.backgroundEndColor})` : block.backgroundColor;
        styles.push(`${selector}{background:${bg};color:${block.textColor ?? inkOn(block.backgroundColor)};border:1px solid ${block.borderColor ?? block.backgroundColor};--stars:${block.starColor}}`);
        const stars = '<span>★</span>'.repeat(block.maxStars);
        markup.push(`<div ${attr} class="checkout-rating"><strong>${esc(block.score)}</strong><span class="stars ${block.starStyle}" aria-hidden="true">${stars}</span><span>${esc(block.label)}</span></div>`);
        break;
      }
      case "trust_grid": {
        const items = block.items.map(({ icon, title, subtitle }) => {
          let image = "";
          if (typeof icon === "string") image = builtinIcon(icon);
          else if (policy && hostAllowed(icon.url, policy)) {
            origins.add(new URL(icon.url).origin);
            image = `<img src="${esc(icon.url)}" alt="${esc(icon.alt)}" width="24" height="24">`;
          }
          return `<li>${image}<div><strong>${esc(title)}</strong><p>${esc(subtitle)}</p></div></li>`;
        });
        markup.push(`<ul ${attr} class="checkout-trust columns-${block.columns}">${items.join("")}</ul>`);
        break;
      }
      case "callout_banner":
        markup.push(`<aside ${attr} class="checkout-callout ${block.tone}"><strong>${esc(block.title)}</strong><p>${esc(block.body)}</p></aside>`);
        break;
      case "quote_card":
        markup.push(`<figure ${attr} class="checkout-quote"><blockquote>${esc(block.quote)}</blockquote><figcaption>${esc(block.attribution)}</figcaption></figure>`);
        break;
    }
  }
  return { html: markup.join(""), css: styles.join(""), iconOrigins: [...origins] };
}
