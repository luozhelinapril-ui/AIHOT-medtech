// 公众号发布：渲染、草稿状态（幂等/重试）、简报、反馈。不访问微信（假网络层）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-pub-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";
process.env.WECHAT_APPID = "wx_test_appid";
process.env.WECHAT_APPSECRET = "secret";
delete process.env.HTTPS_PROXY; delete process.env.HTTP_PROXY;

const { paths } = await import("../src/lib/paths.ts");
const { writeJson, readJsonl } = await import("../src/lib/jsonl.ts");
const { buildArticle, renderWechatHtml, articleTitle, LIMITS } = await import("../src/publish/wechat-html.ts");
const { setWechatTransport, proxyProblem } = await import("../src/publish/wechat-api.ts");
const { publishDraft, needsDraft, publishRow } = await import("../src/publish/index.ts");
const { renderBrief } = await import("../src/publish/brief.ts");
const { recordFeedback } = await import("../src/feedback/cli.ts");

const DAY = "2026-10-26";
const entry = (n: number, over: Record<string, unknown> = {}) => ({
  n, itemId: `item-${n}`, sourceId: "mdn", sourceName: "Medical Device Network", url: `https://example.com/${n}`, date: "2026-10-22",
  titleZh: `条目 ${n} 的中文标题`, summaryZh: `摘要 ${n}，含 <script>alert(1)</script> & 符号`, whyItMatters: `原因 ${n}`, flashZh: `快讯 ${n}`,
  avgScore: 70 + n, threshold: 60, tier: "T2", eventType: "approval", section: "regulatory", companies: [], alsoReportedBy: [], ...over,
});
const edition = {
  day: DAY, title: "外科器械日报", window: { start: "2026-10-25T00:00:00.000Z", end: "2026-10-26T00:00:00.000Z" }, generatedAt: "2026-10-26T01:00:00.000Z",
  lede: "导语".repeat(80), ledeBy: "model",
  headline: entry(1, { titleZh: "Edwards 的 PASCAL Precision 三尖瓣修复系统获 FDA 批准，用于重度三尖瓣反流", flashZh: "Edwards 三尖瓣修复系统获 FDA 批准。" }),
  sections: [{ key: "regulatory", name: "监管与审批", entries: [entry(2, { label: "进展", alsoReportedBy: [{ sourceName: "Med-Tech Insights", url: "x" }] })] }, { key: "research", name: "研究前沿", entries: [] }],
  flash: [entry(3)], references: [1, 2, 3].map((n) => ({ n, url: `https://example.com/${n}`, sourceName: "Medical Device Network" })), stats: {},
};
mkdirSync(join(root, "daily-feed", "2026"), { recursive: true });
writeJson(paths.dailyFeed(DAY, "json"), edition);
mkdirSync(join(root, "assets"), { recursive: true });
writeFileSync(join(root, "assets", "wechat-cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
writeJson(paths.config("publish.json"), { wechat: { enabled: true, author: "外科器械日报", titleStyle: "headline", cover: "assets/wechat-cover.png", openComment: true, maxAttemptsPerDay: 2 } });

const calls: Array<{ url: string; body: unknown }> = [];
let failDraft: number | null = null;
setWechatTransport(async (url, init) => {
  const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body instanceof FormData ? "form" : undefined;
  calls.push({ url, body });
  if (url.includes("/stable_token")) return { access_token: "TOKEN", expires_in: 7200 };
  if (url.includes("/material/add_material")) return { media_id: "COVER_ID", url: "http://mmbiz/x" };
  if (url.includes("/draft/add")) return failDraft ? { errcode: failDraft, errmsg: "invalid ip 1.2.3.4, not in whitelist" } : { media_id: `DRAFT_${calls.length}` };
  if (url.includes("/draft/delete")) return { errcode: 0 };
  throw new Error(`unexpected ${url}`);
});

test("渲染：内联样式、转义、编号、标题与摘要长度", () => {
  const html = renderWechatHtml(edition as any);
  assert.ok(!html.includes("<script>"), "正文里的尖括号要转义");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!/class=|<style/.test(html), "公众号会删掉 class 和 <style>，只能用内联样式");
  assert.ok(html.includes("[2]") && html.includes("另见 Med-Tech Insights") && html.includes(">进展<"));
  assert.ok(html.includes("https://example.com/3"), "参考链接以纯文本放在文末");
  assert.ok(!html.includes("研究前沿"), "空栏目不出现");
  const a = buildArticle(edition as any, { titleStyle: "headline", author: "外科器械日报" });
  assert.equal(a.title, "Edwards 三尖瓣修复系统获 FDA 批准", "头条标题超过 32 字时用快讯版");
  assert.ok(Array.from(a.digest).length <= LIMITS.digest);
  assert.equal(articleTitle({ ...edition, headline: entry(1, { titleZh: "很".repeat(40), flashZh: "长".repeat(40) }) } as any, "headline"), "外科器械日报｜10月26日");
  assert.equal(articleTitle(edition as any, "dated"), "外科器械日报｜10月26日");
});

test("草稿标题固定为「刊名｜日期」：不再按头条长度在两种格式间切换（D-028）", () => {
  const shipped = JSON.parse(readFileSync(join(here, "config", "publish.json"), "utf8"));
  assert.equal(shipped.wechat.titleStyle, "dated");
  // 头条很短（31 字，旧逻辑会用它当标题）时也必须是「刊名｜日期」
  const short = entry(1, { titleZh: "Reselute 注册 317 例开放胫骨骨折抗生素髓内钉试验" });
  assert.equal(articleTitle({ ...edition, headline: short } as any, shipped.wechat.titleStyle), "外科器械日报｜10月26日");
});

test("公众号正文不包含邮件的内部管理内容", () => {
  const html = renderWechatHtml(edition as any);
  for (const text of ["待你决定", "系统状况", "本周编辑建议", "直接回复这封邮件"]) {
    assert.ok(!html.includes(text), `公众号不应包含：${text}`);
  }
});

test("首次运行的那期真实日报不超过公众号正文上限", () => {
  const real = join(here, "daily-feed", "2026", "2026-10-26.json");
  if (!existsSync(real)) return;
  const a = buildArticle(JSON.parse(readFileSync(real, "utf8")), { titleStyle: "headline", author: "外科器械日报" });
  assert.ok(a.content.length < LIMITS.content * 0.6, `正文 ${a.content.length} 字符，离上限太近`);
});

test("草稿：失败会记下原因并允许重试，成功后同一期不再重复放", async () => {
  failDraft = 40164;
  const r1 = await publishDraft(DAY);
  assert.equal(r1.status, "failed");
  assert.match(r1.lastError!, /40164/);
  assert.match(r1.lastError!, /白名单/);
  assert.equal(needsDraft(DAY), true);

  failDraft = null;
  const r2 = await publishDraft(DAY);
  assert.equal(r2.status, "drafted");
  assert.equal(r2.attempts, 2);
  assert.equal(needsDraft(DAY), false);
  const add = calls.filter((c) => c.url.includes("/draft/add")).pop()!;
  const art = (add.body as any).articles[0];
  assert.equal(art.thumb_media_id, "COVER_ID");
  assert.equal(art.need_open_comment, 1);
  assert.equal(calls.filter((c) => c.url.includes("/add_material")).length, 1, "封面只上传一次");
  assert.equal(calls.filter((c) => c.url.includes("/stable_token")).length, 1, "token 有缓存");

  const before = calls.length;
  const r3 = await publishDraft(DAY);
  assert.equal(r3.mediaId, r2.mediaId);
  assert.equal(calls.length, before, "已放过的不再调用微信");

  const r4 = await publishDraft(DAY, { force: true });
  assert.notEqual(r4.mediaId, r2.mediaId);
  assert.ok(calls.some((c) => c.url.includes("/draft/delete") && (c.body as any).media_id === r2.mediaId), "重放时先删旧草稿");
  assert.ok(existsSync(join(root, "daily-feed", "wechat", `${DAY}.html`)), "同时生成本地预览");
});

test("重试次数用完就不再试", async () => {
  const day = "2026-10-27";
  writeJson(paths.dailyFeed(day, "json"), { ...edition, day });
  failDraft = 48001;
  await publishDraft(day);
  await publishDraft(day);
  assert.equal(publishRow(day)!.attempts, 2);
  assert.equal(needsDraft(day), false);
  failDraft = null;
});

test("代理检查：开代理但没排除微信时提醒", () => {
  assert.match(proxyProblem({ HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost,api.deepseek.com" })!, /NO_PROXY/);
  assert.equal(proxyProblem({ HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "localhost,api.weixin.qq.com" }), null);
  assert.equal(proxyProblem({}), null);
});

test("简报：显示草稿状态和编号", () => {
  const text = renderBrief(DAY, edition as any, publishRow(DAY), true);
  assert.match(text, /已放进草稿箱/);
  assert.match(text, /09:00/);
  assert.match(text, /订阅号助手/);
  assert.match(text, /\[1\] 头条｜Edwards/);
  assert.match(text, /\[3\] 快讯 3/);
  assert.match(renderBrief(DAY, null), /还没有生成/);
  assert.match(renderBrief("2026-10-27", edition as any, publishRow("2026-10-27"), true), /失败/);
});

test("反馈：按编号记录，带标题快照；编号不存在时报错", () => {
  const ev = recordFeedback({ action: "down", day: DAY, n: 2, note: "太水", origin: "wechat" });
  assert.equal(ev.itemId, "item-2");
  assert.equal(ev.snapshot?.titleZh, "条目 2 的中文标题");
  const rs = recordFeedback({ action: "rescore", day: DAY, n: 1, score: 85 });
  assert.equal(rs.score, 85);
  assert.throws(() => recordFeedback({ action: "up", day: DAY, n: 99 }), /没有编号/);
  assert.throws(() => recordFeedback({ action: "rescore", day: DAY, n: 1, score: 150 }), /0–100/);
  const m = recordFeedback({ action: "missed", day: DAY, url: "https://example.com/unknown", note: "重要" });
  assert.equal(m.url, "https://example.com/unknown");
  const rows = readJsonl<any>(paths.feedback);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].origin, "wechat");
});
