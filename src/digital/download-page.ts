import { escapeHtml } from "../http/html.ts";

export const GONE_STYLE = `html{color-scheme:light dark;font:1rem/1.5 system-ui,sans-serif}body{margin:0;color:light-dark(#1c1917,#fafaf9)}header{display:flex;align-items:center;justify-content:space-between;gap:1rem;font-size:15px;padding:1rem 2rem;border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent);font-weight:600}a{font-size:14px;font-weight:400;color:inherit;text-decoration:none}a:hover{text-decoration:underline}main{max-width:25rem;margin:auto;padding:3rem 1.25rem;font-size:.875rem}h1{font-size:1.5rem;line-height:1.25;font-weight:600;letter-spacing:-.03em;margin:0 0 1.5rem}`;
export function downloadPage(title: string, text: string, name?: string, storefrontUrl?: string) {
  const shop = name && storefrontUrl && URL.canParse(storefrontUrl) && /^https?:\/\//i.test(storefrontUrl)
    ? `<nav><a href="${escapeHtml(storefrontUrl)}">Shop</a></nav>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${GONE_STYLE}</style></head><body><header>${escapeHtml(name || "Order downloads")}${shop}</header><main><h1>${escapeHtml(title)}</h1>${text ? `<p>${escapeHtml(text)}</p>` : ""}</main></body></html>`;
}
export const GONE_TEXT: Record<string, [string, string]> = {
  revoked: ["This download is no longer available", "The link was withdrawn. Contact the shop if you think this is a mistake."],
  expired: ["This download link expired", "Contact the shop and quote your order number."],
  exhausted: ["This download has reached its limit", "The file was downloaded as many times as the shop allows. Contact the shop for a new link."],
  order: ["This download is not available for this order", "The order was cancelled, refunded or is under review. Contact the shop if you think this is a mistake."],
};
