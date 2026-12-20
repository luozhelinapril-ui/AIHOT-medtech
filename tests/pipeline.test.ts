// 端到端：已采集的条目 → 判断（假模型）→ 编排日报。不访问任何外部服务。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Item } from "../src/lib/types.ts";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
cpSync(join(here, "prompts"), join(root, "prompts"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";
process.env.DEEPSEEK_BASE_URL = "http://fake.local";
process.env.DEEPSEEK_API_KEY = "test";

// 动态导入：paths.ts 在导入时读取 AIHOT_MEDTECH_ROOT
const { appendJsonl, readJsonl } = await import("../src/lib/jsonl.ts");
const { paths } = await import("../src/lib/paths.ts");
const { setTransport } = await import("../src/judge/llm.ts");
const { runJudge } = await import("../src/judge/index.ts");
const { composeEdition, ledeIsGrounded } = await import("../src/compose/index.ts");
const { editionScope } = await import("../src/compose/scope.ts");

const DAY = "2026-10-26";                         // 第一期（补追期：最多往前 72 小时）
const JUDGE_1 = new Date("2026-10-26T00:47:00Z");    // 北京时间 08:47
const COMPOSE_1 = new Date("2026-10-26T00:50:00Z");  // 第一期出刊时刻 = 第二期的起点
const DAY_2 = "2026-10-27";
const JUDGE_2 = new Date("2026-10-27T00:35:00Z");
const COMPOSE_2 = new Date("2026-10-27T00:40:00Z");
const collectedAt = "2026-10-25T12:00:00.000Z";

const item = (over: Partial<Item> & Pick<Item, "id" | "title">): Item => ({
  sourceId: "medicaldevice-network", sourceName: "Medical Device Network", sourceType: "industry_media", tier: "T2",
  url: `https://example.com/${over.id}`, canonicalUrl: `https://example.com/${over.id}`, ids: {},
  publishedAt: "2026-10-25T10:00:00.000Z", dateOnly: false, collectedAt, freshness: "fresh", summary: "summary", ...over,
});

const items: Item[] = [
  item({ id: "mdn:robot", title: "FDA clears Acme Hugo X robot for spine surgery" }),
  item({ id: "mti:robot", sourceId: "med-tech-insights", sourceName: "Med-Tech Insights", title: "Acme Hugo X robot wins FDA clearance for spine surgery" }),
  item({ id: "ctgov:nct:NCT07891741:new", sourceId: "ctgov", sourceName: "ClinicalTrials.gov", sourceType: "clinical_trial_registry", tier: "T1",
    title: "Sonavex EchoMark Post-operative Vessel Monitoring", ids: { nct: "NCT07891741" }, dateOnly: true, publishedAt: "2026-10-24T00:00:00.000Z",
    extra: { stream: "new_registration", sponsorType: "企业发起", sponsorNeedsModel: false } }),
  // 窗口结束（08:00）之后、出刊前才采集到的条目也要进这一期（2026-10-26 首跑时漏掉过）
  item({ id: "pubmed:pmid:1", sourceId: "pubmed", sourceName: "PubMed", sourceType: "academic", tier: "T1", title: "Single-center robotic biopsy series", ids: { pmid: "1" }, dateOnly: true, collectedAt: "2026-10-26T00:46:00.000Z" }),
  item({ id: "mdn:drug", title: "Pharma company reports phase 3 drug results" }),
  item({ id: "mdn:old", title: "An old story about staplers", publishedAt: "2026-10-15T00:00:00.000Z", freshness: "stale" }),
  // 周五下午的稿件，周一早上才采到：第一期是补追期（72 小时），收录
  item({ id: "mdn:friday", title: "Startup closes Series C for spinal implant platform", publishedAt: "2026-10-23T09:38:26.000Z", collectedAt: "2026-10-26T00:45:55.000Z" }),
];

const SCORES: Record<string, number> = {
  "FDA clears Acme Hugo X robot for spine surgery": 85,
  "Acme Hugo X robot wins FDA clearance for spine surgery": 80,
  "Sonavex EchoMark Post-operative Vessel Monitoring": 70,
  "Single-center robotic biopsy series": 55,
  "Startup closes Series C for spinal implant platform": 78,
  "Medtronic wins CE mark for Hugo in gynecology": 82,
  "Intuitive SP pivotal trial registered": 72,
  "Late-collected story about stapler recall": 79,
};

// 第二天（第一期出刊之后）采集到的条目
const day2Collected = "2026-10-26T10:00:00.000Z";
const day2Items: Item[] = [
  item({ id: "mdn:hugo-ce", title: "Medtronic wins CE mark for Hugo in gynecology", publishedAt: "2026-10-26T08:00:00.000Z", collectedAt: day2Collected }),
  // feed 里出现的两天前的旧稿：发布时间早于上一期出刊前 6 小时 → 不收
  item({ id: "mdn:old-in-feed", title: "Two-day-old story resurfacing in the feed", publishedAt: "2026-10-24T12:00:00.000Z", collectedAt: day2Collected }),
  // 上一期出刊前几小时发布、出刊后才采到 → 收（采集延迟的宽限）
  item({ id: "mdn:late", title: "Late-collected story about stapler recall", publishedAt: "2026-10-25T20:00:00.000Z", collectedAt: day2Collected }),
  item({ id: "ctgov:nct:NCT1:new", sourceId: "ctgov", sourceName: "ClinicalTrials.gov", sourceType: "clinical_trial_registry", tier: "T1",
    title: "Intuitive SP pivotal trial registered", ids: { nct: "NCT1" }, dateOnly: true, publishedAt: "2026-10-25T00:00:00.000Z", collectedAt: day2Collected,
    extra: { stream: "new_registration", sponsorType: "企业发起" } }),
  // 只有日期、日期太早 → 不收
  item({ id: "ctgov:nct:NCT2:new", sourceId: "ctgov", sourceName: "ClinicalTrials.gov", sourceType: "clinical_trial_registry", tier: "T1",
    title: "Old registration", ids: { nct: "NCT2" }, dateOnly: true, publishedAt: "2026-10-23T00:00:00.000Z", collectedAt: day2Collected,
    extra: { stream: "new_registration", sponsorType: "企业发起" } }),
];
const titleOf = (content: string) => /标题：(.+)/.exec(content)?.[1]?.trim() ?? "";
const calls: string[] = [];

before(() => {
  appendJsonl(paths.dayFile("raw", "2026-10-25"), items);
  setTransport(async ({ body }) => {
    const messages = body.messages as Array<{ content: string }>;
    const system = messages[0]!.content;
    const user = messages[messages.length - 1]!.content;
    const t = titleOf(user);
    let out: unknown;
    if (system.includes("预筛员")) { calls.push("prefilter"); out = { verdict: t.includes("drug") ? "BLOCK" : "PASS", reason: "测试" }; }
    else if (system.includes("事件评分员")) { calls.push("score"); out = { type: "regulatory", score: SCORES[t] ?? 40, why: "测试理由" }; }
    else if (system.includes("信息抽取员")) {
      calls.push("structure");
      out = { eventType: t.includes("FDA") ? "regulatory_approval" : t.includes("EchoMark") ? "trial_start" : "research", specialties: ["骨科与脊柱"], technologies: ["手术机器人"],
        companies: t.includes("Acme") ? ["Acme"] : [], region: "美国", regulatoryStage: null, facts: ["事实一"], terms: ["脊柱机器人"], sponsorType: null };
    } else if (system.includes("日报的编辑")) {
      calls.push("write");
      out = { titleZh: `中文：${t}`, summaryZh: `摘要：${t}`, whyItMatters: "值得关注", flashZh: `快讯：${t}` };
    } else if (system.includes("同一件事")) { calls.push("sameEvent"); out = { relation: "different" }; }
    else if (system.includes("主编")) { calls.push("lede"); out = { lede: "Acme 的脊柱机器人获批领衔今日动态。" }; }
    return { content: JSON.stringify(out), inputTokens: 1000, outputTokens: 100 };
  });
});

test("判断：只判断会进下一期的条目；预筛拦下药物新闻；两次打分取平均，按信源分级门槛", async () => {
  const { judged } = await runJudge({ now: JUDGE_1 });
  assert.equal(judged.length, 6); // 10-15 的旧稿不在范围内，不判断（也不花钱）；周五的那条在补追期内
  const byId = new Map(judged.map((j) => [j.itemId, j]));
  assert.equal(byId.get("mdn:drug")!.prefilter.verdict, "BLOCK");
  assert.equal(byId.get("mdn:drug")!.scores, undefined);
  assert.equal(byId.get("mdn:robot")!.avgScore, 85);
  assert.equal(byId.get("mdn:robot")!.passed, true);                 // T2 门槛 76
  assert.equal(byId.get("ctgov:nct:NCT07891741:new")!.passed, true); // T1 门槛 60
  assert.equal(byId.get("ctgov:nct:NCT07891741:new")!.structure!.sponsorType, "企业发起");
  assert.equal(byId.get("pubmed:pmid:1")!.passed, false);
  assert.ok(byId.get("pubmed:pmid:1")!.writing, "高于 writeFloor 的未入选条目也写文案（补位/快讯用）");
  assert.equal(readJsonl(paths.termsLedger).length, 5);
  // 再跑一次：都判断过了，不再调用模型
  const before = calls.length;
  assert.equal((await runJudge({ now: JUDGE_1 })).judged.length, 0);
  assert.equal(calls.length, before);
});

test("第一期（补追期）：同一事件合并并注明其他来源；正文不足时补位；导语通过校验", async () => {
  const ed = await composeEdition(DAY, { now: COMPOSE_1 });
  assert.equal(ed.scope.mode, "catch_up");
  assert.equal(ed.headline!.itemId, "mdn:robot");
  assert.deepEqual(ed.headline!.alsoReportedBy.map((a) => a.sourceName), ["Med-Tech Insights"]);
  const body = ed.sections.flatMap((s) => s.entries);
  assert.deepEqual(body.map((e) => e.itemId).sort(), ["ctgov:nct:NCT07891741:new", "mdn:friday", "pubmed:pmid:1"]);
  assert.equal(body.find((e) => e.itemId === "pubmed:pmid:1")!.label, "补位");
  assert.equal(ed.sections.find((s) => s.key === "clinical_trial")!.entries.length, 1);
  assert.equal(ed.ledeBy, "model");
  assert.equal(ed.stats.duplicates, 1);
  const md = readFileSync(paths.dailyFeed(DAY, "md"), "utf8");
  assert.match(md, /# 外科器械日报｜2026年10月26日 星期一/);
  assert.match(md, /另见 Med-Tech Insights/);
  assert.match(md, /\[1\] Medical Device Network：https:\/\/example.com\/mdn:robot/);
  assert.ok(existsSync(paths.dailyInternal(DAY)));
  const internal = readFileSync(paths.dailyInternal(DAY), "utf8");
  assert.match(internal, /一、刊物正文/);
  assert.match(internal, /补追期（第一期）/);
  assert.match(internal, /中文：FDA clears Acme Hugo X robot/);
  assert.match(internal, /九、全部候选/);
  assert.match(internal, /八、反馈与诊断/);
  assert.match(internal, /企业发起\/参与的器械试验/);
  assert.match(internal, /Sonavex EchoMark/);
});

test("第二期（日常）：只收上一期出刊之后新采集、且确实是新的条目", async () => {
  appendJsonl(paths.dayFile("raw", "2026-10-26"), day2Items);
  const { judged } = await runJudge({ now: JUDGE_2 });
  assert.deepEqual(judged.map((j) => j.itemId).sort(), ["ctgov:nct:NCT1:new", "mdn:hugo-ce", "mdn:late"]);
  const ed = await composeEdition(DAY_2, { now: COMPOSE_2 });
  assert.equal(ed.scope.mode, "daily");
  assert.equal(ed.scope.prevDay, DAY);
  assert.equal(ed.scope.discoveryFrom, COMPOSE_1.toISOString());
  assert.equal(ed.headline!.itemId, "mdn:hugo-ce");
  const all = [ed.headline!, ...ed.sections.flatMap((x) => x.entries), ...ed.flash].map((e) => e.itemId).sort();
  assert.deepEqual(all, ["ctgov:nct:NCT1:new", "mdn:hugo-ce", "mdn:late"]); // 第一期的条目一条都不再出现
  assert.equal(ed.stats.collected, 3);
});

test("同一期可以重跑，结果不变", async () => {
  const again = await composeEdition(DAY, { now: COMPOSE_1 });
  assert.equal(again.headline!.itemId, "mdn:robot");
  const again2 = await composeEdition(DAY_2, { now: COMPOSE_2 });
  assert.equal(again2.headline!.itemId, "mdn:hugo-ce");
});

test("停机超过 72 小时：进入补追期，采集与发布最多往前追 72 小时", () => {
  const now = new Date("2026-10-31T00:40:00Z");
  const s = editionScope(now);
  assert.equal(s.mode, "catch_up");
  assert.equal(s.prevDay, DAY_2);
  assert.equal(s.discoveryFrom, "2026-10-28T00:40:00.000Z");
  const daily = editionScope(new Date("2026-10-28T00:40:00Z"));
  assert.equal(daily.mode, "daily");
  assert.equal(daily.timedFrom, "2026-10-26T18:40:00.000Z");
  assert.equal(daily.dateFrom, "2026-10-26");
});

test("导语防编造：出现条目里没有的名字或数字就不用", () => {
  const src = "Acme 的 Hugo X 获 FDA 批准，入组 120 例";
  assert.equal(ledeIsGrounded("Acme 的 Hugo X 获 FDA 批准。", src), true);
  assert.equal(ledeIsGrounded("Medtronic 也在跟进。", src), false);
  assert.equal(ledeIsGrounded("入组 300 例。", src), false);
  assert.equal(ledeIsGrounded("入组 120 例。", src), true);
});

test("周一合刊接续周五，忽略两期未发草稿；漏掉周一则按补追处理", async () => {
  const { writeJson } = await import("../src/lib/jsonl.ts");
  for (const day of ["2026-11-20", "2026-11-21", "2026-11-22"]) {
    writeJson(paths.dailyFeed(day, "json"), { day, generatedAt: day + "T00:00:00.000Z" });
  }
  const monday = new Date("2026-11-23T01:00:00Z");
  for (const scope of [editionScope(monday), editionScope(monday, "2026-11-23")]) {
    assert.equal(scope.mode, "daily");
    assert.equal(scope.discoveryFrom, "2026-11-20T00:00:00.000Z");
  }
  assert.equal(editionScope(new Date("2026-11-24T01:00:00Z")).mode, "catch_up");
});
