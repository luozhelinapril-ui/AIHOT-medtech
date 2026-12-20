// W5 检索效率：每个信源的漏斗（采到 → 判断 → 过门槛 → 见报）与成本，PubMed 的命中质量与每日上限，CT.gov 按事件与发起方的产出。
// 纯读取归档，不调模型。结论只是建议：改查询、改上限、加信源都要 ZL 同意（D-006、D-007、D-008）。
// 报告：daily-feed/internal/efficiency/<日期>.md（npm run efficiency；每周编辑建议里引用摘要）。
import { existsSync, readFileSync } from "node:fs";
import type { Edition } from "../compose/index.ts";
import { loadSources } from "../lib/config.ts";
import { readJsonl, writeText } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { addDays, daysBetween } from "../lib/time.ts";
import type { HealthRecord, Item, Judgment } from "../lib/types.ts";
import { entriesOf } from "../feedback/cli.ts";
import type { UsageRow } from "../judge/llm.ts";

export interface SourceFunnel {
  sourceId: string; name: string; status: string; dailyCap?: number;
  runs: number; failedRuns: number; collected: number; judged: number; blocked: number; passed: number; written: number; used: number;
  capDays: number; estCostCny: number; costPerUsed: number | null;
}

export interface Efficiency {
  from: string; to: string; days: string[];
  /** 有采集记录的天数（系统刚上线时少于 days.length，按天平均用它） */
  activeDays: number;
  funnels: SourceFunnel[];
  editions: Array<{ day: string; body: number; flash: number }>;
  pubmed: { judged: number; passRate: number | null; caseReports: number; scoreBuckets: Record<string, number>; capDays: number; cap?: number };
  ctgov: Array<{ key: string; judged: number; passed: number }>;
  cost: { calls: number; costCny: number; perJudged: number | null };
}

function readEditions(days: string[]): Edition[] {
  return days.map((d) => paths.dailyFeed(d, "json")).filter(existsSync).map((f) => JSON.parse(readFileSync(f, "utf8")) as Edition);
}

export function computeEfficiency(today: string, nDays = 7): Efficiency {
  const days = daysBetween(addDays(today, -(nDays - 1)), today);
  const raw = days.flatMap((d) => readJsonl<Item>(paths.dayFile("raw", d)));
  const byItem = new Map(raw.map((i) => [i.id, i]));
  const judged = days.flatMap((d) => readJsonl<Judgment>(paths.dayFile("judged", d)).map((j) => ({ ...j, day: d })));
  const health = days.flatMap((d) => readJsonl<HealthRecord>(paths.dayFile("health", d)));
  const usage = days.flatMap((d) => readJsonl<UsageRow>(paths.dayFile("llm-usage", d)));
  const eds = readEditions(days);
  const used = new Map<string, number>();
  for (const ed of eds) for (const e of entriesOf(ed)) used.set(e.sourceId, (used.get(e.sourceId) ?? 0) + 1);

  // 成本按“每次判断平均花费”分摊到信源（用量记录不带条目，只能估算）
  const totalCost = usage.reduce((a, r) => a + r.costCny, 0);
  const perJudged = judged.length ? totalCost / judged.length : null;

  const funnels: SourceFunnel[] = loadSources().map((s) => {
    const js = judged.filter((j) => j.sourceId === s.id);
    const hs = health.filter((h) => h.sourceId === s.id);
    const perDay = new Map<string, number>();
    for (const j of js) perDay.set(j.day, (perDay.get(j.day) ?? 0) + 1);
    const capDays = s.dailyCap ? [...perDay.values()].filter((n) => n >= s.dailyCap!).length : 0;
    const u = used.get(s.id) ?? 0;
    const est = perJudged !== null ? perJudged * js.length : 0;
    return {
      sourceId: s.id, name: s.name, status: s.status, ...(s.dailyCap ? { dailyCap: s.dailyCap } : {}),
      runs: hs.length, failedRuns: hs.filter((h) => !h.ok).length, collected: hs.reduce((a, h) => a + h.new, 0),
      judged: js.length, blocked: js.filter((j) => j.prefilter.verdict === "BLOCK").length, passed: js.filter((j) => j.passed).length,
      written: js.filter((j) => j.writing).length, used: u, capDays, estCostCny: est, costPerUsed: u ? est / u : null,
    };
  });

  const pm = judged.filter((j) => j.sourceId === "pubmed" && j.avgScore !== undefined);
  const buckets: Record<string, number> = {};
  for (const j of pm) { const b = `${Math.floor(j.avgScore! / 10) * 10}`; buckets[b] = (buckets[b] ?? 0) + 1; }
  const caseReport = /case report|case series|a case of|病例报告|个案/i;
  const pubmedCap = loadSources().find((s) => s.id === "pubmed")?.dailyCap;

  const ctKey = (j: Judgment) => {
    const x = (byItem.get(j.itemId)?.extra ?? {}) as Record<string, unknown>;
    return `${String(x.stream ?? "?")}｜${String(x.sponsorType ?? "?")}`;
  };
  const ct = new Map<string, { judged: number; passed: number }>();
  for (const j of judged.filter((j) => j.sourceId === "ctgov" && j.prefilter.verdict !== "BLOCK")) {
    const k = ctKey(j);
    const v = ct.get(k) ?? { judged: 0, passed: 0 };
    v.judged++; if (j.passed) v.passed++;
    ct.set(k, v);
  }

  return {
    from: days[0]!, to: days.at(-1)!, days, activeDays: Math.max(1, new Set(health.map((h) => h.at.slice(0, 10))).size), funnels,
    editions: eds.map((e) => ({ day: e.day, body: e.stats.body ?? 0, flash: e.stats.flash ?? 0 })),
    pubmed: {
      judged: pm.length, passRate: pm.length ? pm.filter((j) => j.passed).length / pm.length : null,
      caseReports: pm.filter((j) => caseReport.test(byItem.get(j.itemId)?.title ?? "")).length, scoreBuckets: buckets,
      capDays: funnels.find((f) => f.sourceId === "pubmed")?.capDays ?? 0, ...(pubmedCap ? { cap: pubmedCap } : {}),
    },
    ctgov: [...ct.entries()].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.judged - a.judged),
    cost: { calls: usage.length, costCny: totalCost, perJudged },
  };
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

/** 给每周编辑建议用的几句结论。 */
export function efficiencyFindings(e: Efficiency): string[] {
  const out: string[] = [];
  const media = e.funnels.filter((f) => f.status === "active" && !["pubmed", "ctgov"].includes(f.sourceId));
  const mediaInScope = media.reduce((a, f) => a + f.judged, 0) / e.activeDays;
  const mediaUsed = media.reduce((a, f) => a + f.used, 0);
  const bodyAvg = e.editions.length ? e.editions.reduce((a, x) => a + x.body, 0) / e.editions.length : 0;
  out.push(`正文平均 ${bodyAvg.toFixed(1)} 条（目标 9–13 含头条，共 ${e.editions.length} 期）；媒体源每天进入范围的新稿约 ${mediaInScope.toFixed(1)} 条（“新增”里多是首次采集时的旧稿），见报 ${mediaUsed} 条`);
  const pm = e.funnels.find((f) => f.sourceId === "pubmed");
  if (pm) out.push(`PubMed：判断 ${pm.judged} 条、过门槛 ${pct(pm.passed, pm.judged)}、见报 ${pm.used} 条；病例报告类 ${e.pubmed.caseReports} 条；达到每日上限 ${e.pubmed.capDays}/${e.days.length} 天`);
  const ct = e.funnels.find((f) => f.sourceId === "ctgov");
  const industry = e.ctgov.filter((x) => x.key.includes("企业")).reduce((a, x) => ({ j: a.j + x.judged, p: a.p + x.passed }), { j: 0, p: 0 });
  if (ct) out.push(`CT.gov：判断 ${ct.judged} 条、过门槛 ${pct(ct.passed, ct.judged)}、见报 ${ct.used} 条；其中企业发起/参与 ${industry.j} 条、过门槛 ${pct(industry.p, industry.j)}`);
  out.push(`模型：${e.activeDays} 天 ${e.cost.calls} 次调用、约 ${e.cost.costCny.toFixed(2)} 元（含评测）；每判断一条约 ${e.cost.perJudged === null ? "—" : e.cost.perJudged.toFixed(3)} 元`);
  return out;
}

export function renderEfficiency(e: Efficiency, extra: string[] = []): string {
  const L: string[] = [`# 检索效率｜${e.from} 至 ${e.to}`, ""];
  L.push("只读归档，不调模型。成本按“每判断一条的平均花费”分摊到信源（用量记录不带条目，是估算），含评测的调用。", "");
  L.push("## 结论", "", ...efficiencyFindings(e).map((x) => `- ${x}`), ...extra.map((x) => `- ${x}`), "");
  L.push("## 一、信源漏斗", "", "| 信源 | 状态 | 采集轮次（失败） | 新增（含旧稿） | 判断（进入范围） | 预筛拦下 | 过门槛 | 写了文案 | 见报 | 到上限天数 | 估算成本（元） | 每见报一条（元） |", "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const f of e.funnels) {
    L.push(`| ${f.name} | ${f.status} | ${f.runs}（${f.failedRuns}） | ${f.collected} | ${f.judged} | ${f.blocked} | ${f.passed}（${pct(f.passed, f.judged)}） | ${f.written} | ${f.used} | ${f.dailyCap ? `${f.capDays}/${e.days.length}（上限 ${f.dailyCap}）` : "—"} | ${f.estCostCny.toFixed(2)} | ${f.costPerUsed === null ? "—" : f.costPerUsed.toFixed(2)} |`);
  }
  L.push("", "## 二、每期版面", "", "| 日期 | 正文（含头条） | 快讯 |", "|---|---:|---:|", ...e.editions.map((x) => `| ${x.day} | ${x.body} | ${x.flash} |`), "");
  L.push("## 三、PubMed", "", `判断 ${e.pubmed.judged} 条，过门槛 ${e.pubmed.passRate === null ? "—" : `${Math.round(e.pubmed.passRate * 100)}%`}；标题像病例报告的 ${e.pubmed.caseReports} 条；达到每日上限（${e.pubmed.cap ?? "—"}）${e.pubmed.capDays} 天。`, "");
  L.push("| 分数段 | 条数 |", "|---|---:|", ...Object.entries(e.pubmed.scoreBuckets).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `| ${k}–${Number(k) + 9} | ${v} |`), "");
  L.push("## 四、ClinicalTrials.gov（事件｜发起方）", "", "| 事件｜发起方 | 判断 | 过门槛 |", "|---|---:|---:|", ...e.ctgov.map((x) => `| ${x.key} | ${x.judged} | ${x.passed}（${pct(x.passed, x.judged)}） |`), "");
  return L.join("\n");
}

export function writeEfficiency(today: string, extra: string[] = []): { file: string; e: Efficiency } {
  const e = computeEfficiency(today);
  const file = paths.internalReport("efficiency", today);
  writeText(file, renderEfficiency(e, extra) + "\n");
  return { file, e };
}
