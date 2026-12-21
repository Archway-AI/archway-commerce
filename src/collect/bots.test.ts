// collect/bots.ts: crawlers, previewers, monitors, scrapers and headless browsers are bots; a shopper's browser, WebView or in-app browser, and the
// agents test harnesses send, are not. The SQL pattern (collect/bot-sql.ts) agrees with the JavaScript one on every agent here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { isBotEventSql } from "./bot-sql.ts";
import { BOT_USER_AGENT_PATTERN, eventUserAgent, isBotUserAgent } from "./bots.ts";

const BOTS = [
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.69 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "AdsBot-Google (+http://www.google.com/adsbot.html)",
  "Mediapartners-Google",
  "Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)",
  "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
  "Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)",
  "DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)",
  "Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)",
  "Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)",
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
  "Twitterbot/1.0",
  "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
  "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
  "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  "Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)",
  "Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)",
  "Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)",
  "Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.com/)",
  "Mozilla/5.0 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)",
  "Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)",
  "Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)",
  "curl/8.7.1",
  "Wget/1.21.4",
  "python-requests/2.32.3",
  "Go-http-client/2.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/58.0.3029.110 Safari/537.36 Google Page Speed Insights",
  "Scrapy/2.11.2 (+https://scrapy.org)",
  "Some Generic Bot 1.0",
  "AcmeCrawler/0.9",
];

const HUMANS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.81 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 13; Pixel 7 Build/TQ3A.230901.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.39 Mobile Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 352.0.0.21.88 (iPhone14,5; iOS 17_6; en_US; en; scale=3.00; 1170x2532; 643498812)",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/485.0.0.40.109;FBBV/650000000;FBDV/iPhone14,5;FBMD/iPhone;FBSN/iOS;FBSV/17.6;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5]",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240905.003; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0.6613.146 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/483.0.0.53.109;]",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240905.003; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128.0.6613.146 Mobile Safari/537.36 trill_360001 BytedanceWebview/d8a21c6 musical_ly_2023600010",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [Pinterest/iOS]",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 TwitterAndroid LinkedInApp",
  "Mozilla/5.0 (Linux; Android 12; CUBOT X50 Build/SP1A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 10; CUBOT_P40) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 YaBrowser/24.10 Mobile Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 DuckDuckGo/7 Safari/605.1.15",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/343.0.695551749 Mobile/15E148 Safari/604.1",
  // what test harnesses send: the pixel tests' "t", undici's and Node's fetch, the checkout tests' made-up browser, nothing at all
  "t", "undici", "node", "TestBrowser/1.0", "Mozilla/5.0", "", "   ",
];

test("20+ real crawlers, previewers, monitors, scrapers and headless browsers are bots", () => {
  assert.ok(BOTS.length >= 20);
  for (const ua of BOTS) assert.equal(isBotUserAgent(ua), true, ua);
});

test("shoppers' browsers, WebViews, in-app browsers, phones named CUBOT and test harness agents are never bots", () => {
  for (const ua of HUMANS) assert.equal(isBotUserAgent(ua), false, ua);
  assert.equal(isBotUserAgent(null), false);
  assert.equal(isBotUserAgent(undefined), false);
});

test("the pattern is the shared JavaScript/PostgreSQL subset: no \\b, lookarounds or flags inside it", () => {
  assert.doesNotMatch(BOT_USER_AGENT_PATTERN, /\\b|\(\?/);
});

test("an event's own agent is the pixel's navigator one, else a flat userAgent; empty ones are none", () => {
  assert.equal(eventUserAgent({ navigator: { userAgent: "Twitterbot/1.0" }, userAgent: "x" }), "Twitterbot/1.0");
  assert.equal(eventUserAgent({ navigator: { userAgent: "" }, userAgent: "curl/8" }), "curl/8");
  assert.equal(eventUserAgent({ navigator: { userAgent: " \t " }, userAgent: "curl/8" }), "curl/8", "a blank navigator agent is none");
  assert.equal(eventUserAgent({ navigator: "nope" }), undefined);
  assert.equal(eventUserAgent({}), undefined);
  assert.equal(eventUserAgent(undefined), undefined);
});

test("PostgreSQL agrees with isBotUserAgent on every agent, read from context.navigator.userAgent or a flat context.userAgent", async () => {
  const t = await testDatabase("botsql");
  try {
    for (const ua of [...BOTS, ...HUMANS]) {
      for (const context of [{ navigator: { userAgent: ua } }, { userAgent: ua }]) {
        const { rows } = await t.db.execute<{ bot: boolean }>(sql`select ${isBotEventSql("x")} as bot from (select ${JSON.stringify(context)}::jsonb as context) x`);
        assert.equal(rows[0].bot, isBotUserAgent(ua), `${JSON.stringify(context)}`);
      }
      // A blank navigator agent falls back to the flat one; both sides trim before cutting at 512 characters.
      for (const context of [{ navigator: { userAgent: " \t\n\u00a0 " }, userAgent: ua }, { navigator: { userAgent: `\u3000 ${ua}\n` } }, { navigator: { userAgent: `${" ".repeat(600)}${ua}` } }]) {
        const { rows } = await t.db.execute<{ bot: boolean }>(sql`select ${isBotEventSql("x")} as bot from (select ${JSON.stringify(context)}::jsonb as context) x`);
        assert.equal(rows[0].bot, isBotUserAgent(eventUserAgent(context)), `${JSON.stringify(context)}`);
      }
    }
    const { rows } = await t.db.execute<{ bot: boolean }>(sql`select ${isBotEventSql("x")} as bot from (select '{}'::jsonb as context) x`);
    assert.equal(rows[0].bot, false, "a row with no agent is not a bot");
  } finally { await t.drop(); }
});
