// W4c 每周编辑建议、W5 检索效率与模型对比：只读归档、登记待决定事项、周一随邮件附上。不访问外部服务。
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-weekly-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";
for (const k of ["KIMI_API_KEY", "KIMI_BASE_URL", "KIMI_MODEL"]) delete process.env[k];

const { paths } = await import("../src/lib/paths.ts");
const { appendJsonl, writeJson } = await import("../src/lib/jsonl.ts");
const { computeEfficiency, efficiencyFindings, writeEfficiency } = await import("../src/ops/efficiency.ts");
const { isWeeklyDay, writeWeekly } = await import("../src/ops/weekly.ts");
const { compareModels, agreement } = await import("../src/eval/models.ts");
const { openProposals } = await import("../src/feedback/proposals.ts");
const { emailParts, renderEmailHtml } = await import("../src/publish/email.ts");

const MON = "2026-11-02";
const item = (id: string, sourceId: string, tier: string, title = id) => ({ id, sourceId, sourceName: sourceId, sourceType: sourceId === "pubmed" ? "academic" : "industry_media", tier, url: `https://e.com/${id}`, canonicalUrl: `https://e.com/${id}`, ids: {}, title, publishedAt: null, dateOnly: true, collectedAt: `${MON}T00:00:00Z`, freshness: "fresh", extra: sourceId === "ctgov" ? { stream: "new", sponsorType: "企业发起" } : {} });
const judged = (itemId: string, sourceId: string, score: number, threshold: number) => ({ itemId, sourceId, tier: "T1", judgedAt: `${MON}T00:00:00Z`, prefilter: { verdict: "PASS" }, avgScore: score, threshold, passed: score >= threshold, promptVersions: {}, models: {}, ...(score >= 50 ? { writing: { titleZh: itemId, summaryZh: "", whyItMatters: "", flashZh: "" } } : {}) });
const entry = (n: number, itemId: string, sourceId: string) => ({ n, itemId, sourceId, sourceName: sourceId, url: `https://e.com/${itemId}`, date: MON, titleZh: itemId, summaryZh: "", whyItMatters: "", flashZh: "", avgScore: 70, threshold: 60, tier: "T1", eventType: "research", section: "research", companies: [], alsoReportedBy: [] });

appendJsonl(paths.dayFile("raw", MON), [item("p1", "pubmed", "T1", "A case report of x"), item("p2", "pubmed", "T1"), item("c1", "ctgov", "T1"), item("m1", "medicaldevice-network", "T2")]);
appendJsonl(paths.dayFile("judged", MON), [judged("p1", "pubmed", 30, 60), judged("p2", "pubmed", 65, 60), judged("c1", "ctgov", 70, 60), judged("m1", "medicaldevice-network", 40, 76)]);
appendJsonl(paths.dayFile("health", MON), [{ runId: "r", at: `${MON}T00:00:00Z`, sourceId: "medicaldevice-network", status: "active", ok: true, fetched: 5, new: 1, stale: 0, errors: [], ms: 1 }]);
appendJsonl(paths.dayFile("llm-usage", MON), [{ at: `${MON}T00:00:00Z`, step: "score", model: "m", inputTokens: 1, outputTokens: 1, costCny: 0.4 }]);
mkdirSync(join(root, "daily-feed", "2026"), { recursive: true });
const edition = { day: MON, title: "外科器械日报", window: { start: `${MON}T00:00:00Z`, end: `${MON}T00:30:00Z` }, generatedAt: `${MON}T00:30:00Z`, lede: "l", ledeBy: "model", headline: entry(1, "c1", "ctgov"), sections: [{ key: "research", name: "研究前沿", entries: [entry(2, "p2", "pubmed")] }], flash: [], references: [], stats: { body: 2, flash: 0 } };
writeJson(paths.dailyFeed(MON, "json"), edition);
writeJson(paths.evalFile(`runs/${MON}.json`), { day: MON, current: { T1: { threshold: 60, posPass: 1, pos: 10, negPass: 0, neg: 5, mustPass: 0, must: 2 }, T2: { threshold: 76, posPass: 0, pos: 3, negPass: 0, neg: 0, mustPass: 0, must: 0 } }, results: [] });
writeJson(paths.state("eval.json"), { lastReportDay: MON });

test("检索效率：信源漏斗、见报、上限天数、病例报告、CT.gov 分组、成本分摊", () => {
  const e = computeEfficiency(MON, 1);
  const pm = e.funnels.find((f) => f.sourceId === "pubmed")!;
  assert.deepEqual([pm.judged, pm.passed, pm.used], [2, 1, 1]);
  assert.equal(e.pubmed.caseReports, 1);
  assert.deepEqual(e.ctgov, [{ key: "new｜企业发起", judged: 1, passed: 1 }]);
  assert.equal(e.cost.perJudged, 0.1);
  assert.equal(e.editions[0]!.body, 2);
  assert.ok(efficiencyFindings(e)[0]!.startsWith("正文平均 2.0 条"));
  assert.equal(e.activeDays, 1);
  assert.ok(existsSync(writeEfficiency(MON).file));
});

test("每周编辑建议：周一与额外日期才附；登记信源、D-007、D-009 三项待决定；周一的邮件里有这一节", () => {
  assert.equal(isWeeklyDay(MON), true);
  assert.equal(isWeeklyDay("2026-11-03"), false);
  assert.equal(isWeeklyDay("2026-10-31"), true, "config/ops.json 的 extraDays");
  const { file, blocks } = writeWeekly(MON);
  assert.deepEqual(blocks.map((b) => b.title), ["评测", "反馈", "信源与检索效率", "新术语", "门槛与评分"]);
  assert.match(readFileSync(file, "utf8"), /## 待你决定/);
  const keys = openProposals().map((p) => p.key);
  assert.ok(keys.includes("sources:expand-media") && keys.includes("d009:auto-threshold"));
  writeWeekly(MON);
  assert.ok(keys.includes("d007:query-scope"));
  assert.equal(openProposals().length, 3, "重复生成不重复登记");
  const parts = emailParts(edition as never);
  assert.ok(parts.weekly?.length);
  assert.match(renderEmailHtml(edition as never, parts), /本周编辑建议/);
  assert.equal(emailParts({ ...edition, day: "2026-11-03" } as never).weekly, undefined);
});

test("模型对比：没有 Kimi 密钥就跳过并写明；一致程度的计算", async () => {
  const { result, report } = await compareModels({ preset: "kimi" });
  assert.match(result.skipped!, /\.env 缺少 KIMI_BASE_URL、KIMI_API_KEY、KIMI_MODEL/);
  assert.match(readFileSync(report, "utf8"), /跳过/);
  const r = (id: string, score: number) => ({ caseId: id, score }) as never;
  const ag = agreement([r("a", 10), r("b", 50), r("c", 90)], [r("a", 20), r("b", 60), r("c", 100)]);
  assert.equal(ag.mad, 10);
  assert.equal(Math.round(ag.r! * 100), 100);
});
