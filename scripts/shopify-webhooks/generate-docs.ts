// Writes docs/webhooks.md from the topic table. `node scripts/shopify-webhooks/generate-docs.ts`
import { writeFileSync } from "node:fs";
import { renderWebhookDoc } from "../../src/events/shopify/docs.ts";

const path = new URL("../../docs/webhooks.md", import.meta.url);
writeFileSync(path, renderWebhookDoc());
console.log(`wrote ${path.pathname}`);
