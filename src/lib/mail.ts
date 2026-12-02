import nodemailer from "nodemailer";
import { siteUrl } from "./site.ts";
import { CODE_TTL_MINUTES } from "./auth.ts";
import { loginCodeEmail } from "./email/templates.ts";
import { resolveLang } from "./email/i18n.ts";

export function smtpConfigured(): boolean {
  return !!process.env.SMTP_HOST;
}

export function emailConfigured(): boolean {
  return smtpConfigured() || !!process.env.RESEND_API_KEY;
}

function fromAddress(): string {
  return process.env.MAIL_FROM || process.env.ALERT_FROM_EMAIL || "lidlr@localhost";
}

function replyToAddress(): string | undefined {
  return process.env.MAIL_REPLY_TO || undefined;
}

export type SendOpts = {
  headers?: Record<string, string>;
  replyTo?: string;
};

async function sendSmtp(to: string, subject: string, text: string, html?: string, opts?: SendOpts): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  if (!host) return false;
  try {
    const port = Number(process.env.SMTP_PORT || 587);
    const transport = nodemailer.createTransport({
      host,
      port,
      secure: process.env.SMTP_SECURE === "1" || port === 465,
      auth:
        process.env.SMTP_USER && process.env.SMTP_PASS
          ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
          : undefined,
    });
    await transport.sendMail({
      from: fromAddress(),
      to,
      subject,
      text,
      ...(html ? { html } : {}),
      replyTo: opts?.replyTo ?? replyToAddress(),
      ...(opts?.headers ? { headers: opts.headers } : {}),
    });
    return true;
  } catch (e) {
    console.error("[mail] SMTP send failed:", e instanceof Error ? e.message : e);
    return false;
  }
}

async function sendResend(to: string, subject: string, text: string, html?: string, opts?: SendOpts): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  try {
    const from = fromAddress();
    const payload: Record<string, unknown> = { from, to, subject, text };
    if (html) payload.html = html;
    const replyTo = opts?.replyTo ?? replyToAddress();
    if (replyTo) payload.reply_to = replyTo;
    if (opts?.headers) payload.headers = opts.headers;
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!r.ok) console.error("[mail] resend failed:", r.status, (await r.text()).slice(0, 300));
    return r.ok;
  } catch {
    return false;
  }
}

export async function sendMail(to: string, subject: string, text: string, html?: string, opts?: SendOpts): Promise<boolean> {
  if (smtpConfigured()) return sendSmtp(to, subject, text, html, opts);
  return sendResend(to, subject, text, html, opts);
}

export async function sendLoginCode(to: string, code: string, lang?: string | null): Promise<boolean> {
  if (!emailConfigured()) {
    console.warn("[mail] no email provider configured; sign-in email not sent.");
    return false;
  }
  // The code must never appear in the subject line (subjects are logged by
  // MTAs, spam filters and mail-search indexes).
  const msg = loginCodeEmail(code, CODE_TTL_MINUTES, {
    lang: resolveLang(lang),
    siteUrl: siteUrl(),
    supportEmail: process.env.SUPPORT_EMAIL || fromAddress(),
  });
  return sendMail(to, msg.subject, msg.text, msg.html);
}
