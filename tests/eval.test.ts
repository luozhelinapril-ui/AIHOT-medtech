// W4 评测：样本归类、取材料、打分、指标与门槛扫描、何时该重评。不访问外部服务。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-eval-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
cpSync(join(here, "prompts"), join(root, "prompts"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";
process.env.DEEPSEEK_BASE_URL = "http://fake.local";
process.env.DEEPSEEK_API_KEY = "test";

const { appendJsonl, readJsonl, writeJson } = await import("../src/lib/jsonl.ts");
const { paths } = await import("../src/lib/paths.ts");
const { bjDay } = await import("../src/lib/time.ts");
const { setTransport } = await import("../src/judge/llm.ts");
const { casesFromTechRadar, casesFromFeedback, importTechRadar } = await import("../src/eval/gold.ts");
const { metricsAt, sweep, bestThreshold, runEval, evalDue } = await import("../src/eval/run.ts");
type CaseResult = import("../src/eval/run.ts").CaseResult;

const efetch = readFileSync(join(here, "tests/fixtures/pubmed-efetch.xml"), "utf8");
const study = JSON.parse(readFileSync(join(here, "tests/fixtures/ctgov-studies.json"), "utf8")).studies[0];

const signal = (id: string, over: Record<string, unknown>) => ({
  id, sourceId: "pubmed-neurosurgery", title: `T ${id}`, url: `https://example.com/${id}`, publishedAt: "2026-07-01", rawSummary: "s", reviewStatus: "confirmed", ...over,
});
const signals = [
  signal("star", { starred: true, url: "https://pubmed.ncbi.nlm.nih.gov/42517495/", resourceMetadata: { pmid: "42517495" } }),
  signal("high", { strategicValue: "high", url: "https://clinicaltrials.gov/study/NCT07891741" }),
  signal("ok", { strategicValue: "medium", url: "https://www.medicaldevice-network.com/news/acme/" }),
  signal("weak", { reviewStatus: "rejected", reviewReason: "weak_device_relevance", url: "https://example.com/weak" }),
  signal("offdomain", { reviewStatus: "rejected", reviewReason: "off_domain", title: "Distalmotion 510(k)" }),
  signal("pending", { reviewStatus: "needs_review" }),
  signal("parked", { reviewStatus: "parked" }),
  signal("byai", { reviewStatus: "confirmed", aiVerdict: { applied: true } }),
];

before(() => {
  writeJson(join(root, "signals.json"), signals);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("efetch.fcgi")) return new Response(efetch, { status: 200, headers: { "content-type": "application/xml" } });
    if (url.includes("clinicaltrials.gov/api/v2/studies/")) return new Response(JSON.stringify(study), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  // 假模型：标题里带 weak 的给低分，其余给高分；预筛一律通过
  setTransport(async ({ body }) => {
    const msgs = body.messages as Array<{ content: string }>;
    const system = msgs[0]!.content;
    const user = msgs[1]!.content;
    const out = system.includes("预筛员") ? { verdict: "PASS" } : { type: "research", score: /weak/i.test(user) ? 30 : 82, why: "理由" };
    return { content: JSON.stringify(out), inputTokens: 100, outputTokens: 20 };
  });
});

test("Tech Radar 样本归类：加星/高价值→应该见报，确认→值得看，弱相关拒绝→不该见报，非神外拒绝→范围差异，待审/搁置/AI 自动落定的不导入", () => {
  const cases = casesFromTechRadar(signals as never);
  const label = (id: string) => cases.find((c) => c.id === `tr:${id}`)?.label;
  assert.equal(label("star"), "must");
  assert.equal(label("high"), "must");
  assert.equal(label("ok"), "good");
  assert.equal(label("weak"), "no");
  assert.equal(label("offdomain"), "scope_diff");
  assert.equal(label("pending"), undefined);
  assert.equal(label("parked"), undefined);
  assert.equal(label("byai"), undefined);   // AI 评审自动落定的不算人工判断
  assert.equal(cases.find((c) => c.id === "tr:star")?.ref.pmid, "42517495");
  assert.equal(cases.find((c) => c.id === "tr:high")?.ref.nct, "NCT07891741");
});

test("反馈样本：同一条目以最后一次为准；改分按分数归类并记下目标分", () => {
  const cases = casesFromFeedback([
    { eventId: "a", timestamp: "t", action: "up", itemId: "x", origin: "wechat" },
    { eventId: "b", timestamp: "t", action: "down", itemId: "x", note: "太水", origin: "wechat" },
    { eventId: "c", timestamp: "t", action: "rescore", itemId: "y", score: 85, origin: "wechat" },
    { eventId: "d", timestamp: "t", action: "rescore", itemId: "z", score: 55, origin: "wechat" },
    { eventId: "e", timestamp: "t", action: "missed", url: "https://example.com/m", origin: "wechat" },
    { eventId: "f", timestamp: "t", action: "term_mute", term: "x", origin: "wechat" },
  ]);
  assert.equal(cases.length, 4);
  const byId = Object.fromEntries(cases.map((c) => [c.id, c]));
  assert.equal(byId["fb:b"]!.label, "no");
  assert.match(byId["fb:b"]!.why, /太水/);
  assert.equal(byId["fb:c"]!.label, "must");
  assert.equal(byId["fb:c"]!.targetScore, 85);
  assert.equal(byId["fb:d"]!.label, "good");
  assert.equal(byId["fb:e"]!.label, "must");
});

test("指标与门槛扫描：查全、误入、精确率；负例太少时不给建议", () => {
  const r = (label: CaseResult["label"], score: number | null): CaseResult => ({ caseId: `${label}-${score}`, label, origin: "techradar", group: "T1", fidelity: "full", title: "", url: "", why: "", verdict: "PASS", score });
  const results = [r("must", 90), r("must", 55), r("good", 70), r("good", 62), r("no", 65), r("no", 40), r("scope_diff", 99), r("good", null)];
  const m = metricsAt(results, 60);
  assert.deepEqual([m.mustPass, m.must, m.posPass, m.pos, m.negPass, m.neg], [1, 2, 3, 5, 1, 2]);
  assert.equal(m.precision, 0.75);
  assert.equal(sweep(results).length, 26);
  assert.equal(bestThreshold(sweep(results)), null);   // 负例只有 2 条
  const many = [...Array.from({ length: 6 }, (_, i) => r("good", 70 + i)), ...Array.from({ length: 6 }, (_, i) => r("no", 50 + i))];
  assert.equal(bestThreshold(sweep(many))!.threshold, 70);   // 并列时取较高的门槛
});

test("评测全流程：导入 → 取材料（PubMed/CT.gov 用原文，媒体退回标题摘要）→ 打分 → 报告；有新反馈就该重评", async () => {
  const imported = importTechRadar(join(root, "signals.json"));
  assert.equal(imported.length, 5);
  assert.equal(evalDue(bjDay()), true);
  const r = await runEval();
  assert.equal(r.complete, true);
  assert.equal(r.scored, 5);
  const items = readJsonl<{ caseId: string; fidelity: string; item: { sourceId: string } }>(paths.evalFile("items.jsonl"));
  const fid = Object.fromEntries(items.map((e) => [e.caseId, `${e.fidelity}:${e.item.sourceId}`]));
  assert.equal(fid["tr:star"], "full:pubmed");
  assert.equal(fid["tr:high"], "full:ctgov");
  assert.equal(fid["tr:ok"], "title_summary:eval");
  const report = readFileSync(r.report!, "utf8");
  assert.match(report, /## 二、当前门槛下/);
  assert.match(report, /范围差异/);
  assert.match(report, /Distalmotion/);
  assert.ok(existsSync(paths.evalFile(`runs/${bjDay()}.json`)));
  assert.equal(evalDue(bjDay()), false);
  // 再跑一次全部命中缓存：不新增模型调用
  const usageFile = paths.dayFile("llm-usage", bjDay());
  const before = readJsonl(usageFile).length;
  await runEval();
  assert.equal(readJsonl(usageFile).length, before);
  appendJsonl(paths.feedback, [{ eventId: "n1", timestamp: new Date().toISOString(), action: "down", itemId: "nowhere", origin: "wechat" }]);
  assert.equal(evalDue(bjDay()), true);
});

test("候选评分标准（W4b）：在副本上重评，对比正式标准，算日常影响，登记为待你决定；正式提示词不动", async () => {
  const { runCandidate, proposeCandidate } = await import("../src/eval/candidate.ts");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { openProposals } = await import("../src/feedback/proposals.ts");
  const official = readFileSync(join(root, "prompts", "score.md"), "utf8");
  mkdirSync(join(root, "prompts", "candidates"), { recursive: true });
  writeFileSync(join(root, "prompts", "candidates", "score-x.md"), official + "\nCANDIDATE-X\n");
  writeFileSync(join(root, "prompts", "candidates", "score-x.changes.md"), "- 放宽新兴技术的早期研究\n");
  // 候选标准下所有条目都给 88 分
  setTransport(async ({ body }) => {
    const msgs = body.messages as Array<{ content: string }>;
    const system = msgs[0]!.content;
    const out = system.includes("预筛员") ? { verdict: "PASS" } : { type: "research", score: system.includes("CANDIDATE-X") ? 88 : 30, why: "候选理由" };
    return { content: JSON.stringify(out), inputTokens: 100, outputTokens: 20 };
  });
  const day = bjDay();
  appendJsonl(paths.dayFile("raw", day), [{ id: "d1", sourceId: "medicaldevice-network", sourceName: "MDN", sourceType: "industry_media", tier: "T2", url: "https://example.com/d1", canonicalUrl: "https://example.com/d1", ids: {}, title: "Daily one", publishedAt: new Date().toISOString(), dateOnly: false, collectedAt: new Date().toISOString(), freshness: "fresh" }]);
  appendJsonl(paths.dayFile("judged", day), [{ itemId: "d1", sourceId: "medicaldevice-network", tier: "T2", judgedAt: new Date().toISOString(), prefilter: { verdict: "PASS" }, avgScore: 40, threshold: 76, passed: false, promptVersions: {}, models: {} }]);
  const { report, result } = await runCandidate({ file: "prompts/candidates/score-x.md", tag: "x", dailyDays: 1 });
  assert.equal(result.candidate.length, 5);
  assert.ok(result.candidate.every((r) => r.score === 88));
  assert.deepEqual(result.daily.map((d) => [d.before, d.after]), [[40, 88]]);
  const text = readFileSync(report, "utf8");
  assert.match(text, /## 一、评测样本/);
  assert.match(text, /过门槛：正式 0 条.*→ 候选 1 条/);
  assert.equal(readFileSync(join(root, "prompts", "score.md"), "utf8"), official, "正式提示词不动");
  const p = proposeCandidate(result);
  assert.equal(p.apply.kind, "replace_file");
  assert.ok(p.detail[0]!.includes("放宽新兴技术"));
  assert.ok(p.detail.some((l) => l.startsWith("研究与试验（门槛")));
  assert.equal(openProposals().length, 1);
  assert.equal(proposeCandidate(result).id, p.id, "重评只更新，不重复登记");
});
