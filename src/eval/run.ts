// W4 评测：用人工判断过的样本（eval/gold.ts）量“判断”这一层，并扫描门槛。
//
// 三步：
// 1. 取材料：评测样本要用和日常一样的材料打分。PubMed 按 PMID 取摘要，CT.gov 按 NCT 号取登记信息，
//    反馈条目直接用本项目的原始条目；取不到的退回“标题 + 摘要”，并在报告里标明。结果缓存在 data/eval/items.jsonl。
// 2. 打分：只做预筛和两次打分（不结构化、不写作），不带参考示例（避免反馈条目被自己的示例泄题）。
//    模型调用有缓存：提示词不变时重跑不花钱；提示词一改，就是对新提示词的评测。
// 3. 指标：按门槛分组（研究与试验 T1 / 媒体 T2），算当前门槛下的查全、误入，并从 40 到 90 扫描门槛。
//    报告写到 daily-feed/internal/eval/<日期>.md，明细写到 data/eval/runs/<日期>.json。
//    报告里的门槛建议只是建议：改门槛要 ZL 确认（D-008、D-009）。
import { readJson, readJsonl, appendJsonl, writeJson, writeText } from "../lib/jsonl.ts";
import { loadSelection, loadSources } from "../lib/config.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { shortHash } from "../lib/ids.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjDay, bjClock, daysBetween } from "../lib/time.ts";
import { normalizeUrl } from "../lib/url.ts";
import type { Item, Judgment, Tier } from "../lib/types.ts";
import { parseEfetch } from "../collect/pubmed.ts";
import { diffStudies } from "../collect/ctgov.ts";
import { toItem } from "../collect/index.ts";
import { judgeItem } from "../judge/index.ts";
import { loadPrompt, type Prompt } from "../judge/prompts.ts";
import { BudgetExceeded, ModelUnavailable } from "../judge/llm.ts";
import { goldCases, LABEL_TEXT, type GoldCase, type GoldLabel } from "./gold.ts";

export type Fidelity = "full" | "title_summary";
export interface EvalItem { caseId: string; fidelity: Fidelity; item: Item }
export interface CaseResult {
  caseId: string; label: GoldLabel; origin: GoldCase["origin"]; group: Group; fidelity: Fidelity;
  title: string; url: string; why: string; verdict: string; score: number | null; scores?: [number, number]; scoreWhy?: string; targetScore?: number;
}
type Group = "T1" | "T2";
export const GROUP_TEXT: Record<Group, string> = { T1: "研究与试验（PubMed、CT.gov）", T2: "媒体" };

const RAW_LOOKBACK_DAYS = 60;
const CONCURRENCY = 4;

// ---------- 1. 取材料 ----------

function sourceById(id: string) {
  const s = loadSources().find((x) => x.id === id);
  if (!s) throw new Error(`config/sources.json 里没有 ${id}`);
  return s;
}

function fallbackItem(c: GoldCase, now: Date): Item {
  const canonicalUrl = normalizeUrl(c.ref.url) ?? c.ref.url;
  return {
    id: `eval:${shortHash(canonicalUrl)}`, sourceId: "eval", sourceName: c.ref.sourceHint ?? "评测样本",
    sourceType: c.ref.pmid ? "academic" : c.ref.nct ? "clinical_trial_registry" : "industry_media",
    tier: c.ref.pmid || c.ref.nct ? "T1" : "T2",
    url: c.ref.url, canonicalUrl, ids: { ...(c.ref.pmid ? { pmid: c.ref.pmid } : {}), ...(c.ref.nct ? { nct: c.ref.nct } : {}) },
    title: c.ref.title, ...(c.ref.summary ? { summary: c.ref.summary } : {}),
    publishedAt: c.ref.publishedAt ? new Date(c.ref.publishedAt).toISOString() : null, dateOnly: true,
    collectedAt: now.toISOString(), freshness: "fresh",
  };
}

function rawItemsById(today: string): Map<string, Item> {
  const days = daysBetween(addDays(today, -(RAW_LOOKBACK_DAYS - 1)), today);
  return new Map(days.flatMap((d) => readJsonl<Item>(paths.dayFile("raw", d))).map((i) => [i.id, i]));
}

/** 为还没有材料的样本取材料。返回新取到的条数。网络失败的样本退回“标题 + 摘要”。 */
export async function materialize(cases: GoldCase[], now = new Date()): Promise<number> {
  const file = paths.evalFile("items.jsonl");
  const have = new Set(readJsonl<EvalItem>(file).map((e) => e.caseId));
  const todo = cases.filter((c) => !have.has(c.id));
  if (todo.length === 0) return 0;
  const out: EvalItem[] = [];
  const raw = rawItemsById(bjDay(now));

  // 反馈条目：用本项目当时采到的原始条目
  for (const c of todo.filter((c) => c.origin === "feedback")) {
    const item = c.ref.itemId ? raw.get(c.ref.itemId) : [...raw.values()].find((i) => i.canonicalUrl === (normalizeUrl(c.ref.url) ?? c.ref.url));
    if (item) out.push({ caseId: c.id, fidelity: "full", item });
  }

  // PubMed：每批 100 个 PMID 一次 efetch
  const pm = todo.filter((c) => c.origin === "techradar" && c.ref.pmid);
  const pubmed = sourceById("pubmed");
  for (let i = 0; i < pm.length; i += 100) {
    const batch = pm.slice(i, i + 100);
    try {
      const { text } = await fetchText(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&tool=aihot-medtech&id=${batch.map((c) => c.ref.pmid).join(",")}`, { accept: "application/xml", minIntervalMs: 400 });
      const byPmid = new Map(parseEfetch(text).map((cand) => [cand.ids?.pmid, cand]));
      for (const c of batch) {
        const cand = byPmid.get(c.ref.pmid);
        if (cand) out.push({ caseId: c.id, fidelity: "full", item: toItem(cand, pubmed, now) });
      }
    } catch (err) {
      log.warn(`[eval] PubMed 取材料失败：${(err as Error).message}`);
    }
  }

  // CT.gov：逐个取登记信息，按“新注册”生成条目（与日常的材料格式一致）
  const ctgov = sourceById("ctgov");
  for (const c of todo.filter((c) => c.origin === "techradar" && c.ref.nct && !c.ref.pmid)) {
    try {
      const study = await fetchJson<{ protocolSection?: unknown; hasResults?: boolean }>(`https://clinicaltrials.gov/api/v2/studies/${c.ref.nct}?format=json`, { timeoutMs: 30_000 });
      const cand = diffStudies([study], {}, "0000-00-00").candidates[0];
      if (cand) out.push({ caseId: c.id, fidelity: "full", item: toItem(cand, ctgov, now) });
    } catch (err) {
      log.warn(`[eval] CT.gov ${c.ref.nct} 取材料失败：${(err as Error).message}`);
    }
  }

  // 其余（媒体、FDA、取材料失败的）：标题 + 摘要
  const done = new Set(out.map((e) => e.caseId));
  for (const c of todo) {
    if (done.has(c.id)) continue;
    if (c.origin === "feedback" && c.ref.itemId) continue;   // 原始条目找不到（超过回看天数）：不评
    out.push({ caseId: c.id, fidelity: "title_summary", item: fallbackItem(c, now) });
  }
  appendJsonl(file, out);
  return out.length;
}

// ---------- 2. 打分 ----------

const groupOf = (tier: Tier): Group => (tier === "T2" ? "T2" : "T1");

/** 给所有有材料的样本打分。deadlineMs：到点就不再开始新的样本（tick 里用，避免一轮跑太久）。 */
export async function scoreCases(cases: GoldCase[], opts: { deadlineMs?: number; scorePrompt?: Prompt; scorePreset?: string } = {}): Promise<{ results: CaseResult[]; missing: number; stoppedBy?: string }> {
  const items = new Map(readJsonl<EvalItem>(paths.evalFile("items.jsonl")).map((e) => [e.caseId, e]));
  const queue = cases.filter((c) => items.has(c.id));
  const results: CaseResult[] = [];
  let stoppedBy: string | undefined;
  const worker = async () => {
    for (let c = queue.shift(); c && !stoppedBy; c = queue.shift()) {
      if (opts.deadlineMs && Date.now() > opts.deadlineMs) { stoppedBy = "本轮时间到，下一轮继续"; break; }
      const e = items.get(c.id)!;
      try {
        const j: Judgment = await judgeItem(e.item, { scoreOnly: true, examples: "（暂无）", ...(opts.scorePrompt ? { scorePrompt: opts.scorePrompt } : {}), ...(opts.scorePreset ? { scorePreset: opts.scorePreset } : {}) });
        results.push({
          caseId: c.id, label: c.label, origin: c.origin, group: groupOf(e.item.tier), fidelity: e.fidelity,
          title: c.ref.title, url: c.ref.url, why: c.why, verdict: j.prefilter.verdict,
          score: j.prefilter.verdict === "BLOCK" ? null : j.avgScore ?? null,
          ...(j.scores ? { scores: j.scores } : {}),
          scoreWhy: j.prefilter.verdict === "BLOCK" ? `预筛拦下：${j.prefilter.reason ?? ""}` : j.scoreWhy?.[0],
          ...(c.targetScore !== undefined ? { targetScore: c.targetScore } : {}),
        });
      } catch (err) {
        if (err instanceof BudgetExceeded || err instanceof ModelUnavailable) stoppedBy = (err as Error).message;
        else log.warn(`[eval] ${c.id} 打分失败：${(err as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { results, missing: cases.filter((c) => !items.has(c.id)).length, stoppedBy };
}

// ---------- 3. 指标 ----------

export interface Metrics {
  threshold: number;
  mustPass: number; must: number;        // 应该见报的，过门槛几条
  posPass: number; pos: number;          // 应该见报 + 值得看，过门槛几条
  negPass: number; neg: number;          // 不该见报的，过门槛几条（误入）
  precision: number | null;              // 过门槛的里，人工认为值得看的比例
  f1: number | null;                     // 以“值得看”为正例
}

const passes = (r: CaseResult, t: number) => r.score !== null && r.score >= t;

export function metricsAt(results: CaseResult[], t: number): Metrics {
  const labeled = results.filter((r) => r.label !== "scope_diff");
  const must = labeled.filter((r) => r.label === "must");
  const pos = labeled.filter((r) => r.label === "must" || r.label === "good");
  const neg = labeled.filter((r) => r.label === "no");
  const posPass = pos.filter((r) => passes(r, t)).length;
  const negPass = neg.filter((r) => passes(r, t)).length;
  const precision = posPass + negPass ? posPass / (posPass + negPass) : null;
  const recall = pos.length ? posPass / pos.length : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return { threshold: t, mustPass: must.filter((r) => passes(r, t)).length, must: must.length, posPass, pos: pos.length, negPass, neg: neg.length, precision, f1 };
}

export function sweep(results: CaseResult[], from = 40, to = 90, stepBy = 2): Metrics[] {
  const out: Metrics[] = [];
  for (let t = from; t <= to; t += stepBy) out.push(metricsAt(results, t));
  return out;
}

/** F1 最高的门槛（并列取较高的那个，宁缺毋滥）。负例太少时不给建议。 */
export function bestThreshold(rows: Metrics[]): Metrics | null {
  const ok = rows.filter((r) => r.f1 !== null && r.neg >= 5 && r.pos >= 5);
  if (ok.length === 0) return null;
  return ok.reduce((a, b) => (b.f1! >= a.f1! ? b : a));
}

// ---------- 报告 ----------

const pct = (a: number, b: number) => (b ? `${a}/${b}（${Math.round((a / b) * 100)}%）` : "—");

export function renderReport(day: string, results: CaseResult[], info: { cases: number; missing: number; stoppedBy?: string; generatedAt: string }): string {
  const sel = loadSelection();
  const L: string[] = [];
  L.push(`# 评测报告｜${day}`, "");
  L.push(`生成于 ${day} ${bjClock(new Date(info.generatedAt))}（北京时间）。用人工判断过的样本检查“判断”这一层：该见报的有没有过门槛，不该见报的有没有混进来。`);
  L.push("门槛建议只是建议，改不改由 ZL 决定（D-008、D-009）。", "");
  if (info.stoppedBy) L.push(`> ⚠️ 本次没有评完：${info.stoppedBy}`, "");

  L.push("## 一、样本", "");
  const count = (f: (r: CaseResult) => boolean) => results.filter(f).length;
  L.push(`共 ${info.cases} 条样本，评了 ${results.length} 条${info.missing ? `（${info.missing} 条取不到材料）` : ""}。`, "");
  L.push("| 来源 | 应该见报 | 值得看 | 不该见报 | 范围差异 | 只有标题和摘要 |", "|---|---:|---:|---:|---:|---:|");
  for (const origin of ["techradar", "feedback"] as const) {
    const rs = results.filter((r) => r.origin === origin);
    if (!rs.length) continue;
    const n = (l: GoldLabel) => rs.filter((r) => r.label === l).length;
    L.push(`| ${origin === "techradar" ? "Tech Radar 历史审核" : "ZL 的反馈"} | ${n("must")} | ${n("good")} | ${n("no")} | ${n("scope_diff")} | ${rs.filter((r) => r.fidelity === "title_summary").length} |`);
  }
  L.push("", "说明：Tech Radar 只看神经外科，它的“确认”是“与神外雷达相关”，不完全等于“值得进日报”；因“不属于神外”被拒的条目在这里算“范围差异”，不计入指标。", "");

  L.push("## 二、当前门槛下", "");
  L.push("| 分组 | 门槛 | 应该见报的过门槛 | 值得看的过门槛 | 达到写作线（可作快讯/补位） | 不该见报的误入 | 过门槛里值得看的比例 |", "|---|---:|---|---|---|---|---|");
  for (const g of ["T1", "T2"] as const) {
    const rs = results.filter((r) => r.group === g);
    if (!rs.length) continue;
    const t = sel.thresholds[g];
    const m = metricsAt(rs, t);
    const w = metricsAt(rs, sel.writeFloor);
    L.push(`| ${GROUP_TEXT[g]} | ${t} | ${pct(m.mustPass, m.must)} | ${pct(m.posPass, m.pos)} | ${pct(w.posPass, w.pos)} | ${pct(m.negPass, m.neg)} | ${m.precision === null ? "—" : `${Math.round(m.precision * 100)}%`} |`);
  }
  L.push("");

  L.push("## 三、门槛扫描", "");
  for (const g of ["T1", "T2"] as const) {
    const rs = results.filter((r) => r.group === g && r.label !== "scope_diff");
    if (!rs.length) continue;
    const rows = sweep(rs);
    const best = bestThreshold(rows);
    L.push(`### ${GROUP_TEXT[g]}（当前门槛 ${sel.thresholds[g]}）`, "");
    L.push("| 门槛 | 应该见报的过门槛 | 值得看的过门槛 | 不该见报的误入 | 精确率 | F1 |", "|---:|---|---|---|---:|---:|");
    for (const m of rows.filter((r) => r.threshold % 4 === 0 || r.threshold === sel.thresholds[g] || r.threshold === best?.threshold)) {
      const mark = m.threshold === sel.thresholds[g] ? " ← 当前" : m.threshold === best?.threshold ? " ← F1 最高" : "";
      L.push(`| ${m.threshold}${mark} | ${pct(m.mustPass, m.must)} | ${pct(m.posPass, m.pos)} | ${pct(m.negPass, m.neg)} | ${m.precision === null ? "—" : `${Math.round(m.precision * 100)}%`} | ${m.f1 === null ? "—" : m.f1.toFixed(2)} |`);
    }
    L.push("");
    if (!best) L.push(`建议：样本不够（正例或负例少于 5 条），先不调整。`, "");
    else if (best.threshold === sel.thresholds[g]) L.push(`建议：当前门槛就是 F1 最高的位置，不需要调整。`, "");
    else L.push(`建议（供参考）：按这批样本，门槛 ${best.threshold} 的 F1 最高（${best.f1!.toFixed(2)}）。样本有偏（见第一节），改不改请 ZL 定。`, "");
  }

  const listRows = (rs: CaseResult[]) => {
    L.push("| 人工判断 | 分数 | 分组 | 标题 | 人工理由 | 模型理由 |", "|---|---:|---|---|---|---|");
    for (const r of rs) L.push(`| ${LABEL_TEXT[r.label]} | ${r.score ?? "拦下"}${r.scores ? `（${r.scores.join("/")}）` : ""} | ${r.group} | [${r.title.replace(/\|/g, "/").slice(0, 90)}](${r.url}) | ${r.why.replace(/\|/g, "/")} | ${(r.scoreWhy ?? "").replace(/\|/g, "/")} |`);
    L.push("");
  };
  L.push("## 四、分歧最大的条目", "");
  const missed = results.filter((r) => (r.label === "must" || r.label === "good") && (r.score === null || r.score < sel.writeFloor))
    .sort((a, b) => (a.label === b.label ? (a.score ?? -1) - (b.score ?? -1) : a.label === "must" ? -1 : 1)).slice(0, 15);
  const wrongIn = results.filter((r) => r.label === "no" && r.score !== null && r.score >= sel.thresholds[r.group]).sort((a, b) => b.score! - a.score!);
  L.push(`### 人工认为值得看，模型连写作线（${sel.writeFloor}）都没给到（最多 15 条）`, "");
  if (missed.length) listRows(missed); else L.push("没有。", "");
  L.push("### 人工认为不该见报，模型给过了门槛", "");
  if (wrongIn.length) listRows(wrongIn); else L.push("没有。", "");
  const target = results.filter((r) => r.targetScore !== undefined);
  if (target.length) {
    L.push("### ZL 改过分的条目：现在的模型分 vs ZL 的分", "");
    L.push("| ZL 的分 | 现在的模型分 | 标题 |", "|---:|---:|---|");
    for (const r of target) L.push(`| ${r.targetScore} | ${r.score ?? "拦下"} | [${r.title.slice(0, 90)}](${r.url}) |`);
    L.push("");
  }
  const scopeDiff = results.filter((r) => r.label === "scope_diff");
  if (scopeDiff.length) {
    L.push("## 五、范围差异：Tech Radar 因“不属于神外”拒绝的条目", "");
    L.push("我们覆盖全部外科器械，这些条目多数应该拿到较高的分数。", "");
    listRows(scopeDiff.sort((a, b) => (b.score ?? -1) - (a.score ?? -1)));
  }
  return L.join("\n");
}

// ---------- 入口 ----------

export interface EvalState { lastReportDay?: string; lastGoldHash?: string; lastPromptHash?: string }

function promptHash(): string {
  // 评测只用预筛和打分；它们的提示词、门槛或写作线一变，就值得重评
  const sel = loadSelection();
  return shortHash(JSON.stringify([loadPrompt("prefilter").version, loadPrompt("score").version, sel.thresholds, sel.writeFloor]), 10);
}

const goldHash = (cases: GoldCase[]) => shortHash(JSON.stringify(cases.map((c) => [c.id, c.label, c.targetScore])), 10);

/** 样本或提示词变了、或距上次评测满 7 天，就该评测了。 */
export function evalDue(today: string): boolean {
  const cases = goldCases();
  if (cases.length === 0) return false;
  const st = readJson<EvalState>(paths.state("eval.json"), {});
  if (!st.lastReportDay) return true;
  if (st.lastGoldHash !== goldHash(cases)) return true;
  if (st.lastPromptHash !== promptHash()) return true;
  return daysBetween(st.lastReportDay, today).length - 1 >= 7;
}

export async function runEval(opts: { now?: Date; deadlineMs?: number } = {}): Promise<{ cases: number; scored: number; complete: boolean; report?: string; stoppedBy?: string }> {
  const now = opts.now ?? new Date();
  const day = bjDay(now);
  const cases = goldCases();
  if (cases.length === 0) {
    log.info("[eval] 还没有评测样本（先运行 npm run eval -- --import <Tech Radar 的 signals.json>，或等 ZL 的反馈）");
    return { cases: 0, scored: 0, complete: true };
  }
  const fetched = await materialize(cases, now);
  if (fetched) log.info(`[eval] 新取材料 ${fetched} 条`);
  const { results, missing, stoppedBy } = await scoreCases(cases, opts);
  const complete = !stoppedBy;
  if (!complete) {
    log.info(`[eval] 评了 ${results.length}/${cases.length} 条，未完成：${stoppedBy}`);
    return { cases: cases.length, scored: results.length, complete, stoppedBy };
  }
  const generatedAt = new Date().toISOString();
  const report = paths.evalReport(day);
  writeText(report, renderReport(day, results, { cases: cases.length, missing, generatedAt }) + "\n");
  const sel = loadSelection();
  writeJson(paths.evalFile(`runs/${day}.json`), {
    day, generatedAt, thresholds: sel.thresholds, writeFloor: sel.writeFloor,
    current: Object.fromEntries((["T1", "T2"] as const).map((g) => [g, metricsAt(results.filter((r) => r.group === g), sel.thresholds[g])])),
    results,
  });
  writeJson(paths.state("eval.json"), {
    lastReportDay: day,
    lastGoldHash: goldHash(cases),
    lastPromptHash: promptHash(),
  } satisfies EvalState);
  log.info(`[eval] 评测完成：${results.length} 条，报告 ${report}`);
  return { cases: cases.length, scored: results.length, complete, report };
}
