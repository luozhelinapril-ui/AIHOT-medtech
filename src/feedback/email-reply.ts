// 邮件回复（W6，D-022）：读 ZL 对日报邮件的回复，记反馈、记拍板、回一封回执。取代微信入口（微信保留为备用）。
//
// - 读信：IMAP（publish/imap.ts），账号与发信相同；随采集轮次一起查（平时每 2 小时，出刊前 1 小时每轮）。
// - 只认：发件人在 EMAIL_FEEDBACK_FROM（默认 EMAIL_TO）里、并且是回复日报邮件（In-Reply-To / References 带日报的 Message-ID，或主题是某期日报）。
// - 每行一条：👍2 / +2、👎5 太水 / -5、3 改80、漏了 <链接> 说明、同意 P1、不同意 P2 理由、补发 10-28。
// - 处理过的信按 UID 和 Message-ID 记在 data/state/inbox.json，不重复；每封信的处理结果追加到 data/feedback/inbox.jsonl。
import { appendJsonl, readJson, readJsonl, writeJson } from "../lib/jsonl.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { bjDay } from "../lib/time.ts";
import { editionExists } from "../compose/index.ts";
import { imapFetch, type ImapFetcher } from "../publish/imap.ts";
import { buildMime, isOwnMessageId, sendMail, smtpFromEnv } from "../publish/mail.ts";
import { parseMail, type ParsedMail } from "./mime.ts";
import { recordFeedback } from "./cli.ts";
import { changedSince, decide } from "./proposals.ts";

export type ReplyCommand =
  | { kind: "up" | "down"; n: number; note?: string }
  | { kind: "rescore"; n: number; score: number; note?: string }
  | { kind: "missed"; url: string; note?: string }
  | { kind: "accept" | "reject"; id: string; note?: string }
  | { kind: "resend"; day: string };

export interface InboxRow {
  at: string; uid: number; messageId: string; day: string | null; subject: string;
  status: "processed" | "ignored"; reason?: string;
  results: Array<{ line: string; ok: boolean; text: string; kind?: ReplyCommand["kind"] }>;
}

interface InboxState { uidValidity?: number; lastUid?: number; seen: Record<string, number>; lastCheckAt?: string; lastError?: string }

const stateFile = () => paths.state("inbox.json");
const logFile = () => paths.dataDir("feedback") + "/inbox.jsonl";

let fetcher: ImapFetcher = imapFetch;
/** 测试用：换成假的收信函数。 */
export function setImapFetcher(f: ImapFetcher) { fetcher = f; }

// ---------- 解析 ----------

const QUOTE_START = [
  /^>/,
  /^(在|於|于|On)\s.+(写道|寫道|wrote)\s*[:：]?\s*$/i,
  /^-{2,}\s*(Original Message|原始邮件|原始郵件)/i,
  /^(发件人|寄件者|From)\s*[:：]/i,
  /^_{5,}$/,
];
const SIGNATURE = /^(发自我的|寄自我的|Sent from my)/i;

/** 取回复正文里引用原信之前的部分。 */
export function replyBody(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.normalize("NFKC").replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, "").trim();
    if (QUOTE_START.some((re) => re.test(line))) break;
    if (!line || SIGNATURE.test(line)) continue;
    out.push(line);
  }
  return out;
}

const nums = (s: string) => s.split(/[\s,，、]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0);

/** 一行 → 命令（可能多条，例如“👍2,3”）；认不出返回 null。year 用来补全“补发 10-28”。 */
export function parseLine(line: string, year: string): ReplyCommand[] | null {
  let m: RegExpExecArray | null;
  if ((m = /^(不同意|否决|拒绝|不要)\s*((?:P\d+[\s,，、]*)+)(.*)$/i.exec(line))) {
    return m[2]!.match(/P\d+/gi)!.map((id) => ({ kind: "reject" as const, id: id.toUpperCase(), ...(m![3]!.trim() ? { note: m![3]!.trim() } : {}) }));
  }
  if ((m = /^(同意|批准|可以|OK)\s*((?:P\d+[\s,，、]*)+)(.*)$/i.exec(line))) {
    return m[2]!.match(/P\d+/gi)!.map((id) => ({ kind: "accept" as const, id: id.toUpperCase(), ...(m![3]!.trim() ? { note: m![3]!.trim() } : {}) }));
  }
  if ((m = /^漏了?\s*[:：]?\s*(https?:\/\/\S+)\s*(.*)$/.exec(line))) return [{ kind: "missed", url: m[1]!, ...(m[2]!.trim() ? { note: m[2]!.trim() } : {}) }];
  if ((m = /^补发\s*(\d{1,2})\s*[-./月]\s*(\d{1,2})\s*日?$/.exec(line))) return [{ kind: "resend", day: `${year}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}` }];
  if ((m = /^(?:👍|\+|赞|好)\s*\[?(\d+(?:\s*[,，、]\s*\d+)*)\]?\s*(.*)$/u.exec(line))) {
    return nums(m[1]!).map((n) => ({ kind: "up" as const, n, ...(m![2]!.trim() ? { note: m![2]!.trim() } : {}) }));
  }
  if ((m = /^(?:👎|-|踩|差)\s*\[?(\d+(?:\s*[,，、]\s*\d+)*)\]?\s*(.*)$/u.exec(line))) {
    return nums(m[1]!).map((n) => ({ kind: "down" as const, n, ...(m![2]!.trim() ? { note: m![2]!.trim() } : {}) }));
  }
  if ((m = /^\[?(\d+)\]?\s*(?:改|改为|改成|→|->)\s*(\d+)\s*分?\s*(.*)$/.exec(line))) {
    return [{ kind: "rescore", n: Number(m[1]), score: Number(m[2]), ...(m[3]!.trim() ? { note: m[3]!.trim() } : {}) }];
  }
  return null;
}

/** 回复的是哪一期：先看 In-Reply-To / References 里日报（或回执）的 Message-ID，再看主题里的“外科器械日报｜10月27日”。 */
export function replyDay(mail: Pick<ParsedMail, "inReplyTo" | "references" | "subject">, now: Date): string | null {
  const m = /aihot-medtech-(?:receipt-|alert-)?(\d{4}-\d{2}-\d{2})-/.exec(`${mail.inReplyTo} ${mail.references}`);
  if (m) return m[1]!;
  const s = /外科器械日报\S*?｜\s*(\d{1,2})月(\d{1,2})日/.exec(mail.subject);
  if (s) {
    const today = bjDay(now);
    let year = Number(today.slice(0, 4));
    const day = (y: number) => `${y}-${s[1]!.padStart(2, "0")}-${s[2]!.padStart(2, "0")}`;
    if (day(year) > today) year -= 1;
    return day(year);
  }
  return null;
}

// ---------- 执行 ----------

const ACTION_TEXT = { up: "👍", down: "👎" } as const;

async function execute(cmd: ReplyCommand, day: string, meta: { messageId: string }, now: Date): Promise<{ ok: boolean; text: string }> {
  try {
    switch (cmd.kind) {
      case "up":
      case "down": {
        const ev = recordFeedback({ action: cmd.kind, day, n: cmd.n, note: cmd.note, origin: "email" }, now);
        return { ok: true, text: `${ACTION_TEXT[cmd.kind]} [${cmd.n}]「${ev.snapshot?.titleZh ?? ""}」${cmd.note ? `（${cmd.note}）` : ""}` };
      }
      case "rescore": {
        const ev = recordFeedback({ action: "rescore", day, n: cmd.n, score: cmd.score, note: cmd.note, origin: "email" }, now);
        return { ok: true, text: `改分 [${cmd.n}]「${ev.snapshot?.titleZh ?? ""}」${ev.snapshot?.avgScore ?? "?"} → ${cmd.score}` };
      }
      case "missed": {
        recordFeedback({ action: "missed", day, url: cmd.url, note: cmd.note, origin: "email" }, now);
        return { ok: true, text: `漏了 ${cmd.url}（下一轮会自动诊断卡在哪一步，结果进内部版）` };
      }
      case "accept":
      case "reject": {
        const text = decide(cmd.id, cmd.kind, { note: cmd.note, origin: "email", messageId: meta.messageId }, now);
        return { ok: !text.startsWith("没有"), text };
      }
      case "resend": {
        if (!editionExists(cmd.day)) return { ok: false, text: `补发 ${cmd.day}：这一期不存在` };
        const { sendEmail } = await import("../publish/email.ts");
        const row = await sendEmail(cmd.day, { force: true });
        return { ok: row.status === "sent", text: row.status === "sent" ? `已补发 ${cmd.day} 那期` : `补发 ${cmd.day} 失败：${row.lastError ?? ""}` };
      }
    }
  } catch (err) {
    return { ok: false, text: (err as Error).message.split("\n")[0]! };
  }
}

export async function handleMail(mail: ParsedMail, uid: number, now: Date, allowed: string[]): Promise<InboxRow> {
  const base = { at: now.toISOString(), uid, messageId: mail.messageId, subject: mail.subject.slice(0, 120) };
  if (isOwnMessageId(mail.messageId)) return { ...base, day: null, status: "ignored", reason: "系统自己发的信", results: [] };
  if (!allowed.includes(mail.from)) return { ...base, day: null, status: "ignored", reason: `发件人不在白名单：${mail.from}`, results: [] };
  const day = replyDay(mail, now);
  if (!day) return { ...base, day: null, status: "ignored", reason: "不是对日报邮件的回复", results: [] };
  const results: InboxRow["results"] = [];
  for (const line of replyBody(mail.text)) {
    const cmds = parseLine(line, day.slice(0, 4));
    if (!cmds) { results.push({ line, ok: false, text: `没看懂：“${line.slice(0, 40)}”` }); continue; }
    for (const c of cmds) results.push({ line, kind: c.kind, ...(await execute(c, day, { messageId: mail.messageId }, now)) });
  }
  return { ...base, day, status: "processed", results };
}

function receiptText(row: InboxRow): string {
  const ok = row.results.filter((r) => r.ok);
  const bad = row.results.filter((r) => !r.ok);
  const out = [`已处理你对 ${row.day} 那期的回复：记下 ${ok.length} 条${bad.length ? `，${bad.length} 条没处理` : ""}。`, ""];
  if (ok.length) out.push(...ok.map((r) => `✅ ${r.text}`));
  if (bad.length) out.push("", ...bad.map((r) => `❌ ${r.text}`));
  if (!row.results.length) out.push("这封回复里没有找到反馈。格式：👍2 ／ 👎5 太水 ／ 3 改80 ／ 漏了 <链接> ／ 同意 P1 ／ 不同意 P2 理由 ／ 补发 10-28");
  out.push("", "下一期起生效：👍👎和改分作为打分的参考示例，“漏了”会自动诊断；同意的事项在下一次运行时落地。");
  return out.join("\n");
}

/**
 * 查一次收件箱。没配置或出错时只记日志，不抛错（不能影响出刊）。
 * 返回处理了几封信（不算忽略的）。
 */
export async function checkInbox(now = new Date()): Promise<{ processed: number; ignored: number; error?: string }> {
  const { cfg: smtp } = smtpFromEnv();
  if (!smtp) return { processed: 0, ignored: 0, error: "邮件未配置" };
  const allowed = (process.env.EMAIL_FEEDBACK_FROM ?? process.env.EMAIL_TO ?? "").split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const st = readJson<InboxState>(stateFile(), { seen: {} });
  const imap = { host: process.env.IMAP_HOST?.trim() || "imap.mail.me.com", port: Number(process.env.IMAP_PORT ?? 993), user: smtp.user, pass: smtp.pass };
  let processed = 0, ignored = 0;
  try {
    const since = new Date(now.getTime() - 7 * 86400_000);
    const res = await fetcher(imap, { sinceDate: since, from: allowed, minUid: 0, limit: 50 });
    if (st.uidValidity && st.uidValidity !== res.uidValidity) st.seen = {};   // 信箱重建过：只靠 Message-ID 去重
    st.uidValidity = res.uidValidity;
    for (const msg of res.messages) {
      if (st.seen[`uid:${msg.uid}`]) continue;
      const mail = parseMail(msg.raw);
      if (mail.messageId && st.seen[`id:${mail.messageId}`]) { st.seen[`uid:${msg.uid}`] = 1; continue; }
      const row = await handleMail(mail, msg.uid, now, allowed);
      st.seen[`uid:${msg.uid}`] = 1;
      if (mail.messageId) st.seen[`id:${mail.messageId}`] = 1;
      st.lastUid = Math.max(st.lastUid ?? 0, msg.uid);
      writeJson(stateFile(), st);            // 每封处理完马上记下，中途出错也不会重复记反馈
      if (row.status === "ignored") { ignored++; continue; }
      processed++;
      appendJsonl(logFile(), [row]);
      log.info(`[inbox] 处理了 ${row.day} 那期的回复：${row.results.filter((r) => r.ok).length} 条记下，${row.results.filter((r) => !r.ok).length} 条没处理`);
      try {
        const domain = smtp.from.split("@")[1] ?? "localhost";
        await sendMail(smtp, buildMime({
          from: smtp.from, fromName: "外科器械日报", to: smtp.to, subject: `已收到：${row.subject.replace(/^(re|回复|答复)\s*[:：]\s*/i, "")}`,
          text: receiptText(row), day: row.day!, messageId: `<aihot-medtech-receipt-${row.day}-${now.getTime()}-${msg.uid}@${domain}>`,
          ...(mail.messageId ? { inReplyTo: mail.messageId } : {}),
        }));
      } catch (err) {
        log.warn(`[inbox] 回执发送失败（反馈已记下）：${(err as Error).message}`);
      }
    }
    st.lastCheckAt = now.toISOString();
    delete st.lastError;
    writeJson(stateFile(), st);
    return { processed, ignored };
  } catch (err) {
    const msg = (err as Error).message;
    st.lastError = `${now.toISOString()} ${msg}`;
    writeJson(stateFile(), st);
    log.warn(`[inbox] 查收件箱失败（不影响出刊）：${msg}`);
    return { processed, ignored, error: msg };
  }
}

export function inboxStatus(): { lastCheckAt?: string; lastError?: string } {
  const st = readJson<InboxState>(stateFile(), { seen: {} });
  return { ...(st.lastCheckAt ? { lastCheckAt: st.lastCheckAt } : {}), ...(st.lastError ? { lastError: st.lastError } : {}) };
}

/** 上一封日报之后收到的反馈与拍板，以及落地的事项：日报邮件开头的回执。 */
export function inboxReceipt(since: string | undefined): string[] {
  const rows = readJsonl<InboxRow>(logFile()).filter((r) => r.status === "processed" && (!since || r.at > since));
  const ok = rows.flatMap((r) => r.results.filter((x) => x.ok));
  const count = (k: ReplyCommand["kind"]) => ok.filter((x) => x.kind === k).length;
  const out: string[] = [];
  const fb = ok.filter((x) => ["up", "down", "rescore", "missed"].includes(x.kind ?? ""));
  if (fb.length) {
    const parts = [["👍", count("up")], ["👎", count("down")], ["改分", count("rescore")], ["漏了", count("missed")]].filter(([, n]) => n).map(([k, n]) => `${k} ${n}`);
    out.push(`✅ 已收到你的 ${fb.length} 条反馈（${parts.join("、")}），已用于本期打分的参考示例。`);
  }
  const changed = changedSince(since);
  const applied = changed.filter((p) => p.status === "applied");
  const accepted = changed.filter((p) => p.status === "accepted");
  const rejected = changed.filter((p) => p.status === "rejected");
  if (applied.length) out.push(`✅ 已落地：${applied.map((p) => `${p.id}「${p.title}」`).join("；")}`);
  if (accepted.length) out.push(`⏳ 已同意、待落地：${accepted.map((p) => `${p.id}「${p.title}」`).join("；")}`);
  if (rejected.length) out.push(`已按你的意见关闭：${rejected.map((p) => p.id).join("、")}`);
  const bad = rows.flatMap((r) => r.results.filter((x) => !x.ok));
  if (bad.length) out.push(`⚠️ 你的回复里有 ${bad.length} 行没处理（详情见当时的回执邮件）`);
  return out;
}
