// W4c 每周《编辑建议》：每周一（以及 config/ops.json 的 weekly.extraDays）随日报邮件附上。
// 内容：评测变化、反馈汇总、信源表现与检索效率、新术语、门槛与评分建议。需要拍板的登记进“待你决定”（D-008）。
// 纯读取 + 登记事项，不调模型。全文另存 daily-feed/internal/weekly/<日期>.md。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { loadSelection } from "../lib/config.ts";
import { readJsonl, writeText } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjWeekday } from "../lib/time.ts";
import type { FeedbackEvent } from "../lib/types.ts";
import { emergingTerms } from "../judge/terms.ts";
import { readDiagnoses } from "../judge/missed.ts";
import { bestThreshold, sweep, type CaseResult, type Metrics } from "../eval/run.ts";
import { allProposals, upsertProposal } from "../feedback/proposals.ts";
import { evalSummary, type StatusBlock } from "../publish/status.ts";
import { computeEfficiency, efficiencyFindings, writeEfficiency } from "./efficiency.ts";
import { loadOps } from "./alerts.ts";

export function isWeeklyDay(day: string): boolean {
  const w = loadOps().weekly ?? { weekday: "星期一", extraDays: [] };
  return bjWeekday(day) === w.weekday || (w.extraDays ?? []).includes(day);
}

interface EvalRunFile { day: string; current: Record<"T1" | "T2", Metrics>; results: CaseResult[] }

/** 正式标准的评测（不含候选与模型对比），按日期升序。 */
function officialRuns(): EvalRunFile[] {
  const dir = paths.evalFile("runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().map((f) => JSON.parse(readFileSync(`${dir}/${f}`, "utf8")) as EvalRunFile);
}

const pctOf = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

function evalLines(day: string): string[] {
  const runs = officialRuns();
  const out = [`最近一次：${evalSummary()}`];
  if (runs.length >= 2) {
    const [a, b] = [runs.at(-2)!, runs.at(-1)!];
    const m = (r: EvalRunFile) => r.current.T1;
    out.push(`与上一次（${a.day}）比：研究与试验 值得看的过门槛 ${pctOf(m(a).posPass, m(a).pos)} → ${pctOf(m(b).posPass, m(b).pos)}，误入 ${pctOf(m(a).negPass, m(a).neg)} → ${pctOf(m(b).negPass, m(b).neg)}`);
  }
  const reports = existsSync(paths.evalFile("runs")) ? readdirSync(paths.evalFile("runs")).filter((f) => /-\w+\.json$/.test(f) && f >= `${addDays(day, -6)}`).map((f) => f.replace(/\.json$/, "")) : [];
  if (reports.length) out.push(`本周的对比评测：${reports.join("、")}（报告在 daily-feed/internal/eval/）`);
  return out;
}

function feedbackLines(day: string): string[] {
  const since = `${addDays(day, -6)}T00:00:00`;
  const fb = readJsonl<FeedbackEvent>(paths.feedback).filter((e) => e.timestamp >= since);
  if (!fb.length) return ["本周没有反馈。回复日报邮件即可（👍2 / 👎5 / 3 改80 / 漏了 链接）；反馈会作为打分的参考示例，也会补进评测样本。"];
  const n = (a: string) => fb.filter((e) => e.action === a).length;
  const out = [`本周 ${fb.length} 条：👍 ${n("up")}、👎 ${n("down")}、改分 ${n("rescore")}、漏了 ${n("missed")}`];
  const big = fb.filter((e) => e.action === "rescore" && e.snapshot?.avgScore !== undefined && Math.abs((e.score ?? 0) - e.snapshot.avgScore) >= 15);
  if (big.length) out.push(`改分相差 15 分以上 ${big.length} 条：${big.slice(0, 3).map((e) => `「${e.snapshot?.titleZh ?? ""}」${e.snapshot?.avgScore}→${e.score}`).join("；")}`);
  const downs = fb.filter((e) => e.action === "down" && e.snapshot?.selected);
  if (downs.length) out.push(`👎 了见报的 ${downs.length} 条：${downs.slice(0, 3).map((e) => `「${e.snapshot?.titleZh ?? ""}」${e.note ? `（${e.note}）` : ""}`).join("；")}`);
  const diag = readDiagnoses().filter((d) => d.at >= since);
  if (diag.length) {
    const by = new Map<string, number>();
    for (const d of diag) by.set(d.stage, (by.get(d.stage) ?? 0) + 1);
    out.push(`“漏了”诊断：${[...by.entries()].map(([k, v]) => `${k} ${v}`).join("、")}`);
  }
  return out;
}

function termLines(day: string): string[] {
  const t = emergingTerms(day);
  if (!t.length) return ["没有达到门槛的新术语（8 周内 ≥10 次、≥2 种信源类型，D-010）。数据还不到两周，属正常。"];
  return [`达到门槛的新术语 ${t.length} 个：${t.slice(0, 8).map((x) => `${x.term}（${x.count} 次）`).join("、")}`];
}

/** 门槛与评分：只给建议。 */
function thresholdLines(): string[] {
  const runs = officialRuns();
  const last = runs.at(-1);
  if (!last) return ["还没有评测。"];
  const sel = loadSelection();
  const out: string[] = [];
  for (const g of ["T1", "T2"] as const) {
    const best = bestThreshold(sweep(last.results.filter((r) => r.group === g && r.label !== "scope_diff")));
    const name = g === "T1" ? "研究与试验" : "媒体";
    out.push(best ? `${name}：当前门槛 ${sel.thresholds[g]}，按评测样本 F1 最高在 ${best.threshold}（${best.f1!.toFixed(2)}）` : `${name}：样本不足，不给门槛建议`);
  }
  const prompt = allProposals().filter((p) => p.key.startsWith("score-prompt:")).at(-1);
  if (prompt) out.push(`评分标准候选：${prompt.id}（${prompt.status === "open" ? "待你决定" : prompt.status}）`);
  return out;
}

/** 登记每周都要看一眼的拍板项（同一 key 只登记一次；已决定过的不会重开）。 */
function registerStanding(day: string) {
  const e = computeEfficiency(day);
  const media = e.funnels.filter((f) => f.status === "active" && !["pubmed", "ctgov"].includes(f.sourceId));
  const bodyAvg = e.editions.length ? e.editions.reduce((a, x) => a + x.body, 0) / e.editions.length : 0;
  const sel = loadSelection();
  if (bodyAvg < sel.report.headline + sel.report.bodyMin) {
    upsertProposal({
      key: "sources:expand-media",
      title: "是否扩充媒体信源（D-006）",
      detail: [
        `最近 ${e.editions.length} 期正文平均 ${bodyAvg.toFixed(1)} 条，低于目标 ${sel.report.headline + sel.report.bodyMin} 条；媒体源每天进入范围的新稿约 ${(media.reduce((a, f) => a + f.judged, 0) / e.activeDays).toFixed(1)} 条`,
        "原因是媒体源本身稿少（MassDevice、BioWorld 拒绝访问；其余几家一天 0–2 条），不是门槛或采集故障",
        "候选（都是公开接口或 RSS，不需要绕过封锁）：FDA 官方数据（openFDA 的 510(k) / PMA / De Novo / 召回）、MedTech Dive、Fierce Medtech、Medgadget",
        "同意后由 Claude 先接入 FDA 官方数据和一家媒体，试跑一周，在下一份编辑建议里报告产出与成本",
      ],
      decision: "扩充媒体信源：先接入 FDA 官方数据（openFDA）和一家媒体，试跑一周后评估。",
    });
  }
  const pm = e.funnels.find((f) => f.sourceId === "pubmed");
  const ct = e.funnels.find((f) => f.sourceId === "ctgov");
  if (pm && ct && pm.judged + ct.judged > 0) {
    const pmCapHit = pm.dailyCap ? pm.capDays > 0 : false;
    upsertProposal({
      key: "d007:query-scope",
      title: pmCapHit ? `PubMed 每日上限 ${pm.dailyCap} → ${Math.round((pm.dailyCap ?? 40) * 1.5)}，其余查询不变（D-007）` : "PubMed 与 CT.gov 的查询和每日上限维持不变（D-007）",
      detail: [
        `PubMed：判断 ${pm.judged} 条、过门槛 ${pm.passed}、见报 ${pm.used} 条（每见报一条约 ${pm.costPerUsed?.toFixed(2) ?? "—"} 元），达到每日上限 ${pm.capDays}/${e.activeDays} 天`,
        `CT.gov：判断 ${ct.judged} 条、过门槛 ${ct.passed}、见报 ${ct.used} 条（每见报一条约 ${ct.costPerUsed?.toFixed(2) ?? "—"} 元），没有到过上限`,
        `一周模型花费约 ${e.cost.costCny.toFixed(1)} 元，检索成本不是瓶颈；版面不足主要因为媒体源稿少`,
        pmCapHit ? `建议：PubMed 是见报最多、每条最便宜的信源，到上限的那几天可能漏掉好稿，上限提高一半；CT.gov 查询不变` : "建议：维持现状，下周再看",
      ],
      decision: pmCapHit ? `PubMed 每日上限由 ${pm.dailyCap} 提高到 ${Math.round((pm.dailyCap ?? 40) * 1.5)}（config/sources.json），查询与 CT.gov 不变。` : "PubMed 与 CT.gov 的查询和每日上限维持不变。",
    });
  }
  const models = latestModelFindings(day);
  if (models.length && !models[0]!.includes("跳过")) {
    upsertProposal({
      key: "d005:model",
      title: "打分模型继续用 DeepSeek（D-005）",
      detail: [...models, "建议：两者结果接近时继续用 DeepSeek（便宜、已稳定运行）；Kimi 留作备用，DeepSeek 不可用时可在 config/models.json 一行切换"],
      decision: "打分模型继续用 DeepSeek，Kimi 作为备用。",
    });
  }
  upsertProposal({
    key: "d009:auto-threshold",
    title: "门槛是否允许在一个范围内自动调整（D-009）",
    detail: [
      ...thresholdLines().slice(0, 2),
      "建议：暂不开启。评测样本偏神外、不该见报的只有 11 条，按 F1 自动降门槛会把大量单中心小研究放进正文；先用评分标准调整和你的反馈积累样本，两周后再看",
      "回复“同意”= 暂不开启、维持手动；回复“不同意”并写理由 = 你希望开启，Claude 会再给一个带上下限的方案",
    ],
    decision: "门槛暂不自动调整（维持 D-009 的手动方式），两周后用积累的反馈再评估。",
  });
}

export function weeklyBlocks(day: string, extra: { models?: string[] } = {}): StatusBlock[] {
  registerStanding(day);
  const { e } = writeEfficiency(day);
  const blocks: StatusBlock[] = [
    { title: "评测", lines: evalLines(day) },
    { title: "反馈", lines: feedbackLines(day) },
    { title: "信源与检索效率", lines: efficiencyFindings(e) },
    { title: "新术语", lines: termLines(day) },
    { title: "门槛与评分", lines: thresholdLines() },
  ];
  if (extra.models?.length) blocks.push({ title: "模型对比", lines: extra.models });
  return blocks;
}

/** 生成并保存本周编辑建议，返回给邮件用的段落。 */
export function writeWeekly(day: string): { file: string; blocks: StatusBlock[] } {
  const models = latestModelFindings(day);
  const blocks = weeklyBlocks(day, { models });
  const L = [`# 编辑建议｜${day}`, "", "系统只给建议；需要拍板的事在日报邮件的“待你决定”里，回复“同意 P1 / 不同意 P1 理由”即可（D-008）。", ""];
  for (const b of blocks) L.push(`## ${b.title}`, "", ...b.lines.map((l) => `- ${l}`), "");
  L.push("## 待你决定", "", ...allProposals().filter((p) => p.status === "open").flatMap((p) => [`### ${p.id} ${p.title}`, ...p.detail.map((l) => `- ${l}`), ""]));
  L.push(`检索效率全文：daily-feed/internal/efficiency/${day}.md`);
  const file = paths.internalReport("weekly", day);
  writeText(file, L.join("\n") + "\n");
  return { file, blocks };
}

/** 本周最近一次模型对比的结论（读报告的“结论”一节）。 */
function latestModelFindings(day: string): string[] {
  const dir = paths.evalReport("x").replace(/x\.md$/, "");
  if (!existsSync(dir)) return [];
  const f = readdirSync(dir).filter((x) => /-model-\w+\.md$/.test(x) && x >= addDays(day, -6)).sort().at(-1);
  if (!f) return [];
  const text = readFileSync(`${dir}${f}`, "utf8");
  const sec = /## 结论\n\n([\s\S]*?)\n\n/.exec(text)?.[1] ?? (/跳过：(.*)/.exec(text)?.[0] ?? "");
  return sec.split("\n").map((l) => l.replace(/^- /, "").trim()).filter(Boolean);
}
