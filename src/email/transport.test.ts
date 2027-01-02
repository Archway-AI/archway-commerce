// The three adapters against local stand-ins: a fake Resend HTTP server and a tiny in-process SMTP sink. No live send.
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { Socket } from "node:net";
import { afterEach, describe, test } from "node:test";
import { createTransport } from "nodemailer";
import { setLogSink } from "../ops/log.ts";
import { emailDepsFromEnv, normalizeSmtpSecurity } from "./config.ts";
import { EmailSendError, logTransport, maskAddress, resendTransport, smtpTransport } from "./transport.ts";
import type { EmailMessage } from "./transport.ts";

const MESSAGE: EmailMessage = {
  from: "Mock Shop <orders@shop.example>", to: "ada@example.com", subject: "Order #1001 confirmed",
  html: "<p>Thanks, Ada</p>", text: "Thanks, Ada",
};
const KEY = "0198f6a0-0000-7000-8000-000000000001";

// ---- fake Resend -----------------------------------------------------------------------------

type Seen = { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string };
async function fakeResend(reply: { status: number; body?: unknown } = { status: 200, body: { id: "em_1" } }) {
  const seen: Seen[] = [];
  const script = { ...reply };
  const server: Server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(script.status, { "content-type": "application/json" }).end(script.body === undefined ? "" : JSON.stringify(script.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}`, seen, script,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

// ---- tiny SMTP sink --------------------------------------------------------------------------

type Mail = { mailFrom: string; rcpt: string[]; data: string; auth: string | null };
/** Speaks just enough SMTP for nodemailer: EHLO (no STARTTLS offered), AUTH PLAIN, MAIL, RCPT, DATA, QUIT. */
async function smtpSink() {
  const mails: Mail[] = [];
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const mail: Mail = { mailFrom: "", rcpt: [], data: "", auth: null };
    let buffer = "";
    let mode: "command" | "auth" | "data" = "command";
    const say = (line: string) => socket.write(`${line}\r\n`);
    say("220 sink ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at: number;
      while ((at = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (mode === "data") {
          if (line === ".") { mode = "command"; mails.push({ ...mail, rcpt: [...mail.rcpt] }); say("250 queued"); } else mail.data += `${line.startsWith("..") ? line.slice(1) : line}\r\n`;
        } else if (mode === "auth") {
          mail.auth = Buffer.from(line, "base64").toString("utf8").replaceAll("\0", "|");
          mode = "command"; say("235 ok");
        } else if (/^EHLO/i.test(line)) say("250-sink\r\n250-AUTH PLAIN\r\n250 8BITMIME");
        else if (/^AUTH PLAIN/i.test(line)) {
          const inline = line.slice("AUTH PLAIN".length).trim();
          if (inline) { mail.auth = Buffer.from(inline, "base64").toString("utf8").replaceAll("\0", "|"); say("235 ok"); } else { mode = "auth"; say("334 "); }
        } else if (/^MAIL FROM:/i.test(line)) { mail.mailFrom = /<([^>]*)>/.exec(line)?.[1] ?? ""; say("250 ok"); }
        else if (/^RCPT TO:/i.test(line)) { mail.rcpt.push(/<([^>]*)>/.exec(line)?.[1] ?? ""); say("250 ok"); }
        else if (/^DATA/i.test(line)) { mode = "data"; mail.data = ""; say("354 go"); }
        else if (/^STARTTLS/i.test(line)) say("502 STARTTLS is not supported here");
        else if (/^QUIT/i.test(line)) { say("221 bye"); socket.end(); }
        else say("250 ok");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { port, mails, close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }) };
}

describe("email transports", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const close of closers.splice(0)) await close(); });

  test("resend: POST /emails with a bearer key, the idempotency key, a user agent and the message as JSON", async () => {
    const api = await fakeResend();
    closers.push(api.close);
    await resendTransport({ apiKey: "re_test_key", baseUrl: api.baseUrl }).send(MESSAGE, KEY);

    assert.equal(api.seen.length, 1);
    const [hit] = api.seen;
    assert.equal(hit.method, "POST");
    assert.equal(hit.url, "/emails");
    assert.equal(hit.headers.authorization, "Bearer re_test_key");
    assert.equal(hit.headers["content-type"], "application/json");
    assert.equal(hit.headers["idempotency-key"], KEY);
    assert.match(String(hit.headers["user-agent"]), /^archway-commerce\//, "Resend answers 403 to a request without a User-Agent");
    assert.deepEqual(JSON.parse(hit.body), { from: MESSAGE.from, to: ["ada@example.com"], subject: MESSAGE.subject, html: MESSAGE.html, text: MESSAGE.text });
  });

  test("resend: an error response throws with its status and Resend's error name, never the key; a retry sends the same key", async () => {
    const api = await fakeResend({ status: 422, body: { statusCode: 422, name: "invalid_parameter", message: "Invalid `to` field." } });
    closers.push(api.close);
    const transport = resendTransport({ apiKey: "re_secret_value", baseUrl: api.baseUrl });
    await assert.rejects(transport.send(MESSAGE, KEY), (error: Error) => {
      assert.ok(error instanceof EmailSendError);
      assert.match(error.message, /HTTP 422 invalid_parameter: Invalid `to` field\./);
      assert.ok(!error.message.includes("re_secret_value"));
      return true;
    });
    api.script.status = 409;
    api.script.body = { name: "concurrent_idempotent_requests", message: "Another request with this key is in progress." };
    await assert.rejects(transport.send(MESSAGE, KEY), /HTTP 409 concurrent_idempotent_requests/);
    api.script.status = 502;
    api.script.body = undefined; // not JSON
    await assert.rejects(transport.send(MESSAGE, KEY), /HTTP 502/);
    assert.deepEqual(api.seen.map((s) => s.headers["idempotency-key"]), [KEY, KEY, KEY]);
  });

  test("resend: a connection that fails is an EmailSendError", async () => {
    const api = await fakeResend();
    const baseUrl = api.baseUrl;
    await api.close();
    await assert.rejects(resendTransport({ apiKey: "k", baseUrl }).send(MESSAGE, KEY), EmailSendError);
  });

  test("smtp: sends from, to, subject, both parts and a stable Message-ID, and logs in when given credentials", async () => {
    const sink = await smtpSink();
    closers.push(sink.close);
    const host = "smtp.shop.example";
    let lookups = 0;
    await smtpTransport({ host, security: "tls", user: "AKIAUSER", password: "p/ss+word" }, {
      resolve: async name => { assert.equal(name, host); lookups++; return [{ address: "93.184.216.34" }]; },
      deliver: (connection, message) => {
        assert.equal(connection.host, "93.184.216.34");
        assert.equal(connection.secure, true);
        assert.deepEqual(connection.tls, { servername: host, rejectUnauthorized: true, minVersion: "TLSv1.2" });
        return createTransport({ ...connection, host: "127.0.0.1", port: sink.port, secure: false, ignoreTLS: true }).sendMail(message);
      },
    }).send(MESSAGE, KEY);
    assert.equal(lookups, 1);

    assert.equal(sink.mails.length, 1);
    const [mail] = sink.mails;
    assert.equal(mail.mailFrom, "orders@shop.example");
    assert.deepEqual(mail.rcpt, ["ada@example.com"]);
    assert.equal(mail.auth, "|AKIAUSER|p/ss+word");
    assert.match(mail.data, /^Subject: Order #1001 confirmed\r$/m);
    assert.match(mail.data, /^From: Mock Shop <orders@shop\.example>\r$/m);
    assert.match(mail.data, new RegExp(`^Message-ID: <${KEY}@shop\\.example>\\r$`, "m"));
    assert.match(mail.data, /Content-Type: text\/plain/);
    assert.match(mail.data, /Content-Type: text\/html/);
    assert.match(mail.data, /Thanks, Ada/);
  });

  test("smtp: the default security is STARTTLS and refuses to send in the clear", async () => {
    const sink = await smtpSink(); // offers no STARTTLS
    closers.push(sink.close);
    await assert.rejects(smtpTransport({ host: "smtp.shop.example" }, {
      resolve: async () => [{ address: "93.184.216.34" }],
      deliver: (connection, message) => createTransport({ ...connection, host: "127.0.0.1", port: sink.port }).sendMail(message),
    }).send(MESSAGE, KEY), (error: Error) => error instanceof EmailSendError && /smtp send failed/.test(error.message));
    assert.equal(sink.mails.length, 0);
  });

  test("smtp refuses private and mixed DNS answers before opening a connection", async () => {
    for (const addresses of [["127.0.0.1"], ["93.184.216.34", "fd00::1"], []]) {
      let deliveries = 0;
      const transport = smtpTransport({ host: "smtp.shop.example" }, {
        resolve: async () => addresses.map(address => ({ address })),
        deliver: async () => { deliveries++; },
      });
      await assert.rejects(transport.send(MESSAGE, KEY), /no public SMTP destination/);
      assert.equal(deliveries, 0);
    }
  });

  test("log: writes one structured line with the subject and a masked recipient, and nothing else about the person", async () => {
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try { await logTransport().send(MESSAGE, KEY); } finally { restore(); }
    assert.equal(lines.length, 1);
    const logged = JSON.parse(lines[0]);
    assert.deepEqual([logged.level, logged.event, logged.outboxId, logged.to, logged.subject], ["info", "email.log_only", KEY, "ad***@example.com", undefined]);
    assert.ok(!lines[0].includes("ada@example.com") && !lines[0].includes("Thanks, Ada"));
    assert.equal(maskAddress("a@b.co"), "a***@b.co");
    assert.equal(maskAddress("nonsense"), "***");
  });

  test("smtp config normalizes boolean SMTP_SECURE values (true -> tls, false -> starttls) and rejects invalid values", () => {
    assert.equal(normalizeSmtpSecurity(undefined), "starttls");
    assert.equal(normalizeSmtpSecurity(""), "starttls");
    assert.equal(normalizeSmtpSecurity("   "), "starttls");
    assert.equal(normalizeSmtpSecurity("starttls"), "starttls");
    assert.equal(normalizeSmtpSecurity("STARTTLS"), "starttls");
    assert.equal(normalizeSmtpSecurity("false"), "starttls");
    assert.equal(normalizeSmtpSecurity("FALSE"), "starttls");
    assert.equal(normalizeSmtpSecurity(" False "), "starttls");
    assert.equal(normalizeSmtpSecurity("tls"), "tls");
    assert.equal(normalizeSmtpSecurity("TLS"), "tls");
    assert.equal(normalizeSmtpSecurity("true"), "tls");
    assert.equal(normalizeSmtpSecurity("TRUE"), "tls");
    assert.equal(normalizeSmtpSecurity(" True "), "tls");

    for (const invalid of ["ssl", "none", "1", "0", "yes", "bogus"]) {
      assert.equal(normalizeSmtpSecurity(invalid), null, invalid);
      const deps = emailDepsFromEnv({
        EMAIL_PROVIDER: "smtp",
        EMAIL_FROM: "orders@shop.example",
        SMTP_HOST: "smtp.shop.example",
        SMTP_SECURITY: invalid,
      });
      assert.equal(deps.transport, undefined, invalid);
      assert.equal(deps.problem, "SMTP_SECURITY must be starttls or tls", invalid);
    }

    for (const valid of ["true", "TRUE", "false", "FALSE", "tls", "starttls", ""]) {
      const deps = emailDepsFromEnv({
        EMAIL_PROVIDER: "smtp",
        EMAIL_FROM: "orders@shop.example",
        SMTP_HOST: "smtp.shop.example",
        SMTP_SECURITY: valid,
      });
      assert.equal(deps.problem, undefined, valid);
      assert.equal(deps.transport?.name, "smtp", valid);
    }
  });
});
