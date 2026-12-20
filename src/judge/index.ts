// 判断流水线：预筛 → 两次独立打分 + 结构化 → （够分或接近的）写中文标题摘要。
// 只判断最近几天采集、仍新鲜、还没判断过的条目；每个信源每天不超过 dailyCap 条，超出的按优先级截断。
// 模型调用失败的条目留在待判断队列，下次再试；预算用完或模型未配置时整轮停止。
import { loadSelection, loadSources, loadTaxonomy, loadWatchlist } from "../lib/config.ts";
import { appendJsonl, readJson, readJsonl, writeJson } from "../lib/jsonl.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjDay, daysBetween } from "../lib/time.ts";
import type { FeedbackEvent, Item, Judgment } from "../lib/types.ts";
import { BudgetExceeded, ModelUnavailable, callJson } from "./llm.ts";
import { loadPrompt, render, type Prompt } from "./prompts.ts";
import { renderMaterial } from "./material.ts";
import { byPriority } from "./priority.ts";
import { knownTerms, recordTerms } from "./terms.ts";
import { shortHash } from "../lib/ids.ts";
import { editionScope, inScope } from "../compose/scope.ts";

const PENDING_DAYS = 3;
const CONCURRENCY = 4;

export type JudgedIndex = Record<string, { day: string; sourceId: string; passed: boolean }>;

const clampScore = (n: unknown) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));

/** 采集最近几天的原始条目（按采集日的文件）。 */
export function readRawItems(today: string, days = PENDING_DAYS): Item[] {
  return daysBetween(addDays(today, -(days - 1)), today).flatMap((d) => readJsonl<Item>(paths.dayFile("raw", d)));
}

export function readJudgments(today: string, days: number): Judgment[] {
  return daysBetween(addDays(today, -(days - 1)), today).flatMap((d) => readJsonl<Judgment>(paths.dayFile("judged", d)));
}

function watchlistText(): string {
  const active = loadWatchlist().terms.filter((t) => t.active);
  if (active.length === 0) return "（暂无）";
  return `ZL 确认收录的关注方向：${active.map((t) => `${t.term}${t.synonyms.length ? `（${t.synonyms.join(" / ")}）` : ""}`).join("；")}。材料与这些方向直接相关时，reson 可以 +1～2；证据要求不变。`;
}

/** 最近的人工判断，作为打分时的参考（P4 反馈的自动使用之一）。 */
export function examplesText(): string {
  const events = readJsonl<FeedbackEvent>(paths.feedback).filter((e) => ["up", "down", "rescore", "missed"].includes(e.action) && e.snapshot?.titleZh);
  const recent = events.slice(-8);
  if (recent.length === 0) return "（暂无）";
  const line = (e: FeedbackEvent) => {
    const t = `「${e.snapshot!.titleZh}」`;
    if (e.action === "rescore") return `- ${t}：系统 ${e.snapshot!.avgScore ?? "?"} 分，ZL 认为应为 ${e.score} 分${e.note ? `（${e.note}）` : ""}`;
    if (e.action === "up") return `- ${t}：ZL 认为值得看${e.note ? `（${e.note}）` : ""}`;
    if (e.action === "down") return `- ${t}：ZL 认为不值得进日报${e.note ? `（${e.note}）` : ""}`;
    return `- ${t}：系统漏掉了，ZL 认为应该入选${e.note ? `（${e.note}）` : ""}`;
  };
  return `以下是读者代表 ZL 最近的判断，用来校准你的品味（不要照搬分数，理解背后的标准）：\n${recent.map(line).join("\n")}`;
}

/**
 * 判断一条。scoreOnly：只做预筛和两次打分（评测用，省掉结构化和写作）；
 * examples：覆盖参考示例（评测时传“（暂无）”，避免反馈条目被自己的示例“泄题”）。
 * scorePrompt：用候选评分标准代替 prompts/score.md（W4b 评测候选方案用；日常判断不传）。
 * scorePreset：打分改用另一个模型预设（W5 模型对比用；预筛仍用日常的模型）。
 */
export async function judgeItem(item: Item, opts: { scoreOnly?: boolean; examples?: string; scorePrompt?: Prompt; scorePreset?: string } = {}): Promise<Judgment> {
  const selection = loadSelection();
  const tax = loadTaxonomy();
  const pre = loadPrompt("prefilter");
  const score = opts.scorePrompt ?? loadPrompt("score");
  const structure = loadPrompt("structure");
  const write = loadPrompt("write");
  const versions: Record<string, string> = { prefilter: pre.version };
  const models: Record<string, string> = {};
  const extra = (item.extra ?? {}) as Record<string, any>;

  const brief = renderMaterial(item, { maxBody: 800 });
  const p = await callJson<{ verdict: string; reason?: string }>("prefilter", [
    { role: "system", content: pre.text },
    { role: "user", content: brief },
  ], { temperature: 0, maxTokens: 200 });
  models.prefilter = p.model;
  const verdict = (["PASS", "BLOCK", "UNKNOWN"].includes(p.data.verdict) ? p.data.verdict : "UNKNOWN") as Judgment["prefilter"]["verdict"];
  const base: Judgment = {
    itemId: item.id, sourceId: item.sourceId, tier: item.tier, judgedAt: new Date().toISOString(),
    prefilter: { verdict, reason: p.data.reason }, passed: false, promptVersions: versions, models,
  };
  if (verdict === "BLOCK") return base;

  const material = renderMaterial(item);
  const examples = opts.examples ?? examplesText();
  const scoreSystem = render(score.text, { watchlist: watchlistText(), examples });
  const structureSystem = render(structure.text, {
    eventTypes: Object.keys(tax.eventTypes).join(" | "),
    specialties: tax.specialties.join("、"),
    technologies: tax.technologies.join("、"),
    regions: tax.regions.join("、"),
    sponsorTypes: tax.sponsorTypes.join("、"),
    knownTerms: knownTerms().join("、") || "（暂无）",
  });
  const scoreCall = (variant: string) => callJson<{ type?: string; score: number; why?: string }>("score", [
    { role: "system", content: scoreSystem },
    { role: "user", content: material },
  ], { temperature: 0.8, maxTokens: 200, variant, ...(opts.scorePreset ? { preset: opts.scorePreset } : {}) });
  const [s1, s2, st] = await Promise.all([
    scoreCall("1"),
    scoreCall("2"),
    opts.scoreOnly ? Promise.resolve(null) : callJson<NonNullable<Judgment["structure"]>>("structure", [
      { role: "system", content: structureSystem },
      { role: "user", content: renderMaterial(item, { withSource: true }) },
    ], { temperature: 0, maxTokens: 900 }),
  ]);
  versions.score = score.version;
  // 参考示例（最近的人工判断）的版本：换了示例，这里就变；“暂无”记为 none（W3：核对反馈是否生效）
  versions.examples = examples === "（暂无）" ? "none" : shortHash(examples, 8);
  models.score = s1.model;
  const scores: [number, number] = [clampScore(s1.data.score), clampScore(s2.data.score)];
  const avgScore = Math.floor((scores[0] + scores[1]) / 2);
  const threshold = selection.thresholds[item.tier];
  if (!st) {
    return { ...base, scores, scoreWhy: [s1.data.why ?? "", s2.data.why ?? ""], scoreType: s1.data.type, avgScore, threshold, passed: avgScore >= threshold };
  }
  versions.structure = structure.version;
  models.structure = st.model;
  const s = st.data;
  const structureOut: NonNullable<Judgment["structure"]> = {
    eventType: tax.eventTypes[s.eventType] ? s.eventType : "research",
    specialties: (s.specialties ?? []).filter((x) => tax.specialties.includes(x)).slice(0, 3),
    technologies: (s.technologies ?? []).filter((x) => tax.technologies.includes(x)).slice(0, 3),
    companies: (s.companies ?? []).slice(0, 5),
    region: s.region ?? null,
    regulatoryStage: s.regulatoryStage ?? null,
    facts: (s.facts ?? []).slice(0, 5),
    terms: (s.terms ?? []).slice(0, 6),
    // 规则能判定的以规则为准；规则判不了（名称像公司但类别不是 INDUSTRY）才用模型的判断
    sponsorType: item.sourceType === "clinical_trial_registry"
      ? (extra.sponsorNeedsModel && s.sponsorType && tax.sponsorTypes.includes(s.sponsorType) ? s.sponsorType : extra.sponsorType ?? null)
      : null,
  };
  const judgment: Judgment = {
    ...base, scores, scoreWhy: [s1.data.why ?? "", s2.data.why ?? ""], scoreType: s1.data.type,
    avgScore, threshold, passed: avgScore >= threshold, structure: structureOut,
  };
  if (avgScore >= selection.writeFloor) {
    const w = await callJson<NonNullable<Judgment["writing"]>>("write", [
      { role: "system", content: render(write.text, { watchlist: watchlistText() }) },
      { role: "user", content: `${material}\n\n已抽取的关键事实（供参考，以原文为准）：\n${structureOut.facts.map((f) => `- ${f}`).join("\n")}` },
    ], { temperature: 0.3, maxTokens: 700 });
    versions.write = write.version;
    models.write = w.model;
    judgment.writing = { titleZh: w.data.titleZh ?? "", summaryZh: w.data.summaryZh ?? "", whyItMatters: w.data.whyItMatters ?? "", flashZh: w.data.flashZh ?? w.data.titleZh ?? "" };
  }
  return judgment;
}

/** 待判断条目：属于下一期（compose/scope.ts）、还没判断过；每个信源每天不超过 dailyCap。 */
export function pendingItems(today: string, index: JudgedIndex, now: Date = new Date()): Item[] {
  const scope = editionScope(now);
  const caps = new Map(loadSources().map((s) => [s.id, s.dailyCap ?? Infinity]));
  const judgedToday = new Map<string, number>();
  for (const v of Object.values(index)) if (v.day === today) judgedToday.set(v.sourceId, (judgedToday.get(v.sourceId) ?? 0) + 1);
  const bySource = new Map<string, Item[]>();
  for (const item of readRawItems(today, 4)) {
    if (!inScope(item, scope) || index[item.id]) continue;
    const list = bySource.get(item.sourceId) ?? [];
    list.push(item);
    bySource.set(item.sourceId, list);
  }
  const out: Item[] = [];
  for (const [sourceId, items] of bySource) {
    const room = (caps.get(sourceId) ?? Infinity) - (judgedToday.get(sourceId) ?? 0);
    out.push(...items.sort(byPriority).slice(0, Math.max(0, room)));
  }
  return out;
}

export async function runJudge(opts: { now?: Date; limit?: number } = {}): Promise<{ judged: Judgment[]; stoppedBy?: string; failures: number; pending: number }> {
  const today = bjDay(opts.now ?? new Date());
  const indexFile = paths.state("judged.json");
  const index = readJson<JudgedIndex>(indexFile, {});
  const queue = pendingItems(today, index, opts.now ?? new Date()).slice(0, opts.limit ?? Infinity);
  if (queue.length === 0) {
    log.info("[judge] 没有待判断的条目");
    return { judged: [], failures: 0, pending: 0 };
  }
  const total = queue.length;
  log.info(`[judge] 待判断 ${total} 条`);
  const judged: Judgment[] = [];
  let stoppedBy: string | undefined;
  let failures = 0;
  const worker = async () => {
    for (let item = queue.shift(); item && !stoppedBy; item = queue.shift()) {
      try {
        const j = await judgeItem(item);
        appendJsonl(paths.dayFile("judged", today), [j]);
        index[item.id] = { day: today, sourceId: item.sourceId, passed: j.passed };
        recordTerms((j.structure?.terms ?? []).map((term) => ({ day: today, term, itemId: item.id, sourceType: item.sourceType })));
        judged.push(j);
        if (judged.length % 10 === 0) writeJson(indexFile, index);
      } catch (err) {
        if (err instanceof BudgetExceeded || err instanceof ModelUnavailable) {
          stoppedBy = (err as Error).message;
        } else {
          failures++;
          log.warn(`[judge] ${item.id} 判断失败，下次重试：${(err as Error).message}`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  writeJson(indexFile, index);
  const passed = judged.filter((j) => j.passed).length;
  const blocked = judged.filter((j) => j.prefilter.verdict === "BLOCK").length;
  log.info(`[judge] 完成 ${judged.length} 条：预筛拦下 ${blocked}，过门槛 ${passed}${failures ? `，失败 ${failures}（下次重试）` : ""}`);
  if (stoppedBy) log.error(`[judge] 提前停止：${stoppedBy}`);
  return { judged, stoppedBy, failures, pending: total - judged.length };
}

/**
 * 指定条目补文案（W10）：给低于写稿门槛、但 ZL 明确要发的条目补中文标题与摘要。
 * 判断记录只增不改：把补好文案的副本作为新记录追加到当天的 judged 文件，后写的生效。
 */
export async function ensureWriting(items: Item[]): Promise<{ written: string[]; failed: Array<{ id: string; error: string }> }> {
  const write = loadPrompt("write");
  const today = bjDay();
  const latest = new Map(readJudgments(today, 7).map((j) => [j.itemId, j]));
  const written: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const item of items) {
    const j = latest.get(item.id);
    if (!j) { failed.push({ id: item.id, error: "没有判断记录" }); continue; }
    if (j.writing?.titleZh) { written.push(item.id); continue; }
    try {
      const w = await callJson<NonNullable<Judgment["writing"]>>("write", [
        { role: "system", content: render(write.text, { watchlist: watchlistText() }) },
        { role: "user", content: `${renderMaterial(item)}\n\n已抽取的关键事实（供参考，以原文为准）：\n${(j.structure?.facts ?? []).map((f) => `- ${f}`).join("\n")}` },
      ], { temperature: 0.3, maxTokens: 700 });
      const updated: Judgment = {
        ...j,
        judgedAt: new Date().toISOString(),
        writing: {
          titleZh: w.data.titleZh ?? "",
          summaryZh: w.data.summaryZh ?? "",
          whyItMatters: w.data.whyItMatters ?? "",
          flashZh: w.data.flashZh ?? w.data.titleZh ?? "",
        },
        promptVersions: { ...j.promptVersions, write: write.version },
        models: { ...j.models, write: w.model },
      };
      appendJsonl(paths.dayFile("judged", today), [updated]);
      written.push(item.id);
      log.info(`[pick] 已补文案 ${item.id}：${updated.writing?.titleZh ?? ""}`);
    } catch (err) {
      failed.push({ id: item.id, error: (err as Error).message });
    }
  }
  return { written, failed };
}
