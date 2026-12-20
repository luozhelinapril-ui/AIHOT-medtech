// W5 模型对比（D-005）：同一批评测样本、同一份评分标准，只把打分换成另一个模型（默认 Kimi），和 DeepSeek 的上一次评测对比。
// 看：当前门槛下的查全与误入、F1、两个模型的分数一致程度、耗时、token。没有配置 Kimi 的密钥就跳过并在报告里注明。
// 只出报告和建议；换模型要 ZL 同意（D-008）。报告：daily-feed/internal/eval/<日期>-model-<预设>.md。
import { existsSync, readFileSync } from "node:fs";
import { loadModels, loadSelection } from "../lib/config.ts";
import { readJson, readJsonl, writeText } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { bjDay } from "../lib/time.ts";
import { todayUsage, type UsageRow } from "../judge/llm.ts";
import { goldCases } from "./gold.ts";
import { GROUP_TEXT, metricsAt, scoreCases, type CaseResult } from "./run.ts";

export interface ModelCompare { day: string; preset: string; skipped?: string; cases: number; baselineDay?: string; results?: CaseResult[]; baseline?: CaseResult[]; seconds?: number; tokens?: { input: number; output: number }; stoppedBy?: string }

export function presetMissing(preset: string): string | null {
  const p = loadModels().presets[preset];
  if (!p) return `config/models.json 里没有 ${preset}`;
  const miss = [p.baseUrlEnv, p.apiKeyEnv, p.modelEnv].filter((k): k is string => !!k && !process.env[k]);
  return miss.length ? `.env 缺少 ${miss.join("、")}` : null;
}

/** 两组分数的平均绝对差与皮尔逊相关。 */
export function agreement(a: CaseResult[], b: CaseResult[]): { n: number; mad: number | null; r: number | null } {
  const bm = new Map(b.map((x) => [x.caseId, x.score]));
  const pairs = a.filter((x) => x.score !== null && bm.get(x.caseId) !== null && bm.get(x.caseId) !== undefined).map((x) => [x.score!, bm.get(x.caseId)!] as const);
  if (pairs.length < 3) return { n: pairs.length, mad: null, r: null };
  const mad = pairs.reduce((s, [x, y]) => s + Math.abs(x - y), 0) / pairs.length;
  const mx = pairs.reduce((s, [x]) => s + x, 0) / pairs.length, my = pairs.reduce((s, [, y]) => s + y, 0) / pairs.length;
  const cov = pairs.reduce((s, [x, y]) => s + (x - mx) * (y - my), 0);
  const vx = pairs.reduce((s, [x]) => s + (x - mx) ** 2, 0), vy = pairs.reduce((s, [, y]) => s + (y - my) ** 2, 0);
  return { n: pairs.length, mad, r: vx && vy ? cov / Math.sqrt(vx * vy) : null };
}

export async function compareModels(opts: { preset?: string; limit?: number; now?: Date; force?: boolean } = {}): Promise<{ report: string; result: ModelCompare }> {
  const preset = opts.preset ?? "kimi";
  const day = bjDay(opts.now ?? new Date());
  const report = paths.evalReport(`${day}-model-${preset}`);
  const missing = presetMissing(preset);
  const all = goldCases();
  if (missing) {
    const result: ModelCompare = { day, preset, skipped: missing, cases: 0 };
    writeText(report, renderModelReport(result) + "\n");
    return { report, result };
  }
  const st = readJson<{ lastReportDay?: string }>(paths.state("eval.json"), {});
  const baseFile = st.lastReportDay ? paths.evalFile(`runs/${st.lastReportDay}.json`) : "";
  if (!baseFile || !existsSync(baseFile)) throw new Error("还没有 DeepSeek 的评测，先运行 npm run eval");
  const baseline = (JSON.parse(readFileSync(baseFile, "utf8")) as { results: CaseResult[] }).results;
  // 取样：按人工判断分层，每类按比例，最多 limit 条（省钱）
  const limit = opts.limit ?? 60;
  const byLabel = new Map<string, typeof all>();
  for (const c of all) byLabel.set(c.label, [...(byLabel.get(c.label) ?? []), c]);
  const cases = [...byLabel.values()].flatMap((cs) => cs.slice(0, Math.max(1, Math.round((cs.length / all.length) * limit))));
  const budget = loadSelection().budget.maxLlmCallsPerDay;
  if (!opts.force && todayUsage(day).calls + cases.length * 2 > budget * 0.5) {
    throw new Error(`模型对比约需 ${cases.length * 2} 次调用，会让今天的用量超过上限 ${budget} 的 50%。换一天再跑，或用 --limit 减少样本（确需立即跑用 --force）`);
  }
  const usageBefore = readJsonl<UsageRow>(paths.dayFile("llm-usage", day)).length;
  const t0 = Date.now();
  const { results, stoppedBy } = await scoreCases(cases, { scorePreset: preset });
  const rows = readJsonl<UsageRow>(paths.dayFile("llm-usage", day)).slice(usageBefore).filter((r) => r.step === "score");
  const result: ModelCompare = {
    day, preset, cases: cases.length, baselineDay: st.lastReportDay!, results, baseline: baseline.filter((b) => cases.some((c) => c.id === b.caseId)),
    seconds: Math.round((Date.now() - t0) / 1000), tokens: { input: rows.reduce((a, r) => a + r.inputTokens, 0), output: rows.reduce((a, r) => a + r.outputTokens, 0) },
    ...(stoppedBy ? { stoppedBy } : {}),
  };
  writeText(report, renderModelReport(result) + "\n");
  return { report, result };
}

const pct = (a: number, b: number) => (b ? `${a}/${b}（${Math.round((a / b) * 100)}%）` : "—");

export function modelFindings(r: ModelCompare): string[] {
  if (r.skipped) return [`模型对比（${r.preset}）跳过：${r.skipped}`];
  const ag = agreement(r.baseline!, r.results!);
  const sel = loadSelection();
  const t1a = metricsAt(r.baseline!.filter((x) => x.group === "T1"), sel.thresholds.T1), t1b = metricsAt(r.results!.filter((x) => x.group === "T1"), sel.thresholds.T1);
  return [
    `${r.preset} 与 DeepSeek 在 ${ag.n} 条样本上：平均分差 ${ag.mad?.toFixed(1) ?? "—"}，相关系数 ${ag.r?.toFixed(2) ?? "—"}`,
    `研究与试验（门槛 ${sel.thresholds.T1}）：值得看的过门槛 DeepSeek ${pct(t1a.posPass, t1a.pos)} / ${r.preset} ${pct(t1b.posPass, t1b.pos)}；误入 ${pct(t1a.negPass, t1a.neg)} / ${pct(t1b.negPass, t1b.neg)}；F1 ${t1a.f1?.toFixed(2) ?? "—"} / ${t1b.f1?.toFixed(2) ?? "—"}`,
    `${r.preset} 打分 ${r.results!.length} 条用时 ${r.seconds} 秒，token ${r.tokens!.input}+${r.tokens!.output}（价格未配置，费用以 Kimi 账单为准）`,
  ];
}

export function renderModelReport(r: ModelCompare): string {
  const L = [`# 模型对比｜${r.day}｜DeepSeek vs ${r.preset}`, ""];
  if (r.skipped) return [...L, `跳过：${r.skipped}。配置好后运行 \`npm run models:compare\`。`].join("\n");
  L.push(`样本 ${r.cases} 条（按人工判断分层抽取），同一份评分标准，只换打分模型；预筛仍用 DeepSeek。DeepSeek 的结果取 ${r.baselineDay} 的评测。`, "");
  if (r.stoppedBy) L.push(`> ⚠️ 没有评完：${r.stoppedBy}`, "");
  L.push("## 结论", "", ...modelFindings(r).map((x) => `- ${x}`), "");
  const sel = loadSelection();
  L.push("## 当前门槛下", "", "| 分组 | 门槛 | 模型 | 值得看的过门槛 | 不该见报的误入 | F1 |", "|---|---:|---|---|---|---:|");
  for (const g of ["T1", "T2"] as const) {
    for (const [name, rs] of [["DeepSeek", r.baseline!], [r.preset, r.results!]] as const) {
      const m = metricsAt(rs.filter((x) => x.group === g), sel.thresholds[g]);
      if (m.pos + m.neg) L.push(`| ${GROUP_TEXT[g]} | ${sel.thresholds[g]} | ${name} | ${pct(m.posPass, m.pos)} | ${pct(m.negPass, m.neg)} | ${m.f1?.toFixed(2) ?? "—"} |`);
    }
  }
  const base = new Map(r.baseline!.map((x) => [x.caseId, x]));
  const diffs = r.results!.map((x) => ({ x, b: base.get(x.caseId) })).filter((p) => p.b && p.b.score !== null && p.x.score !== null).sort((a, b) => Math.abs(b.x.score! - b.b!.score!) - Math.abs(a.x.score! - a.b!.score!)).slice(0, 10);
  L.push("", "## 分歧最大的条目", "", "| 人工判断 | DeepSeek | " + r.preset + " | 标题 |", "|---|---:|---:|---|");
  for (const d of diffs) L.push(`| ${d.x.label} | ${d.b!.score} | ${d.x.score} | [${d.x.title.replace(/\|/g, "/").slice(0, 80)}](${d.x.url}) |`);
  L.push("", `今天的模型调用合计 ${todayUsage(r.day).calls} 次（含这次对比）。`);
  return L.join("\n");
}
