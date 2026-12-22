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

test("专科切换按北京时间预处理、截稿、投递，重试不重编，简报与反馈使用同一顺序", async () => {
  const { specialtyTick } = await import("../src/ops/specialty.ts");
  const { isSpecialty, readSpecialty } = await import("../src/lib/specialty.ts");
  const { brief } = await import("../src/publish/brief.ts");
  const { sha256 } = await import("../src/lib/ids.ts");
  const day = "2026-12-22";
  const sub = join(root, "specialty");
  cpSync(join(here, "specialty/config"), join(sub, "config"), { recursive: true });
  assert.equal(isSpecialty("2026-12-21"), false);
  assert.equal(isSpecialty(day), true);
  const id = day + "__general_uro_gyn";
  const dir = id + "__rev-abc";
  const file = join(sub, "daily-feed/2026", dir, id + ".json");
  const article = {
    issueId: id, issueDate: day, topicName: "普外科", runMode: "live", replay: false, healthStatus: "degraded",
    contentStatus: "ready", highlightIds: ["b", "a"], items: ["a", "b", "c"].map(itemId => ({
      itemId, sourceName: "来源", url: "https://example.com/" + itemId, score: 80,
      brief: { title: "标题" + itemId, mode: "judged", body: "第一段<第二段", review: { digest: "checked", paragraphs: ["第一段", "<第二段"] } }
    }))
  };
  const modes: string[] = [];
  const run = async (date: string, mode: string) => {
    modes.push(mode);
    if (mode !== "compose") return;
    writeJson(file, article);
    writeJson(join(sub, "daily-feed/2026", dir, "complete.json"), { issueId: id, hashes: { json: sha256(JSON.stringify(article, null, 2)) } });
    writeJson(join(sub, "data/state/issues", date + ".json"), { dir, issueId: id });
  };
  const tick = (t: string) => {
    const now = new Date(t + ":00+08:00");
    return specialtyTick(now, () => {}, run, () => now);
  };
  writeJson(paths.dailyFeed(day, "json"), { ...edition, day });
  await assert.rejects(publishDraft(day, { dryRun: true }), /交接/);
  await tick(day + "T00:20");
  await tick(day + "T06:40");
  await tick(day + "T07:55");
  assert(!publishRow(day));
  failDraft = 40164;
  await assert.rejects(tick(day + "T08:01"), /40164/);
  failDraft = null;
  await tick(day + "T08:31");
  await tick(day + "T09:01");
  assert.equal(publishRow(day)?.attempts, 2);
  assert.equal(publishRow(day)?.status, "drafted");
  assert.deepEqual(modes, ["prepare", "prepare", "compose"]);
  const html = readFileSync(join(root, "daily-feed/wechat", day + ".html"), "utf8");
  assert.match(html, /01｜标题b.*&lt;第二段.*02｜标题a/s);
  assert(!html.includes("标题c"));
  assert.match(brief(day), /已放进草稿箱.*\[1\] 标题b/s);
  assert.equal(recordFeedback({ action: "up", day, n: 1 }).itemId, "b");
  writeJson(file, { ...article, replay: true });
  assert.throws(() => readSpecialty(day), /完整性/);
  await tick("2026-12-26T08:01");
  await tick("2026-12-26T10:01");
  assert.deepEqual(modes.slice(3), ["weekend"]);
  assert.equal(brief("2026-12-26"), "");
});

test("未预处理则跑完整专科流程，空刊到上限不投 general", async () => {
  const { specialtyTick } = await import("../src/ops/specialty.ts");
  const { production } = await import("../src/lib/specialty.ts");
  const day = "2026-12-23";
  const modes: string[] = [];
  const tick = () => specialtyTick(new Date(day + "T08:30:00+08:00"), () => {}, async (_, mode) => {
    modes.push(mode);
    throw new Error("暂无精选");
  });
  for (let i = 0; i < production().maxGenerationAttempts; i++) await assert.rejects(tick(), /暂无精选/);
  await tick();
  assert.deepEqual(modes, Array(production().maxGenerationAttempts).fill("daily"));
  assert(!publishRow(day));
});

test("三段式按北京期次切换，三栏与反馈同序，缺栏不补位，错误交接不投递", async () => {
  const { usesThreePart, readSpecialty } = await import("../src/lib/specialty.ts");
  const { brief } = await import("../src/publish/brief.ts");
  const { sha256 } = await import("../src/lib/ids.ts");
  const day = "2026-12-24";
  assert.equal(usesThreePart("2026-12-22"), false);
  assert.equal(usesThreePart("2026-12-23"), true);
  const issueId = day + "__neuro";
  const sub = join(root, "specialty");
  const dir = join(sub, "daily-feed/2026", issueId);
  const ed = {
    issueId, issueDate: day, topicName: "当日专科", runMode: "live", replay: false, healthStatus: "complete",
    contentStatus: "ready", layout: "three-part", highlightIds: ["b", "a", "c", "d"],
    sections: [
      { id: "general", name: "综合动态", itemIds: ["b"] },
      { id: "specialty", name: "专科信息", itemIds: ["a", "c"] },
      { id: "flash", name: "快讯", itemIds: ["d"] }
    ], flash: [{ itemId: "d" }],
    items: ["a", "b", "c", "d", "x"].map(itemId => ({
      itemId, sourceName: "来源", url: "https://example.com/" + itemId, score: 80,
      brief: { title: "标题" + itemId, mode: "judged", body: "核验正文", review: { digest: "checked", paragraphs: ["核验正文"] } }
    }))
  };
  function save(article: object) {
    writeJson(join(sub, "data/state/issues", day + ".json"), { dir: issueId, issueId });
    writeJson(join(dir, issueId + ".json"), article);
    writeJson(join(dir, "complete.json"), { issueId, hashes: { json: sha256(JSON.stringify(article, null, 2)) } });
  }
  save({ ...ed, layout: undefined });
  await assert.rejects(publishDraft(day, { dryRun: true }), /栏目/);
  save({ ...ed, highlightIds: ["b", "c", "a", "d"] });
  assert.throws(() => readSpecialty(day), /栏目/);
  save({ ...ed, flash: [] });
  assert.throws(() => readSpecialty(day), /栏目/);
  save({ ...ed, flash: [], highlightIds: ["b", "a", "c"], sections: [...ed.sections.slice(0, 2), { ...ed.sections[2], itemIds: [] }] });
  assert.doesNotMatch(brief(day), /快讯|标题d/);
  save(ed);
  await publishDraft(day, { dryRun: true });
  const html = readFileSync(join(root, "daily-feed/wechat", day + ".html"), "utf8");
  assert.match(html, /综合动态 1 条 · 专科信息 2 条 · 快讯 1 条/);
  assert.match(html, /综合动态<\/h2>.*01｜标题b.*专科信息｜当日专科<\/h2>.*02｜标题a.*03｜标题c.*快讯<\/h2>.*04｜标题d.*\[4\] https:\/\/example.com\/d/s);
  assert.doesNotMatch(html, /标题x/);
  assert.match(brief(day), /综合动态\n\[1\] 标题b\n\n专科信息｜当日专科\n\[2\] 标题a\n\[3\] 标题c\n\n快讯\n\[4\] 标题d/);
  assert.equal(recordFeedback({ action: "up", day, n: 4 }).itemId, "d");
  assert(!publishRow(day));
});

test("正式流程在预处理、截稿编排和漏跑补生成时使用同一期次版式", async () => {
  const { runSpecialty } = await import("../src/lib/specialty.ts");
  const src = join(root, "specialty/src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "run.ts"), 'import { writeFileSync } from "node:fs"; writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));');
  for (const [date, mode, flags] of [
    ["2026-12-22", "compose", ["--production"]],
    ["2026-12-23", "prepare", ["--prepare-only", "--three-part"]],
    ["2026-12-23", "compose", ["--production", "--three-part"]],
    ["2026-12-23", "daily", ["--production", "--three-part"]],
    ["2026-12-26", "weekend", []]
  ] as const) {
    await runSpecialty(date, mode);
    const args = JSON.parse(readFileSync(join(root, "specialty/args.json"), "utf8"));
    assert.deepEqual(args, [mode === "compose" ? "compose" : "daily", "--date", date, "--json", ...flags]);
  }
});
