// ⑧ 邮件：出刊后把当天日报发到 ZL 的邮箱（D-020；W3.2 起是主渠道）。
// 版面：开头（没发出的期次、收到的反馈与拍板回执）→ 公众号版正文（链接可点）→ 待你决定 → 系统状况 → 回复格式。附纯文本版。
// 状态记在 data/state/email.json，每期只发一次（幂等）；失败每轮 tick 重试，直到当天次数上限。
// 出刊时间过了 alertAfterMinutes 还没出刊，发一封告警邮件（每天一次，data/state/email-alerts.json）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeJson, writeText } from "../lib/jsonl.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjAt, bjWeekday } from "../lib/time.ts";
import { loadSelection } from "../lib/config.ts";
import type { Edition } from "../compose/index.ts";
import { editionExists } from "../compose/index.ts";
import { loadPublishConfig, publishRow, readEdition } from "./index.ts";
import { articleTitle, renderWechatHtml } from "./wechat-html.ts";
import { buildMime, dailyMessageId, sendMail, smtpFromEnv } from "./mail.ts";
import { systemStatus, type StatusBlock } from "./status.ts";
import { openProposals, type Proposal } from "../feedback/proposals.ts";
import { inboxReceipt } from "../feedback/email-reply.ts";
import { isWeeklyDay, writeWeekly } from "../ops/weekly.ts";

export { setMailTransport, smtpFromEnv } from "./mail.ts";

export interface EmailConfig {
  enabled: boolean;
  fromName: string;
  maxAttemptsPerDay: number;
  /** 出刊时间过后多少分钟还没出刊，就发告警邮件 */
  alertAfterMinutes: number;
}

export interface EmailRow {
  day: string;
  status: "sent" | "failed" | "skipped";
  subject?: string;
  to?: number;
  sentAt?: string;
  messageId?: string;
  attempts: number;
  lastAttemptAt?: string;
  lastError?: string;
}

const stateFile = () => paths.state("email.json");
const alertFile = () => paths.state("email-alerts.json");
export const emailPreviewFile = (day: string) => join(paths.root, "daily-feed", "email", `${day}.html`);

export function loadEmailConfig(): EmailConfig {
  return { enabled: false, fromName: "外科器械日报", maxAttemptsPerDay: 6, alertAfterMinutes: 60, ...(loadPublishConfig() as { email?: Partial<EmailConfig> }).email };
}

const allRows = () => readJson<Record<string, EmailRow>>(stateFile(), {});
export const emailRow = (day: string): EmailRow | undefined => allRows()[day];

function saveRow(row: EmailRow) {
  const all = allRows();
  all[row.day] = row;
  writeJson(stateFile(), all);
}

/** 上一次成功发出日报邮件的时刻（不算 day 这一期）：开头回执、开发记录都从这之后算。 */
export function lastSentAt(exceptDay?: string): string | undefined {
  return Object.values(allRows()).filter((r) => r.status === "sent" && r.day !== exceptDay && r.sentAt).map((r) => r.sentAt!).sort().at(-1);
}

/** tick 用：今天这期是否还需要（再）发邮件。没配置 SMTP 时不算，免得每轮都报错（status / doctor 会提示）。 */
export function needsEmail(day: string, cfg = loadEmailConfig()): boolean {
  if (!cfg.enabled || smtpFromEnv().missing.length) return false;
  const row = emailRow(day);
  if (!row) return true;
  return row.status === "failed" && row.attempts < cfg.maxAttemptsPerDay;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cnMonthDay = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;

export function emailSubject(ed: Edition): string {
  const head = articleTitle(ed, "headline");
  const dated = `${ed.title}｜${cnMonthDay(ed.day)} ${bjWeekday(ed.day)}`;
  return ed.headline && !head.startsWith(ed.title) ? `${dated}｜${head}` : dated;
}

export const REPLY_HELP = "直接回复这封邮件即可反馈，每行一条：👍2（或 +2）值得看 ／ 👎5 太水（或 -5）／ 3 改80 ／ 漏了 <链接> 说明 ／ 同意 P1 ／ 不同意 P2 理由";

/** 之前的期次（7 天内）出了刊、邮件却没发出去的，在这一封开头说明。 */
export function missedEmails(day: string): string[] {
  const out: string[] = [];
  for (let i = 7; i >= 1; i--) {
    const d = addDays(day, -i);
    if (!editionExists(d)) continue;
    const row = emailRow(d);
    if (row?.status === "sent") continue;
    out.push(`⚠️ ${cnMonthDay(d)}那期邮件没有发出去${row ? `（试了 ${row.attempts} 次：${(row.lastError ?? "").split("\n")[0].slice(0, 100)}）` : ""}。内容在 daily-feed/${d.slice(0, 4)}/${d}.md；要补发，回复“补发 ${d.slice(5)}”。`);
  }
  return out;
}

export interface EmailParts { top: string[]; proposals: Proposal[]; status: StatusBlock[]; weekly?: StatusBlock[] }

const box = (inner: string, tone: "note" | "warn" = "note") =>
  `<section style="margin:0 0 16px;padding:10px 12px;background:${tone === "warn" ? "#fff7e6" : "#f2f7f9"};border:1px solid ${tone === "warn" ? "#f3d19e" : "#d5e5eb"};border-radius:4px;font-size:14px;line-height:1.7;color:#444;">${inner}</section>`;
const h = (t: string) => `<h2 style="margin:28px 0 10px;padding-bottom:6px;border-bottom:1px solid #e5e5e5;font-size:16px;font-weight:bold;color:#555;">${esc(t)}</h2>`;

/** 邮件版 HTML。纯函数。 */
export function renderEmailHtml(ed: Edition, parts: EmailParts): string {
  const body = renderWechatHtml(ed).replace(/(\[\d+\] [^<]*?：)(https?:\/\/[^<\s]+)/g, (_m, pre: string, url: string) => `${pre}<a href="${url}" style="color:#0b6e8a;">${url}</a>`);
  const out: string[] = [];
  if (parts.top.length) out.push(box(parts.top.map((l) => `<p style="margin:0 0 4px;">${esc(l)}</p>`).join(""), parts.top.some((l) => l.startsWith("⚠️")) ? "warn" : "note"));
  out.push(body);
  if (parts.proposals.length) {
    out.push(h(`待你决定（${parts.proposals.length} 项）`));
    out.push(`<p style="margin:0 0 10px;font-size:13px;color:#888;">回复“同意 P1”或“不同意 P1 理由”。同意的项在下一次运行时落地，并写进决定记录。</p>`);
    for (const p of parts.proposals) {
      out.push(`<p style="margin:12px 0 4px;font-size:15px;font-weight:bold;color:#1a1a1a;">${esc(p.id)}　${esc(p.title)}</p>`);
      out.push(p.detail.map((l) => `<p style="margin:0 0 3px;font-size:14px;color:#444;">· ${esc(l)}</p>`).join(""));
    }
  }
  if (parts.weekly?.length) {
    out.push(h("本周编辑建议"));
    for (const b of parts.weekly) out.push(`<p style="margin:0 0 8px;font-size:14px;line-height:1.7;color:#444;"><strong>${esc(b.title)}</strong><br>${b.lines.map((l) => `· ${esc(l)}`).join("<br>")}</p>`);
  }
  out.push(h("系统状况"));
  for (const b of parts.status) {
    out.push(`<p style="margin:0 0 6px;font-size:13px;line-height:1.7;color:#555;"><strong>${esc(b.title)}</strong>：${b.lines.map(esc).join("<br>")}</p>`);
  }
  out.push(`<p style="margin:20px 0 0;padding-top:10px;border-top:1px solid #eee;font-size:12px;color:#999;">${esc(REPLY_HELP)}</p>`);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(emailSubject(ed))}</title></head>
<body style="margin:0;background:#f4f4f4;font-family:-apple-system,BlinkMacSystemFont,&quot;PingFang SC&quot;,&quot;Microsoft YaHei&quot;,sans-serif;">
<div style="max-width:640px;margin:0 auto;padding:20px 18px;background:#fff;">
${out.join("\n")}
</div></body></html>\n`;
}

/** 纯文本版：开头 + Markdown 正文 + 待你决定 + 系统状况 + 回复格式。 */
export function renderEmailText(md: string, parts: EmailParts): string {
  const out: string[] = [];
  if (parts.top.length) out.push(...parts.top, "");
  out.push(md.trim(), "");
  if (parts.proposals.length) {
    out.push(`## 待你决定（${parts.proposals.length} 项）`, "回复“同意 P1”或“不同意 P1 理由”。", "");
    for (const p of parts.proposals) out.push(`${p.id} ${p.title}`, ...p.detail.map((l) => `  · ${l}`), "");
  }
  if (parts.weekly?.length) out.push("## 本周编辑建议", ...parts.weekly.flatMap((b) => [`${b.title}：`, ...b.lines.map((l) => `  · ${l}`)]), "");
  out.push("## 系统状况", ...parts.status.map((b) => `${b.title}：${b.lines.join("；")}`), "", REPLY_HELP);
  return out.join("\n");
}

function draftNote(day: string): string {
  if (!loadPublishConfig().wechat.enabled) return "自动放草稿未开启";
  const row = publishRow(day);
  if (row?.status === "drafted") return `已放进草稿箱「${row.title}」，在「订阅号助手」检查后群发`;
  if (row?.status === "failed") return `放草稿失败（已试 ${row.attempts} 次）：${(row.lastError ?? "").split("\n")[0]}`;
  if (row?.status === "skipped") return `跳过：${row.lastError ?? ""}`;
  return "草稿还没放（下一轮 tick 会处理）";
}

export function emailParts(ed: Edition, now = new Date()): EmailParts {
  const since = lastSentAt(ed.day);
  // 每周编辑建议（W4c）：先生成（会登记待决定事项），再取待你决定，这样新登记的当期就能看到
  let weekly: StatusBlock[] | undefined;
  if (isWeeklyDay(ed.day)) {
    try { weekly = writeWeekly(ed.day).blocks; } catch (err) { log.warn(`[weekly] 编辑建议生成失败（邮件照发）：${(err as Error).message}`); }
  }
  return {
    ...(weekly ? { weekly } : {}),
    top: [...missedEmails(ed.day), ...inboxReceipt(since)],
    proposals: openProposals(),
    status: systemStatus(ed, { draftNote: draftNote(ed.day), lastEmailAt: since, now }),
  };
}

/**
 * 把当天日报发到邮箱。dryRun：只生成本地预览（daily-feed/email/DAY.html）。force：已发过也再发一次。
 */
export async function sendEmail(day: string, opts: { dryRun?: boolean; force?: boolean } = {}): Promise<EmailRow> {
  const cfg = loadEmailConfig();
  const ed = readEdition(day);
  const subject = emailSubject(ed);
  const parts = emailParts(ed);
  const html = renderEmailHtml(ed, parts);
  writeText(emailPreviewFile(day), html);
  const prev = emailRow(day);
  const base: EmailRow = { day, status: "failed", attempts: prev && prev.status !== "sent" ? prev.attempts : 0 };

  if (opts.dryRun) {
    log.info(`[email] 预览已生成（未发送）：${emailPreviewFile(day)}｜主题：${subject}`);
    return prev ?? { ...base, status: "skipped", subject };
  }
  if (prev?.status === "sent" && !opts.force) {
    log.info(`[email] 第 ${day} 期已发到邮箱（${prev.sentAt}），跳过；要重发用 --force`);
    return prev;
  }
  const { cfg: smtp, missing } = smtpFromEnv();
  if (!smtp) throw new Error(`邮件未配置：.env 缺少 ${missing.join("、")}（见 docs/PUBLISHING.md 第六节）`);

  const mdFile = paths.dailyFeed(day, "md");
  const text = renderEmailText(existsSync(mdFile) ? readFileSync(mdFile, "utf8") : subject, parts);
  const attempt: EmailRow = { ...base, attempts: base.attempts + 1, lastAttemptAt: new Date().toISOString(), subject };
  const messageId = dailyMessageId(day, smtp.from);
  try {
    await sendMail(smtp, buildMime({ from: smtp.from, fromName: cfg.fromName, to: smtp.to, subject, html, text, day, messageId }));
    const row: EmailRow = { ...attempt, status: "sent", to: smtp.to.length, sentAt: new Date().toISOString(), messageId, lastError: undefined };
    saveRow(row);
    log.info(`[email] 第 ${day} 期已发到 ${smtp.to.length} 个邮箱：${subject}`);
    return row;
  } catch (err) {
    const row: EmailRow = { ...attempt, lastError: (err as Error).message };
    saveRow(row);
    log.error(`[email] 第 ${day} 期发送失败（第 ${row.attempts} 次）：${row.lastError}`);
    return row;
  }
}

/** 出刊时间过了 alertAfterMinutes 还没出刊：发一封告警邮件（每天一次）。返回是否发了。 */
export async function alertIfNoEdition(day: string, reason: string, now = new Date()): Promise<boolean> {
  const cfg = loadEmailConfig();
  if (!cfg.enabled || editionExists(day)) return false;
  const due = bjAt(day, loadSelection().edition.publishAt).getTime() + cfg.alertAfterMinutes * 60_000;
  if (now.getTime() < due) return false;
  const sent = readJson<Record<string, { at: string }>>(alertFile(), {});
  if (sent[day]) return false;
  const { cfg: smtp } = smtpFromEnv();
  if (!smtp) return false;
  const subject = `⚠️ ${cnMonthDay(day)}的外科器械日报还没出来`;
  const text = [
    `到北京时间 ${loadSelection().edition.publishAt} 之后 ${cfg.alertAfterMinutes} 分钟，${cnMonthDay(day)}这期还没有生成。`,
    `原因：${reason}`,
    "系统会每 30 分钟自动重试；出刊后照常发邮件。若 Mac Mini 关机或断网，需要你看一眼。",
  ].join("\n");
  await sendMail(smtp, buildMime({ from: smtp.from, fromName: cfg.fromName, to: smtp.to, subject, text, day, messageId: `<aihot-medtech-alert-${day}-${now.getTime()}@${smtp.from.split("@")[1] ?? "localhost"}>` }));
  sent[day] = { at: now.toISOString() };
  writeJson(alertFile(), sent);
  log.warn(`[email] 已发告警邮件：${subject}（${reason}）`);
  return true;
}

/** doctor 用：今天这期的邮件是否已发出。 */
export function emailHealth(day: string, now = new Date()): { level: "ok" | "warn" | "error"; title: string; detail?: string } {
  const cfg = loadEmailConfig();
  if (!cfg.enabled) return { level: "ok", title: "邮件推送未开启（config/publish.json）" };
  const { missing, cfg: smtp } = smtpFromEnv();
  if (missing.length) return { level: "error", title: `邮件推送已开启但没配置：.env 缺 ${missing.join("、")}`, detail: "见 docs/PUBLISHING.md 第六节" };
  const conf = `${smtp!.host}:${smtp!.port} → ${smtp!.to.length} 个收件人`;
  if (!editionExists(day)) {
    const late = now.getTime() > bjAt(day, loadSelection().edition.publishAt).getTime() + cfg.alertAfterMinutes * 60_000;
    return late ? { level: "error", title: `今天这期还没出刊，邮件也就没发（${conf}）` } : { level: "ok", title: `邮件推送已配置：${conf}；今天这期还没到出刊时间` };
  }
  const row = emailRow(day);
  if (row?.status === "sent") return { level: "ok", title: `今天这期邮件已发出（${row.sentAt}）：${conf}` };
  return { level: "error", title: `今天这期邮件没有发出${row ? `（已试 ${row.attempts} 次）` : ""}`, detail: row?.lastError?.split("\n")[0] ?? "下一轮 tick 会发送" };
}
