// 邮件推送：主题、HTML、MIME、发送状态（幂等/重试/未配置）。不连接真实邮件服务器（假发送函数）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-mail-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";
for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "EMAIL_FROM", "EMAIL_TO"]) delete process.env[k];

const { paths } = await import("../src/lib/paths.ts");
const { writeJson } = await import("../src/lib/jsonl.ts");
const { sendEmail, needsEmail, emailRow, emailSubject, renderEmailHtml, renderEmailText, emailParts, missedEmails, emailHealth, alertIfNoEdition, smtpFromEnv, setMailTransport, emailPreviewFile, REPLY_HELP } = await import("../src/publish/email.ts");
const { buildMime } = await import("../src/publish/mail.ts");
const { addNote } = await import("../src/ops/notes.ts");
const { upsertProposal } = await import("../src/feedback/proposals.ts");

const DAY = "2026-10-27";
const entry = (n: number, over: Record<string, unknown> = {}) => ({
  n, itemId: `item-${n}`, sourceId: "mdn", sourceName: "Medical Device Network", url: `https://example.com/${n}`, date: "2026-10-26",
  titleZh: `条目 ${n} 的中文标题`, summaryZh: `摘要 ${n} & <b>`, whyItMatters: `原因 ${n}`, flashZh: `快讯 ${n}`,
  avgScore: 70 + n, threshold: 60, tier: "T2", eventType: "approval", section: "regulatory", companies: [], alsoReportedBy: [], ...over,
});
const edition = {
  day: DAY, title: "外科器械日报", window: { start: "2026-10-26T01:00:00.000Z", end: "2026-10-27T00:30:00.000Z" }, generatedAt: "2026-10-27T00:35:00.000Z",
  lede: "导语", ledeBy: "model", headline: entry(1, { titleZh: "某公司手术机器人获 FDA 批准" }),
  sections: [{ key: "regulatory", name: "监管与审批", entries: [entry(2)] }], flash: [entry(3)],
  references: [1, 2, 3].map((n) => ({ n, url: `https://example.com/${n}?a=1`, sourceName: "Medical Device Network" })), stats: {},
};
mkdirSync(join(root, "daily-feed", "2026"), { recursive: true });
writeJson(paths.dailyFeed(DAY, "json"), edition);
// 真实项目已在首次公众号群发后关闭邮件；邮件测试显式打开，避免受生产配置影响。
writeJson(paths.config("publish.json"), {
  wechat: { enabled: true, author: "外科器械日报", titleStyle: "headline", cover: "assets/wechat-cover.png", openComment: true, maxAttemptsPerDay: 6 },
  email: { enabled: true, fromName: "外科器械日报", maxAttemptsPerDay: 6, alertAfterMinutes: 60 },
});

const env = { SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_USER: "me@example.com", SMTP_PASS: "app-pass-123", EMAIL_TO: "a@example.com, b@example.com" };

test("主题带日期和头条；HTML 参考链接可点、内容已转义", () => {
  assert.equal(emailSubject(edition as never), "外科器械日报｜10月27日 星期二｜某公司手术机器人获 FDA 批准");
  const html = renderEmailHtml(edition as never, { top: ["已收到你的 2 条反馈"], proposals: [], status: [{ title: "公众号", lines: ["已放进草稿箱"] }] });
  assert.match(html, /<a href="https:\/\/example\.com\/2\?a=1"/);
  assert.ok(html.includes("&lt;b&gt;") && !html.includes("<b>"));
  assert.ok(html.includes("已放进草稿箱") && html.includes("已收到你的 2 条反馈") && html.includes("系统状况"));
  assert.ok(html.includes(REPLY_HELP.slice(0, 10)));
});

test("MIME：UTF-8 编码的主题和发件人，纯文本 + HTML 两份", () => {
  const mime = buildMime({ from: "me@example.com", fromName: "外科器械日报", to: ["a@example.com"], subject: "中文主题", html: "<p>你好</p>", text: "你好", day: DAY });
  assert.match(mime, /^From: =\?UTF-8\?B\?.+\?= <me@example\.com>\r\n/);
  assert.match(mime, /Subject: =\?UTF-8\?B\?5Lit5paH5Li76aKY\?=/);
  assert.match(mime, /multipart\/alternative/);
  assert.equal((mime.match(/Content-Transfer-Encoding: base64/g) ?? []).length, 2);
  assert.ok(mime.split("\r\n").every((l) => l.length <= 998), "每行不超过 SMTP 上限");
});

test("没配置 SMTP 时 tick 不尝试；手动发送给出清楚的错误", async () => {
  assert.deepEqual(smtpFromEnv({}).missing, ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "EMAIL_TO"]);
  assert.equal(needsEmail(DAY), false);
  await assert.rejects(sendEmail(DAY), /\.env 缺少 SMTP_HOST/);
});

test("发送：失败记原因（不泄露密码）并重试，成功后同一期不再重复发", async () => {
  Object.assign(process.env, env);
  assert.deepEqual(smtpFromEnv().cfg?.to, ["a@example.com", "b@example.com"]);
  assert.equal(needsEmail(DAY), true);

  setMailTransport(async () => { throw new Error("SMTP AUTH 被拒绝：535 bad app-pass-123"); });
  const failed = await sendEmail(DAY);
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempts, 1);
  assert.ok(!failed.lastError!.includes("app-pass-123"));
  assert.equal(needsEmail(DAY), true);

  const sent: { to: string[]; data: string }[] = [];
  setMailTransport(async (_cfg, mail) => { sent.push(mail); });
  const ok = await sendEmail(DAY);
  assert.equal(ok.status, "sent");
  assert.equal(ok.attempts, 2);
  assert.deepEqual(sent[0]!.to, ["a@example.com", "b@example.com"]);
  assert.equal(needsEmail(DAY), false);

  await sendEmail(DAY);
  assert.equal(sent.length, 1, "已发过的不再发");
  await sendEmail(DAY, { force: true });
  assert.equal(sent.length, 2, "--force 再发一次");
  assert.equal(emailRow(DAY)?.status, "sent");
  assert.ok(existsSync(emailPreviewFile(DAY)));
});

test("系统状况、待你决定、开发记录都进邮件；纯文本版也有", () => {
  addNote("W3.2", "邮件末尾加了系统状况");
  upsertProposal({ key: "test-a", title: "是否加信源", detail: ["媒体源太薄"] });
  const parts = emailParts(edition as never);
  const titles = parts.status.map((b) => b.title);
  for (const t of ["本期", "告警", "信源", "模型用量", "上次评测", "公众号", "待你决定"]) assert.ok(titles.includes(t), t);
  assert.ok(parts.status.find((b) => b.title === "最近完成的开发")!.lines[0]!.includes("W3.2"));
  assert.equal(parts.proposals[0]!.id, "P1");
  const html = renderEmailHtml(edition as never, parts);
  assert.ok(html.includes("待你决定（1 项）") && html.includes("P1"));
  const text = renderEmailText("# 正文", parts);
  assert.ok(text.includes("P1 是否加信源") && text.includes("## 系统状况"));
});

test("之前没发出的期次在下一封开头说明；doctor 里没发出是 ❌", async () => {
  const PREV = "2026-10-26";
  writeJson(paths.dailyFeed(PREV, "json"), { ...edition, day: PREV });
  writeJson(paths.state("email.json"), { ...JSON.parse(JSON.stringify((await import("../src/lib/jsonl.ts")).readJson(paths.state("email.json"), {}))), [PREV]: { day: PREV, status: "failed", attempts: 6, lastError: "SMTP 超时" } });
  const notes = missedEmails(DAY);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /10月26日那期邮件没有发出去（试了 6 次：SMTP 超时）/);
  assert.equal(emailHealth(PREV).level, "error");
  assert.equal(emailHealth(DAY).level, "ok");
});

test("过了出刊时间还没出刊：发一封告警邮件，每天只发一次", async () => {
  const LATE = "2026-10-29";
  const sent: string[] = [];
  setMailTransport(async (_c, m) => { sent.push(m.data); });
  assert.equal(await alertIfNoEdition(LATE, "compose 出错", new Date("2026-10-29T00:40:00Z")), false, "08:40 还不到告警时间");
  assert.equal(await alertIfNoEdition(LATE, "compose 出错", new Date("2026-10-29T01:31:00Z")), true);
  assert.equal(await alertIfNoEdition(LATE, "compose 出错", new Date("2026-10-29T02:01:00Z")), false);
  assert.equal(sent.length, 1);
  assert.equal(emailHealth(LATE, new Date("2026-10-29T01:31:00Z")).level, "error");
});
