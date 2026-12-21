// The sign-in code email. It is sent at once, not through the outbox: the code is a secret that must not sit in a stored payload,
// and a shopper is waiting for it.
import { randomUUID } from "node:crypto";
import { EmailNotConfigured, isPlainAddress, recipientAllowed, requireReady } from "../email/config.ts";
import type { EmailDeps } from "../email/config.ts";
import { esc } from "../email/templates.ts";
import type { Rendered } from "../email/templates.ts";
import { logger } from "../ops/log.ts";
import { maskAddress } from "../email/transport.ts";

export function renderLoginCode(m: { shopName: string; code: string }): Rendered {
  const shop = m.shopName || "the shop";
  return {
    subject: `Your sign-in code for ${shop.replace(/[\r\n]+/g, " ")}`,
    html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#1a1d21"><p>Your sign-in code for ${esc(shop)} is:</p>
<p style="font-size:28px;letter-spacing:6px;font-weight:700">${esc(m.code)}</p>
<p>It works once, for 10 minutes. If you did not ask for it, you can ignore this email.</p></body></html>`,
    text: `Your sign-in code for ${shop} is ${m.code}.\nIt works once, for 10 minutes. If you did not ask for it, you can ignore this email.\n`,
  };
}

export type MailOutcome = "sent" | "blocked";

/**
 * Sends the code. Outside production only the allow-listed recipients get mail ("blocked": nothing is sent, and the page still reads the
 * same, so the form does not say which addresses are allowed). Throws EmailNotConfigured or the transport's error when sending fails.
 */
export async function sendLoginCode(deps: EmailDeps, to: string, rendered: Rendered): Promise<MailOutcome> {
  const ready = requireReady(deps);
  if (!isPlainAddress(to) || !recipientAllowed(ready.allowedRecipients, to)) {
    logger.info("customer.login_code.blocked", { to: maskAddress(to) });
    return "blocked";
  }
  await ready.transport.send({ from: ready.from, to, subject: rendered.subject, html: rendered.html, text: rendered.text }, randomUUID());
  return "sent";
}

export { EmailNotConfigured };
