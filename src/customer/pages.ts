// The pages of the sign-in: email, code, and a plain message. Server-rendered, escaped by default, no scripts. They reuse the checkout's
// frame and stylesheet so a shopper sees one family of pages.
import { esc, page } from "../checkout/pages.ts";

const STYLE = `<style>
.signin h1 { margin: 0 0 .5rem; font-size: 1.5rem; } .signin p { margin: 0 0 1rem; }
.signin label { display: block; font-weight: 600; margin: 1rem 0 .35rem; }
.signin input[type=email], .signin input[type=text] { width: 100%; min-height: 3rem; padding: .6rem .8rem; border: 1px solid #999; border-radius: 6px; font: inherit; }
.signin input.code { letter-spacing: .35em; font-size: 1.4rem; text-align: center; }
.signin .actions { margin-top: 1.25rem; } .signin .quiet { color: #555; font-size: .9rem; }
</style>`;

type Shell = { shopName?: string | null; storefrontUrl: string; /** `/authentication/<shop id>`: where the forms post. */ base: string };
const frame = (title: string, body: string, shell: Shell) =>
  page(title, `<main id="main" class="narrow signin"><div class="card">${body}</div></main>`, { shopName: shell.shopName, homeUrl: shell.storefrontUrl, head: STYLE });
const alert = (message?: string) => (message ? `<p class="error" role="alert">${esc(message)}</p>` : "");

export const emailPage = (ctx: string, shell: Shell, opts: { error?: string; email?: string } = {}) => frame("Sign in", `
<h1>Sign in</h1><p>Enter your email address. We will send you a six-digit code. There is no password.</p>${alert(opts.error)}
<form method="post" action="${esc(shell.base)}/login/email" novalidate>
<input type="hidden" name="ctx" value="${esc(ctx)}">
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="email" inputmode="email" required autofocus value="${esc(opts.email ?? "")}">
<div class="actions"><button class="button primary" type="submit">Send me a code</button></div></form>`, shell);

export const codePage = (ctx: string, email: string, shell: Shell, opts: { error?: string; notice?: string } = {}) => frame("Enter your code", `
<h1>Check your email</h1><p>${opts.notice ? esc(opts.notice) : `If ${esc(email)} can receive mail, we sent a six-digit code to it.`} The code works for 10 minutes.</p>${alert(opts.error)}
<form method="post" action="${esc(shell.base)}/login/code" novalidate>
<input type="hidden" name="ctx" value="${esc(ctx)}">
<label for="code">Code</label>
<input id="code" class="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus>
<div class="actions"><button class="button primary" type="submit">Sign in</button></div></form>
<p class="quiet">Wrong address? <a href="${esc(shell.base)}/login/restart?ctx=${encodeURIComponent(ctx)}">Start again</a>.</p>`, shell);

export const messagePage = (title: string, message: string, shell: Shell, link?: { href: string; text: string }) => frame(title,
  `<h1>${esc(title)}</h1><p role="alert">${esc(message)}</p>${link ? `<p><a class="button" href="${esc(link.href)}">${esc(link.text)}</a></p>` : ""}`, shell);
