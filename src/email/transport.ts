// The one seam between the shop's emails and whatever sends them. Three adapters, chosen by EMAIL_PROVIDER:
//   resend  Resend's HTTP API (POST /emails), no SDK.
//   smtp    any SMTP server through nodemailer: Amazon SES's SMTP endpoint, Postmark, Mailgun, a company relay.
//   log     writes one structured log line with the delivery id and a masked recipient and sends nothing. The default. Never the
//           subject: a merchant template can put a gift-card code or any other live value in it.
// A transport sends one message and throws when it did not go. It never retries; the deliverer does.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { isPublicAddress } from "../events/egress.ts";
import { logger } from "../ops/log.ts";

export type EmailMessage = { from: string; to: string; subject: string; html: string; text: string };

export interface EmailTransport {
  readonly name: string;
  /** `key` is stable across retries of the same message (the outbox row id). Providers that support it dedupe on it. */
  send(message: EmailMessage, key: string): Promise<void>;
}

export class EmailSendError extends Error {}

/** `jo***@example.com`: enough to recognise an address in a log, not enough to use it. */
export const maskAddress = (address: string): string => {
  const at = address.lastIndexOf("@");
  if (at < 1) return "***";
  return `${address.slice(0, Math.min(2, at))}***${address.slice(at)}`;
};

const REQUEST_TIMEOUT_MS = 10_000;

// ---- log -------------------------------------------------------------------------------------

export const logTransport = (): EmailTransport => ({
  name: "log",
  async send(message, key) {
    logger.info("email.log_only", { note: "not sent", outboxId: key, to: maskAddress(message.to) });
  },
});

// ---- resend ----------------------------------------------------------------------------------

export type ResendOptions = { apiKey: string; baseUrl?: string; fetch?: typeof fetch };

/**
 * POST {baseUrl}/emails with `Authorization: Bearer <key>` and the message as JSON. `Idempotency-Key` makes a retry of a
 * request that did reach Resend return the first result instead of sending again (keys last 24 hours, up to 256 characters).
 * Resend refuses requests without a User-Agent (403, code 1010), and fetch's default is not guaranteed to send one.
 */
export function resendTransport({ apiKey, baseUrl = "https://api.resend.com", fetch: fetcher = fetch }: ResendOptions): EmailTransport {
  return {
    name: "resend",
    async send(message, key) {
      let res: Response;
      try {
        res = await fetcher(`${baseUrl.replace(/\/+$/, "")}/emails`, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "user-agent": "archway-commerce/1",
            "idempotency-key": key,
          },
          body: JSON.stringify({ from: message.from, to: [message.to], subject: message.subject, html: message.html, text: message.text }),
        });
      } catch (error) {
        throw new EmailSendError(`resend request failed: ${(error as Error).name}: ${(error as Error).message}`);
      }
      if (res.status >= 200 && res.status < 300) {
        await res.body?.cancel();
        return;
      }
      // Resend's error body names the problem (`name`, `message`). Keep a short piece of it; never the request.
      const body = (await res.json().catch(() => null)) as { name?: unknown; message?: unknown } | null;
      const name = typeof body?.name === "string" ? body.name : "";
      const detail = typeof body?.message === "string" ? body.message : "";
      throw new EmailSendError(`resend HTTP ${res.status}${name ? ` ${name}` : ""}${detail ? `: ${detail}` : ""}`.slice(0, 500));
    },
  };
}

// ---- smtp ------------------------------------------------------------------------------------

export type SmtpOptions = {
  host: string;
  port?: number;
  security?: "starttls" | "tls";
  user?: string;
  password?: string;
};

/** SMTP certificates identify the original DNS name. Passing the checked IP to nodemailer prevents a second lookup. */
export function smtpHostname(host: string): string | null {
  if (/[\s/:@?#%\\]/.test(host)) return null;
  const dnsName = domainToASCII(host).toLowerCase().replace(/\.$/, "");
  const labels = dnsName.split(".");
  if (isIP(dnsName) || dnsName.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return dnsName;
}

type SmtpResolver = (host: string) => Promise<{ address: string }[]>;
async function smtpConnection(options: SmtpOptions, resolve: SmtpResolver) {
  const name = smtpHostname(options.host);
  const security = options.security ?? "starttls";
  if (!name || !["starttls", "tls"].includes(security)) throw new EmailSendError("smtp send failed: a DNS hostname and TLS are required");
  const answers = await resolve(name);
  if (!answers.length || answers.some(answer => !isIP(answer.address) || !isPublicAddress(answer.address))) {
    throw new EmailSendError("smtp send failed: no public SMTP destination");
  }
  return {
    host: answers[0].address,
    port: options.port ?? (security === "tls" ? 465 : 587),
    secure: security === "tls",
    requireTLS: security === "starttls",
    tls: { servername: name, rejectUnauthorized: true, minVersion: "TLSv1.2" as const },
    auth: options.user ? { user: options.user, pass: options.password ?? "" } : undefined,
    connectionTimeout: REQUEST_TIMEOUT_MS,
    greetingTimeout: REQUEST_TIMEOUT_MS,
    socketTimeout: 30_000,
  };
}

type SmtpDelivery = (connection: Awaited<ReturnType<typeof smtpConnection>>, message: EmailMessage & { messageId: string }) => Promise<unknown>;
const sendSmtp: SmtpDelivery = async (connection, message) => {
  const { createTransport } = await import("nodemailer");
  return createTransport(connection).sendMail(message);
};

export function smtpTransport(options: SmtpOptions, ports: { resolve?: SmtpResolver; deliver?: SmtpDelivery } = {}): EmailTransport {
  const resolve = ports.resolve ?? (host => lookup(host, { all: true, verbatim: true }));
  const deliver = ports.deliver ?? sendSmtp;
  return {
    name: "smtp",
    async send(message, key) {
      const domain = message.from.slice(message.from.lastIndexOf("@") + 1).replace(/[^A-Za-z0-9.-]/g, "");
      try {
        const connection = await smtpConnection(options, resolve);
        await deliver(connection, { ...message, messageId: `<${key}@${domain || "archway.invalid"}>` });
      } catch (error) {
        if (error instanceof EmailSendError) throw error;
        // A remote relay controls its reply text and can echo credentials in an error.
        throw new EmailSendError("smtp send failed");
      }
    },
  };
}
