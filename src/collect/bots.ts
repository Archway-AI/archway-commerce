// PURE: no database, no clock. Which user agents are automated: crawlers, link previewers, monitors, scrapers and headless browsers. Their beacons
// are not stored (collect/routes.ts ingestBatch) and the rows that predate the filter are left out of session counts (collect/bot-sql.ts).
//
// Conservative on purpose: a shopper's browser, WebView or in-app browser (Instagram, TikTok, the Facebook app without `externalhit`) is never a
// bot, and neither is an empty or unknown agent. The pattern is written in the subset of regex syntax JavaScript and PostgreSQL (`~*`) read alike,
// so the collector and the reports agree on every agent.

/** Named agents, matched as literal substrings (case-insensitive). */
const NAMED = [
  // search engines and their helpers
  "googlebot", "adsbot-google", "mediapartners-google", "google-inspectiontool", "storebot-google", "googleother", "feedfetcher-google", "apis-google",
  "bingbot", "bingpreview", "msnbot", "slurp", "duckduckbot", "baiduspider", "yandexbot", "yandex.com/bots", "exabot", "seznambot", "petalbot", "applebot",
  // link previews and social fetchers
  "facebookexternalhit", "facebookcatalog", "meta-externalagent", "meta-externalfetcher", "twitterbot", "linkedinbot", "slackbot", "discordbot", "telegrambot",
  "pinterestbot", "redditbot", "embedly", "skypeuripreview",
  // AI crawlers and agents' fetchers
  "gptbot", "chatgpt-user", "oai-searchbot", "claudebot", "claude-user", "claude-searchbot", "anthropic-ai", "perplexitybot", "perplexity-user", "ccbot",
  "bytespider", "amazonbot", "cohere-ai", "diffbot", "youbot",
  // SEO tools
  "semrushbot", "ahrefsbot", "mj12bot", "dotbot", "rogerbot", "screaming frog", "dataforseobot", "blexbot", "serpstatbot",
  // monitors and performance audits
  "uptime", "pingdom", "statuscake", "site24x7", "newrelicpinger", "datadog/synthetics", "checkly", "lighthouse", "pagespeed", "page speed insights", "gtmetrix",
  // headless browsers and HTTP libraries
  "headlesschrome", "phantomjs", "puppeteer", "playwright", "selenium",
  "curl/", "wget/", "python-requests", "python-urllib", "python-httpx", "aiohttp", "go-http-client", "java/", "libwww-perl", "scrapy", "apache-httpclient", "httpclient/",
] as const;

/** Generic shapes: a `…bot/`, `…bot;` or `…bot+` token, a standalone word "bot", and the crawler words. */
const GENERIC = ["[a-z0-9]bot(/|;|\\+|$)", "(^|[^a-z0-9])bot([^a-z0-9]|$)", "crawl", "spider", "scraper", "headless"] as const;

/** Device names that contain "bot" and are phones, not robots (CUBOT Android handsets). Removed before matching. */
export const BOT_LOOKALIKES = "cubot";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** One case-insensitive pattern, valid in JavaScript `RegExp` and PostgreSQL `~*`. */
export const BOT_USER_AGENT_PATTERN = [...NAMED.map(escape), ...GENERIC].join("|");

const BOT = new RegExp(BOT_USER_AGENT_PATTERN, "i");
const LOOKALIKES = new RegExp(BOT_LOOKALIKES, "gi");

/** True when the agent is a known crawler, previewer, monitor, scraper or headless browser. An empty or absent agent is not. */
export function isBotUserAgent(ua: string | null | undefined): boolean {
  if (typeof ua !== "string") return false;
  const s = ua.trim();
  if (!s) return false;
  return BOT.test(s.slice(0, 512).replace(LOOKALIKES, ""));
}

/** The agent a collected event names for itself: the pixel's `context.navigator.userAgent`, or a flat `context.userAgent`. */
export function eventUserAgent(context: Record<string, unknown> | null | undefined): string | undefined {
  const nav = context?.navigator;
  const fromNav = nav && typeof nav === "object" && !Array.isArray(nav) ? (nav as Record<string, unknown>).userAgent : undefined;
  if (typeof fromNav === "string" && fromNav.trim()) return fromNav;
  const flat = context?.userAgent;
  return typeof flat === "string" && flat.trim() ? flat : undefined;
}
