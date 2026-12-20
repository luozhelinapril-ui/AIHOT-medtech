// W4b 候选评分标准的对比评测：在一个副本（prompts/candidates/*.md）上重评，和正式标准的上一次评测对比。
// 不改正式提示词、不动评测状态（data/state/eval.json）。两部分：
// 1. 评测样本：查全、误入、F1，门槛不变（D-009）；分数变化最大的条目。
// 2. 日常影响：最近几天真实判断过的条目用候选标准重新打分，看每期会多出多少条、多出的是什么。
// 报告：daily-feed/internal/eval/<日期>-<tag>.md；明细：data/eval/runs/<日期>-<tag>.json。
import { existsSync, readFileSync } from "node:fs";
import { loadSelection } from "../lib/config.ts";
import { readJson, readJsonl, writeJson, writeText } from "../lib/jsonl.ts";
import { shortHash } from "../lib/ids.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjClock, bjDay, daysBetween } from "../lib/time.ts";
import type { Item, Judgment } from "../lib/types.ts";
import { examplesText, judgeItem } from "../judge/index.ts";
import type { Prompt } from "../judge/prompts.ts";
import { BudgetExceeded, ModelUnavailable, todayUsage } from "../judge/llm.ts";
import { goldCases } from "./gold.ts";
import { upsertProposal, type Proposal } from "../feedback/proposals.ts";
import { bestThreshold, GROUP_TEXT, metricsAt, scoreCases, sweep, type CaseResult, type Metrics } from "./run.ts";

export interface DailyRescore { itemId: string; sourceId: string; tier: string; title: string; url: string; before: number; after: number | null; threshold: number }

export interface CandidateResult {
  day: string; tag: string; promptFile: string; promptVersion: string; baselineDay: string;
  baseline: CaseResult[]; candidate: CaseResult[]; daily: DailyRescore[]; dailyDays: string[]; stoppedBy?: string;
}

const CONCURRENCY = 4;
const EVAL_BUDGET_SHARE = 0.5;

function baselineRun(): { day: string; results: CaseResult[] } {
  const st = readJson<{ lastReportDay?: string }>(paths.state("eval.json"), {});
  if (!st.lastReportDay) throw new Error("还没有正式标准的评测，先运行 npm run eval");
  const file = paths.evalFile(`runs/${st.lastReportDay}.json`);
  if (!existsSync(file)) throw new Error(`找不到上一次评测的明细：${file}`);
  return { day: st.lastReportDay, results: (JSON.parse(readFileSync(file, "utf8")) as { results: CaseResult[] }).results };
}

/** 最近 days 天真实判断过、没被预筛拦下的条目（每条取最后一次判断）。 */
function recentJudged(today: string, days: number): Array<{ item: Item; j: Judgment }> {
  const span = daysBetween(addDays(today, -(days - 1)), today);
  const items = new Map(span.flatMap((d) => readJsonl<Item>(paths.dayFile("raw", d))).map((i) => [i.id, i]));
  const js = new Map(span.flatMap((d) => readJsonl<Judgment>(paths.dayFile("judged", d))).filter((j) => j.prefilter.verdict !== "BLOCK" && j.avgScore !== undefined).map((j) => [j.itemId, j]));
  return [...js.values()].map((j) => ({ item: items.get(j.itemId)!, j })).filter((x) => x.item);
}

async function rescoreDaily(rows: Array<{ item: Item; j: Judgment }>, prompt: Prompt): Promise<{ out: DailyRescore[]; stoppedBy?: string }> {
  const queue = [...rows];
  const out: DailyRescore[] = [];
  const examples = examplesText();          // 和日常一样带参考示例，结果才可比
  let stoppedBy: string | undefined;
  const worker = async () => {
    for (let r = queue.shift(); r && !stoppedBy; r = queue.shift()) {
      try {
        const j = await judgeItem(r.item, { scoreOnly: true, examples, scorePrompt: prompt });
        out.push({ itemId: r.item.id, sourceId: r.item.sourceId, tier: r.item.tier, title: r.j.writing?.titleZh || r.item.title, url: r.item.url, before: r.j.avgScore!, after: j.prefilter.verdict === "BLOCK" ? null : j.avgScore ?? null, threshold: r.j.threshold ?? loadSelection().thresholds[r.item.tier] });
      } catch (err) {
        if (err instanceof BudgetExceeded || err instanceof ModelUnavailable) stoppedBy = (err as Error).message;
        else log.warn(`[eval] ${r.item.id} 重新打分失败：${(err as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { out, stoppedBy };
}

const pct = (a: number, b: number) => (b ? `${a}/${b}（${Math.round((a / b) * 100)}%）` : "—");
const f = (x: number | null) => (x === null ? "—" : x.toFixed(2));

/** 两组结果在同一门槛下的对比行。 */
function compareRow(name: string, a: Metrics, b: Metrics): string {
  return `| ${name} | ${a.threshold} | ${pct(a.mustPass, a.must)} → ${pct(b.mustPass, b.must)} | ${pct(a.posPass, a.pos)} → ${pct(b.posPass, b.pos)} | ${pct(a.negPass, a.neg)} → ${pct(b.negPass, b.neg)} | ${f(a.f1)} → ${f(b.f1)} |`;
}

export interface CandidateSummary { group: "T1" | "T2"; before: Metrics; after: Metrics; bestBefore: Metrics | null; bestAfter: Metrics | null }

export function summarize(r: Pick<CandidateResult, "baseline" | "candidate">): CandidateSummary[] {
  const sel = loadSelection();
  return (["T1", "T2"] as const).map((g) => {
    const ids = new Set(r.candidate.map((x) => x.caseId));
    const a = r.baseline.filter((x) => x.group === g && ids.has(x.caseId));
    const b = r.candidate.filter((x) => x.group === g);
    return { group: g, before: metricsAt(a, sel.thresholds[g]), after: metricsAt(b, sel.thresholds[g]), bestBefore: bestThreshold(sweep(a.filter((x) => x.label !== "scope_diff"))), bestAfter: bestThreshold(sweep(b.filter((x) => x.label !== "scope_diff"))) };
  });
}

export function dailyImpact(daily: DailyRescore[], days: number) {
  const passBefore = daily.filter((d) => d.before >= d.threshold);
  const passAfter = daily.filter((d) => d.after !== null && d.after >= d.threshold);
  const newly = daily.filter((d) => d.before < d.threshold && d.after !== null && d.after >= d.threshold).sort((a, b) => b.after! - a.after!);
  const dropped = daily.filter((d) => d.before >= d.threshold && (d.after === null || d.after < d.threshold));
  return { total: daily.length, passBefore: passBefore.length, passAfter: passAfter.length, perDayBefore: passBefore.length / days, perDayAfter: passAfter.length / days, newly, dropped };
}

export function renderCandidateReport(r: CandidateResult): string {
  const sel = loadSelection();
  const L: string[] = [];
  L.push(`# 候选评分标准对比｜${r.day}｜${r.tag}`, "");
  L.push(`候选：\`${r.promptFile}\`（版本 ${r.promptVersion}）；对照：正式标准 ${r.baselineDay} 的评测。门槛不变（${Object.entries(sel.thresholds).map(([k, v]) => `${k} ${v}`).join("，")}）。`);
  L.push("正式替换要 ZL 在邮件里同意（D-008）。", "");
  if (r.stoppedBy) L.push(`> ⚠️ 没有评完：${r.stoppedBy}`, "");
  L.push("## 一、评测样本（当前门槛下）", "");
  L.push("| 分组 | 门槛 | 应该见报的过门槛 | 值得看的过门槛 | 不该见报的误入 | F1 |", "|---|---:|---|---|---|---:|");
  const sums = summarize(r);
  for (const s of sums) if (s.before.pos + s.before.neg) L.push(compareRow(GROUP_TEXT[s.group], s.before, s.after));
  L.push("", "F1 最高的门槛（参考，不改门槛）：");
  for (const s of sums) L.push(`- ${GROUP_TEXT[s.group]}：正式标准 ${s.bestBefore ? `${s.bestBefore.threshold}（${f(s.bestBefore.f1)}）` : "样本不足"} → 候选 ${s.bestAfter ? `${s.bestAfter.threshold}（${f(s.bestAfter.f1)}）` : "样本不足"}`);
  L.push("");
  const before = new Map(r.baseline.map((x) => [x.caseId, x]));
  const moves = r.candidate.map((c) => ({ c, b: before.get(c.caseId) })).filter((x) => x.b && x.b.score !== null && x.c.score !== null).map((x) => ({ ...x, d: x.c.score! - x.b!.score! }));
  const avg = moves.length ? moves.reduce((a, x) => a + x.d, 0) / moves.length : 0;
  const avgBy = (labels: string[]) => { const m = moves.filter((x) => labels.includes(x.c.label)); return m.length ? (m.reduce((a, x) => a + x.d, 0) / m.length).toFixed(1) : "—"; };
  L.push(`平均分数变化：${avg >= 0 ? "+" : ""}${avg.toFixed(1)}（值得看 / 应该见报 ${avgBy(["must", "good"])}，不该见报 ${avgBy(["no"])}，范围差异 ${avgBy(["scope_diff"])}）。`, "");
  L.push("### 分数变化最大的条目", "", "| 人工判断 | 正式 → 候选 | 标题 | 候选的理由 |", "|---|---|---|---|");
  for (const x of [...moves].sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 12)) {
    L.push(`| ${x.c.label} | ${x.b!.score} → ${x.c.score} | [${x.c.title.replace(/\|/g, "/").slice(0, 80)}](${x.c.url}) | ${(x.c.scoreWhy ?? "").replace(/\|/g, "/")} |`);
  }
  L.push("");
  const im = dailyImpact(r.daily, r.dailyDays.length);
  L.push(`## 二、日常影响（${r.dailyDays[0]} 至 ${r.dailyDays.at(-1)} 真实判断过的 ${im.total} 条）`, "");
  L.push(`过门槛：正式 ${im.passBefore} 条（每天约 ${im.perDayBefore.toFixed(1)}）→ 候选 ${im.passAfter} 条（每天约 ${im.perDayAfter.toFixed(1)}）。目标是正文 8–12 条。`, "");
  if (im.newly.length) {
    L.push("### 候选标准下新过门槛的", "", "| 正式 → 候选 | 门槛 | 信源 | 标题 |", "|---|---:|---|---|");
    for (const d of im.newly.slice(0, 20)) L.push(`| ${d.before} → ${d.after} | ${d.threshold} | ${d.sourceId} | [${d.title.replace(/\|/g, "/").slice(0, 80)}](${d.url}) |`);
    L.push("");
  }
  if (im.dropped.length) {
    L.push("### 候选标准下掉出门槛的", "", "| 正式 → 候选 | 信源 | 标题 |", "|---|---|---|");
    for (const d of im.dropped) L.push(`| ${d.before} → ${d.after ?? "拦下"} | ${d.sourceId} | [${d.title.replace(/\|/g, "/").slice(0, 80)}](${d.url}) |`);
    L.push("");
  }
  L.push(`生成于 ${bjDay()} ${bjClock()}（北京时间）。`);
  return L.join("\n");
}

export async function runCandidate(opts: { file: string; tag: string; dailyDays?: number; now?: Date; force?: boolean }): Promise<{ report: string; result: CandidateResult }> {
  const now = opts.now ?? new Date();
  const day = bjDay(now);
  const abs = opts.file.startsWith("/") ? opts.file : `${paths.root}${paths.root.endsWith("/") ? "" : "/"}${opts.file}`;
  if (!existsSync(abs)) throw new Error(`候选文件不存在：${opts.file}`);
  const text = readFileSync(abs, "utf8");
  const prompt: Prompt = { name: "score", text, version: shortHash(text, 8) };
  const base = baselineRun();
  const cases = goldCases();
  const dailyRows = recentJudged(day, opts.dailyDays ?? 3);
  // 预算护栏：候选评测最多再用到当天上限的 EVAL_BUDGET_SHARE，给日常判断留足（每条约 2 次打分调用；缓存命中的不花钱，这里按最坏情况估）
  const budget = loadSelection().budget.maxLlmCallsPerDay;
  const need = (cases.length + dailyRows.length) * 2;
  const used = todayUsage(day).calls;
  if (!opts.force && used + need > budget * EVAL_BUDGET_SHARE) {
    throw new Error(`候选评测最多约需 ${need} 次调用，今天已用 ${used} 次，会超过当天上限 ${budget} 的 ${EVAL_BUDGET_SHARE * 100}%。换一天再跑，或减少 --daily-days（确需立即跑用 --force）`);
  }
  const { results, stoppedBy } = await scoreCases(cases, { scorePrompt: prompt });
  const dailyDays = daysBetween(addDays(day, -((opts.dailyDays ?? 3) - 1)), day);
  const d = stoppedBy ? { out: [] } : await rescoreDaily(dailyRows, prompt);
  const result: CandidateResult = { day, tag: opts.tag, promptFile: opts.file, promptVersion: prompt.version, baselineDay: base.day, baseline: base.results, candidate: results, daily: d.out, dailyDays, ...(stoppedBy || d.stoppedBy ? { stoppedBy: stoppedBy ?? d.stoppedBy } : {}) };
  const report = paths.evalReport(`${day}-${opts.tag}`);
  writeText(report, renderCandidateReport(result) + "\n");
  writeJson(paths.evalFile(`runs/${day}-${opts.tag}.json`), { ...result, baseline: undefined });
  log.info(`[eval] 候选 ${opts.tag} 评完：样本 ${results.length} 条、日常 ${d.out.length} 条，报告 ${report}`);
  return { report, result };
}

/**
 * 把候选标准登记为“待你决定”（同一个 tag 只登记一次，重评后更新数字）。
 * 改动说明读同名的 .changes.md（每行一句，不进提示词）。
 */
export function proposeCandidate(r: CandidateResult): Proposal {
  const notesFile = (r.promptFile.startsWith("/") ? r.promptFile : `${paths.root}/${r.promptFile}`).replace(/\.md$/, ".changes.md");
  const changes = existsSync(notesFile) ? readFileSync(notesFile, "utf8").split("\n").map((l) => l.replace(/^[-*]\s*/, "").trim()).filter(Boolean) : [];
  const s = Object.fromEntries(summarize(r).map((x) => [x.group, x]));
  const im = dailyImpact(r.daily, r.dailyDays.length);
  const line = (g: "T1" | "T2", name: string) => {
    const x = s[g]!;
    return `${name}（门槛 ${x.before.threshold} 不变）：值得看的过门槛 ${Math.round((x.before.posPass / Math.max(1, x.before.pos)) * 100)}% → ${Math.round((x.after.posPass / Math.max(1, x.after.pos)) * 100)}%，加星的 ${x.before.mustPass}/${x.before.must} → ${x.after.mustPass}/${x.after.must}，误入 ${x.before.negPass}/${x.before.neg} → ${x.after.negPass}/${x.after.neg}，F1 ${f(x.before.f1)} → ${f(x.after.f1)}`;
  };
  return upsertProposal({
    key: `score-prompt:${r.tag}`,
    title: "调整评分标准：不再一律压低学术、单中心的新技术研究（门槛不变）",
    detail: [
      ...changes,
      line("T1", "研究与试验"),
      line("T2", "媒体"),
      `日常（最近 ${r.dailyDays.length} 天真实条目）：每天过门槛约 ${im.perDayBefore.toFixed(1)} → ${im.perDayAfter.toFixed(1)} 条；新过门槛 ${im.newly.length} 条，掉出 ${im.dropped.length} 条`,
      `对比报告：daily-feed/internal/eval/${r.day}-${r.tag}.md`,
    ],
    apply: { kind: "replace_file", from: r.promptFile, to: "prompts/score.md" },
    decision: `采用候选评分标准 ${r.promptFile}（版本 ${r.promptVersion}）替换 prompts/score.md；门槛不变（D-009）。依据：${r.day} 对比评测（${line("T1", "研究与试验")}）。`,
  });
}
