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
  const code = esc(m.code).replace(/^(\d{3})(\d{3})$/, '$1<span style="padding-left:.3em">$2</span>');
  return {
    subject: `Your ${shop.replace(/[\r\n]+/g, " ")} sign-in code`,
    html: `<!doctype html><html><body style="font:14px/1.45 system-ui,Arial,sans-serif;color:#1a1d21;background:#f6f6f5"><main style="background:#fff;border:1px solid #e6e6e5;border-radius:12px;max-width:20.25rem;margin:2.5rem auto;padding:1rem;overflow-wrap:anywhere">
<div>${esc(shop)}</div>
<h1 style="font-size:18px;font-weight:500">Sign in to your account</h1>
<p>Your code is ${code}. It works once, for 10 minutes.</p>
<p>If you didn’t ask for a code, ignore this email.</p>
<footer style="margin:9rem -1rem 0;border-top:1px solid #e6e6e5;padding:1rem 1rem 0">${esc(shop)}</footer>
</main></body></html>`,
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
