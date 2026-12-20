// W3 用好反馈：“漏了”诊断的各个环节、待诊断队列只处理一次、参考示例版本随反馈变化。不访问外部服务。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Item, Judgment } from "../src/lib/types.ts";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-fb-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
cpSync(join(here, "prompts"), join(root, "prompts"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";
process.env.DEEPSEEK_BASE_URL = "http://fake.local";
process.env.DEEPSEEK_API_KEY = "test";

const { appendJsonl, writeJson, readJsonl } = await import("../src/lib/jsonl.ts");
const { paths } = await import("../src/lib/paths.ts");
const { bjDay } = await import("../src/lib/time.ts");
const { setTransport } = await import("../src/judge/llm.ts");
const { judgeItem, examplesText } = await import("../src/judge/index.ts");
const { diagnoseUrl, diagnosePending } = await import("../src/judge/missed.ts");

const now = new Date();
const today = bjDay(now);
const iso = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();
const item = (id: string, over: Partial<Item> = {}): Item => ({
  id, sourceId: "medicaldevice-network", sourceName: "Medical Device Network", sourceType: "industry_media", tier: "T2",
  url: `https://www.medicaldevice-network.com/news/${id}/`, canonicalUrl: `https://medicaldevice-network.com/news/${id}`, ids: {},
  title: `Title ${id}`, publishedAt: iso(5), dateOnly: false, collectedAt: iso(4), freshness: "fresh", ...over,
});
const judged = (itemId: string, over: Partial<Judgment>): Judgment => ({
  itemId, sourceId: "medicaldevice-network", tier: "T2", judgedAt: iso(3), prefilter: { verdict: "PASS" }, passed: false, promptVersions: {}, models: {}, ...over,
});

before(() => {
  appendJsonl(paths.dayFile("raw", today), [
    item("used"), item("low"), item("blocked"), item("unjudged"), item("old", { publishedAt: iso(80) }), item("passed"),
  ]);
  appendJsonl(paths.dayFile("judged", today), [
    judged("used", { passed: true, avgScore: 85, threshold: 76 }),
    judged("low", { avgScore: 58, scores: [55, 61], threshold: 76, scoreWhy: ["常规 510(k)", ""] }),
    judged("blocked", { prefilter: { verdict: "BLOCK", reason: "纯药物" } }),
    judged("passed", { passed: true, avgScore: 80, threshold: 76 }),
  ]);
  writeJson(paths.state("reported.json"), { used: { day: today, used: true }, passed: { day: today, used: false } });
  // 没采到的那条：网页由假的 fetch 返回；判断由假模型回答
  globalThis.fetch = (async () => new Response(
    `<html><head><title>Acme robot wins CE mark</title><meta property="article:published_time" content="${iso(2)}"><meta name="description" content="CE mark for a surgical robot."></head></html>`,
    { status: 200, headers: { "content-type": "text/html" } },
  )) as typeof fetch;
  setTransport(async ({ body }) => {
    const system = (body.messages as Array<{ content: string }>)[0]!.content;
    const out = system.includes("预筛员") ? { verdict: "PASS" }
      : system.includes("事件评分员") ? { type: "regulatory", score: 81, why: "首个同类 CE" }
      : system.includes("信息抽取员") ? { eventType: "regulatory_approval", specialties: [], technologies: [], companies: ["Acme"], facts: [], terms: [] }
      : { titleZh: "Acme 手术机器人获 CE 认证", summaryZh: "摘要", whyItMatters: "原因", flashZh: "快讯" };
    return { content: JSON.stringify(out), inputTokens: 100, outputTokens: 20 };
  });
});

test("“漏了”诊断：采到了的条目，指出卡在哪一步", async () => {
  const stage = async (id: string) => (await diagnoseUrl(`https://www.medicaldevice-network.com/news/${id}/?utm_source=x`, `e-${id}`, { now })).stage;
  assert.equal(await stage("used"), "used");
  assert.equal(await stage("low"), "low_score");
  assert.equal(await stage("blocked"), "blocked");
  assert.equal(await stage("unjudged"), "not_judged");
  assert.equal(await stage("old"), "out_of_scope");
  assert.equal(await stage("passed"), "not_used");
  const low = await diagnoseUrl("https://medicaldevice-network.com/news/low", "e", { now });
  assert.match(low.detail, /平均 58 分（两次 55\/61），门槛 76；评分理由：常规 510\(k\)/);
});

test("“漏了”诊断：没采到的链接区分“信源没覆盖”和“信源覆盖但没出现”，并按现在的标准判断一次", async () => {
  const uncovered = await diagnoseUrl("https://www.fiercebiotech.com/medtech/acme-ce", "e-u", { now });
  assert.equal(uncovered.stage, "uncovered");
  assert.equal(uncovered.rejudge?.avgScore, 81);
  assert.equal(uncovered.rejudge?.passed, true);
  assert.equal(uncovered.title, "Acme 手术机器人获 CE 认证");
  const covered = await diagnoseUrl("https://www.medicaldevice-network.com/news/never-seen/", "e-c", { now, rejudge: false });
  assert.equal(covered.stage, "not_collected");
  assert.match(covered.detail, /Medical Device Network/);
});

test("待诊断队列：只处理新的“漏了”反馈，处理过的不再重复（不重复花钱）", async () => {
  appendJsonl(paths.feedback, [
    { eventId: "m1", timestamp: iso(1), action: "missed", url: "https://medicaldevice-network.com/news/low", origin: "wechat" },
    { eventId: "u1", timestamp: iso(1), action: "up", itemId: "used", snapshot: { titleZh: "见报的那条", avgScore: 85 }, origin: "wechat" },
  ]);
  assert.equal((await diagnosePending({ now })).length, 1);
  assert.equal((await diagnosePending({ now })).length, 0);
  assert.equal(readJsonl(paths.diagnoses).length, 1);
});

test("参考示例：有了人工判断后，打分记录里的示例版本随之变化", async () => {
  assert.notEqual(examplesText(), "（暂无）");
  const j = await judgeItem(item("fresh-one"));
  assert.ok(j.promptVersions.examples && j.promptVersions.examples !== "none");
});
