// 发信的公共部分：从 .env 读 SMTP 设置、拼 MIME、调用发送函数（日报邮件、回执、告警邮件共用）。
// SMTP 账号与收件人只在 .env：SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / EMAIL_FROM（可省，默认 SMTP_USER）/ EMAIL_TO（逗号分隔）。
import { smtpSend, type MailTransport, type SmtpConfig } from "./smtp.ts";

export type MailSettings = SmtpConfig & { from: string; to: string[] };

let transport: MailTransport = smtpSend;
/** 测试用：换成假的发送函数。 */
export function setMailTransport(t: MailTransport) { transport = t; }

/** 从 .env 读 SMTP 设置；缺哪一项就返回缺的名字，不抛错。 */
export function smtpFromEnv(env = process.env): { cfg?: MailSettings; missing: string[] } {
  const need = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "EMAIL_TO"] as const;
  const missing = need.filter((k) => !env[k]?.trim());
  if (missing.length) return { missing };
  const to = env.EMAIL_TO!.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
  return {
    missing: [],
    cfg: { host: env.SMTP_HOST!.trim(), port: Number(env.SMTP_PORT ?? 587), user: env.SMTP_USER!.trim(), pass: env.SMTP_PASS!, from: (env.EMAIL_FROM ?? env.SMTP_USER!).trim(), to },
  };
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
const encWord = (s: string) => `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

/** 日报邮件的 Message-ID 以 aihot-medtech-<日期>- 开头：ZL 回复时据此认出是哪一期（W6）。 */
export const dailyMessageId = (day: string, from: string, now = Date.now()) => `<aihot-medtech-${day}-${now}@${from.split("@")[1] ?? "localhost"}>`;
export const isOwnMessageId = (id: string) => /<?aihot-medtech-/.test(id);

export interface MimeInput {
  from: string; fromName: string; to: string[]; subject: string; html?: string; text: string; day: string;
  now?: Date; messageId?: string; inReplyTo?: string;
}

export function buildMime(o: MimeInput): string {
  const boundary = `aihot-${o.day}-${Math.random().toString(36).slice(2, 10)}`;
  const head = [
    `From: ${encWord(o.fromName)} <${o.from}>`,
    `To: ${o.to.join(", ")}`,
    `Subject: ${encWord(o.subject)}`,
    `Date: ${(o.now ?? new Date()).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${o.messageId ?? dailyMessageId(o.day, o.from)}`,
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.inReplyTo}`] : []),
    "MIME-Version: 1.0",
  ];
  if (!o.html) return [...head, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(o.text), ""].join("\r\n");
  return [
    ...head,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(o.text),
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(o.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

/** 发一封信。失败抛错，错误信息里的密码打码。 */
export async function sendMail(smtp: MailSettings, mime: string, to = smtp.to): Promise<void> {
  try {
    await transport(smtp, { from: smtp.from, to, data: mime });
  } catch (err) {
    throw new Error((err as Error).message.replaceAll(smtp.pass, "***"));
  }
}
