// W6 邮件回复：解析（MIME、引用、各种写法）、只认白名单与日报回复、记反馈与拍板、回执、不重复、自动落地与部署窗口。
// 不连接真实邮箱（假的收信与发信函数）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-inbox-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";
Object.assign(process.env, { SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_USER: "zl@example.com", SMTP_PASS: "pw", EMAIL_TO: "zl@example.com" });
delete process.env.EMAIL_FEEDBACK_FROM;

const { paths } = await import("../src/lib/paths.ts");
const { writeJson, readJsonl } = await import("../src/lib/jsonl.ts");
const { parseMail, decodeWords } = await import("../src/feedback/mime.ts");
const { parseLine, replyBody, replyDay, checkInbox, setImapFetcher, inboxReceipt } = await import("../src/feedback/email-reply.ts");
const { setMailTransport } = await import("../src/publish/mail.ts");
const { upsertProposal, findProposal } = await import("../src/feedback/proposals.ts");
const { applyAccepted, inFreeze } = await import("../src/feedback/apply.ts");

const DAY = "2026-10-27";
const entry = (n: number) => ({
  n, itemId: `item-${n}`, sourceId: "mdn", sourceName: "MDN", url: `https://example.com/${n}`, date: DAY,
  titleZh: `条目 ${n}`, summaryZh: "s", whyItMatters: "w", flashZh: "f", avgScore: 60 + n, threshold: 60, tier: "T2",
  eventType: "approval", section: "regulatory", companies: [], alsoReportedBy: [],
});
mkdirSync(join(root, "daily-feed", "2026"), { recursive: true });
writeJson(paths.dailyFeed(DAY, "json"), {
  day: DAY, title: "外科器械日报", window: { start: "2026-10-26T01:00:00Z", end: "2026-10-27T00:48:00Z" }, generatedAt: "2026-10-27T00:48:00Z",
  lede: "l", ledeBy: "model", headline: entry(1), sections: [{ key: "regulatory", name: "监管与审批", entries: [entry(2), entry(3)] }], flash: [entry(4)], references: [], stats: {},
});
mkdirSync(join(root, "docs"), { recursive: true });
writeFileSync(join(root, "docs", "DECISIONS.md"), "# 决策记录\n\n**D-021 邮件为主渠道**\n");

const DAILY_ID = `<aihot-medtech-${DAY}-1761526124000@example.com>`;
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/** Apple Mail 风格的回复：multipart，纯文本 base64，HTML 带 blockquote。 */
function appleReply(body: string, over: { from?: string; id?: string; inReplyTo?: string; subject?: string } = {}) {
  const text = `${body}\n\n发自我的iPhone\n\n在 2026年10月27日，08:48，外科器械日报 <zl@example.com> 写道：\n\n> 外科器械日报 10月27日\n> 👍9 这一行是引用，不能算\n`;
  return Buffer.from([
    `From: =?UTF-8?B?${b64("测试编辑")}?= <${over.from ?? "ZL@example.com"}>`,
    `Subject: =?UTF-8?B?${b64(over.subject ?? "回复：外科器械日报｜10月27日 星期二")}?=`,
    `Message-ID: ${over.id ?? "<reply-1@example.com>"}`,
    `In-Reply-To: ${over.inReplyTo ?? DAILY_ID}`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="Apple-Mail=_X"',
    "",
    "--Apple-Mail=_X",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(text),
    "--Apple-Mail=_X",
    'Content-Type: text/html; charset="utf-8"',
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "<div>=E8=B5=9E2</div><blockquote>=E5=BC=95=E7=94=A8</blockquote>",
    "--Apple-Mail=_X--",
    "",
  ].join("\r\n"), "utf8");
}

test("MIME：编码的主题、发件人小写、base64 正文；只有 HTML 时去掉标签并在引用处截断", () => {
  const m = parseMail(appleReply("👍2"));
  assert.equal(m.from, "zl@example.com");
  assert.equal(m.subject, "回复：外科器械日报｜10月27日 星期二");
  assert.equal(m.inReplyTo, DAILY_ID);
  assert.ok(m.text.startsWith("👍2"));
  assert.equal(decodeWords("=?gb2312?B?yc+6ow==?="), "上海");
  const htmlOnly = parseMail(Buffer.from('From: a@b.c\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<div>=E8=B5=9E2</div><blockquote>=E5=BC=95=E7=94=A8</blockquote>', "utf8"));
  assert.deepEqual(replyBody(htmlOnly.text), ["赞2"]);
});

test("回复正文：引用和签名之前的才算；各种写法都认得", () => {
  assert.deepEqual(replyBody("👍🏻2\n\n发自我的iPhone\n在 2026年10月27日 08:48，x 写道：\n> 👍9"), ["👍2"]);
  assert.deepEqual(replyBody("+3\nOn Tue, Oct 27, 2026 at 8:48 AM x wrote:\n> -1"), ["+3"]);
  const y = "2026";
  assert.deepEqual(parseLine("👍2,3", y), [{ kind: "up", n: 2 }, { kind: "up", n: 3 }]);
  assert.deepEqual(parseLine("+2", y), [{ kind: "up", n: 2 }]);
  assert.deepEqual(parseLine("👎5 太水", y), [{ kind: "down", n: 5, note: "太水" }]);
  assert.deepEqual(parseLine("-5", y), [{ kind: "down", n: 5 }]);
  assert.deepEqual(parseLine("3 改80", y), [{ kind: "rescore", n: 3, score: 80 }]);
  assert.deepEqual(parseLine("[3]改成 80分 偏低", y), [{ kind: "rescore", n: 3, score: 80, note: "偏低" }]);
  assert.deepEqual(parseLine("漏了 https://x.com/a 重要", y), [{ kind: "missed", url: "https://x.com/a", note: "重要" }]);
  assert.deepEqual(parseLine("同意 P1、P3", y), [{ kind: "accept", id: "P1" }, { kind: "accept", id: "P3" }]);
  assert.deepEqual(parseLine("不同意 p2 先不加", y), [{ kind: "reject", id: "P2", note: "先不加" }]);
  assert.deepEqual(parseLine("补发 10-28", y), [{ kind: "resend", day: "2026-10-28" }]);
  assert.equal(parseLine("谢谢，挺好", y), null);
  assert.equal(replyDay({ inReplyTo: "", references: "", subject: "Re: 外科器械日报｜1月2日 星期五" }, new Date("2027-01-03T00:00:00Z")), "2027-01-02");
  assert.equal(replyDay({ inReplyTo: "", references: "", subject: "Re: 外科器械日报｜12月31日 星期四" }, new Date("2027-01-03T00:00:00Z")), "2026-12-31");
});

test("收件箱：记反馈与拍板、发回执；自己的信和白名单外的忽略；同一封不重复处理", async () => {
  upsertProposal({ key: "w4b-score", title: "评分标准调整", detail: ["F1 0.24 → 0.5"], apply: { kind: "replace_file", from: "prompts/candidates/score.md", to: "prompts/score.md" }, decision: "采用新的评分标准" });
  upsertProposal({ key: "sources", title: "是否加信源", detail: ["媒体太薄"] });
  const sent: string[] = [];
  setMailTransport(async (_c, m) => { sent.push(m.data); });
  const inbox = [
    { uid: 10, raw: appleReply("👍2\n👎3 太水\n1 改80\n同意 P1\n不同意 P2 再等等\n👍99\n随便说一句") },
    { uid: 11, raw: appleReply("👍2", { id: `<aihot-medtech-${DAY}-1@example.com>` }) },
    { uid: 12, raw: appleReply("👍2", { from: "someone@example.org", id: "<x@example.org>" }) },
    { uid: 13, raw: appleReply("👍2", { id: "<unrelated@example.com>", inReplyTo: "<other@example.com>", subject: "周末吃饭" }) },
  ];
  setImapFetcher(async () => ({ uidValidity: 7, messages: inbox }));
  const r = await checkInbox(new Date("2026-10-27T12:00:00Z"));
  assert.deepEqual([r.processed, r.ignored], [1, 3]);
  const fb = readJsonl<{ action: string; origin: string; itemId: string; score?: number }>(paths.feedback);
  assert.deepEqual(fb.map((e) => `${e.action}:${e.itemId}`), ["up:item-2", "down:item-3", "rescore:item-1"]);
  assert.ok(fb.every((e) => e.origin === "email"));
  assert.equal(findProposal("P1")!.status, "accepted");
  assert.equal(findProposal("P2")!.status, "rejected");
  assert.equal(readJsonl(paths.decisions).length, 2);
  assert.equal(sent.length, 1, "一封回执");
  const receipt = Buffer.from(sent[0]!.split("\r\n\r\n")[1]!.replace(/\s+/g, ""), "base64").toString("utf8");
  assert.match(receipt, /记下 5 条，2 条没处理/);
  assert.match(receipt, /没有编号 \[99\]/);
  assert.match(sent[0]!, /In-Reply-To: <reply-1@example\.com>/);

  const again = await checkInbox(new Date("2026-10-27T14:00:00Z"));
  assert.deepEqual([again.processed, again.ignored], [0, 0]);
  assert.equal(readJsonl(paths.feedback).length, 3, "不重复记");

  const lines = inboxReceipt(undefined);
  assert.ok(lines.some((l) => l.includes("已收到你的 3 条反馈")));
  assert.ok(lines.some((l) => l.includes("已同意、待落地：P1")));
});

test("收信出错只记下来，不抛错", async () => {
  setImapFetcher(async () => { throw new Error("IMAP LOGIN 失败：AUTHENTICATIONFAILED"); });
  const r = await checkInbox(new Date("2026-10-27T16:00:00Z"));
  assert.match(r.error!, /AUTHENTICATIONFAILED/);
});

test("同意的换文件事项：部署窗口外自动落地，写进 DECISIONS；窗口内不动", () => {
  mkdirSync(join(root, "prompts", "candidates"), { recursive: true });
  writeFileSync(join(root, "prompts", "score.md"), "旧标准");
  writeFileSync(join(root, "prompts", "candidates", "score.md"), "新标准");
  const inWindow = new Date("2026-10-28T00:30:00Z");   // 北京 08:30
  assert.equal(inFreeze(inWindow), true);
  assert.deepEqual(applyAccepted(inWindow), []);
  assert.equal(readFileSync(join(root, "prompts", "score.md"), "utf8"), "旧标准");
  const done = applyAccepted(new Date("2026-10-28T04:00:00Z"));  // 北京 12:00
  assert.deepEqual(done.map((p) => p.id), ["P1"]);
  assert.equal(readFileSync(join(root, "prompts", "score.md"), "utf8"), "新标准");
  const decisions = readFileSync(join(root, "docs", "DECISIONS.md"), "utf8");
  assert.match(decisions, /\*\*D-022 评分标准调整\*\*（P1，ZL 2026-10-27 邮件同意/);
  assert.equal(findProposal("P1")!.status, "applied");
  assert.ok(inboxReceipt("2026-10-27T13:00:00Z").some((l) => l.includes("已落地：P1")));
  assert.deepEqual(applyAccepted(new Date("2026-10-28T05:00:00Z")), [], "不重复落地");
});
