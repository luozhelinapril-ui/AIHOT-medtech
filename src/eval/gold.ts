// W4 评测样本：人工判断过的条目，用来量“判断”这一层准不准。
//
// 两个来源：
// 1. Tech Radar 的历史人工审核（一次性导入，data/eval/gold-techradar.jsonl，进 git）
//    starred 或“确认 + 战略价值高” → must（应该见报）；确认 → good（值得看）；
//    以“器械相关性弱 / 分量不够”拒绝 → no（不该见报）；
//    以“不属于神外”拒绝 → scope_diff（Tech Radar 只看神外，我们看全部外科器械，不计入指标，单独列出）；
//    待审、搁置的不导入；由 Tech Radar 的 AI 评审自动落定的（aiVerdict.applied）也不导入——那是模型的判断，不是人的。
// 2. ZL 的反馈（data/feedback/judgments.jsonl，每次评测时现读，不另存）
//    👍 → good；👎 → no；“漏了” → must；改分 → 按改后的分数与门槛的关系归类，并记下目标分。
import { existsSync, readFileSync } from "node:fs";
import { readJsonl, writeJsonl } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { loadSelection } from "../lib/config.ts";
import type { FeedbackEvent } from "../lib/types.ts";

export type GoldLabel = "must" | "good" | "no" | "scope_diff";

export interface GoldCase {
  id: string;                       // tr:<Tech Radar signal id> | fb:<反馈 eventId>
  origin: "techradar" | "feedback";
  label: GoldLabel;
  why: string;                      // 人工判断的出处，给人看
  ref: {
    url: string;
    title: string;
    summary?: string;
    pmid?: string;
    nct?: string;
    itemId?: string;                // 反馈条目：本项目里的原始条目 ID
    sourceHint?: string;            // 原信源的名字或 ID
    publishedAt?: string;
  };
  targetScore?: number;             // 改分反馈：ZL 给的分数
}

export const LABEL_TEXT: Record<GoldLabel, string> = { must: "应该见报", good: "值得看", no: "不该见报", scope_diff: "范围差异" };

const NEGATIVE_REASONS = new Set(["weak_device_relevance", "low_materiality"]);

interface Signal {
  id: string; sourceId: string; title: string; url: string; publishedAt?: string; rawSummary?: string;
  resourceMetadata?: { pmid?: string; publisher?: string };
  reviewStatus: string; reviewReason?: string | null; reviewNote?: string | null;
  strategicValue?: string | null; starred?: boolean;
  aiVerdict?: { applied?: boolean } | null;
}

/** Tech Radar 的 signals.json → 评测样本。纯函数。 */
export function casesFromTechRadar(signals: Signal[]): GoldCase[] {
  const out: GoldCase[] = [];
  for (const s of signals) {
    if (s.aiVerdict?.applied) continue;
    let label: GoldLabel | null = null;
    let why = "";
    if (s.reviewStatus === "confirmed" && (s.starred || s.strategicValue === "high")) {
      label = "must"; why = s.starred ? "Tech Radar：确认并加星" : "Tech Radar：确认，战略价值高";
    } else if (s.reviewStatus === "confirmed") {
      label = "good"; why = `Tech Radar：确认${s.strategicValue ? `，战略价值${({ medium: "中", low: "低" } as Record<string, string>)[s.strategicValue] ?? s.strategicValue}` : ""}`;
    } else if (s.reviewStatus === "rejected" && NEGATIVE_REASONS.has(s.reviewReason ?? "")) {
      label = "no"; why = `Tech Radar：拒绝（${s.reviewReason === "low_materiality" ? "分量不够" : "器械相关性弱"}）`;
    } else if (s.reviewStatus === "rejected" && s.reviewReason === "off_domain") {
      label = "scope_diff"; why = "Tech Radar：拒绝（不属于神外）";
    }
    if (!label) continue;
    const nct = /NCT\d{8}/.exec(s.url)?.[0];
    const pmid = s.resourceMetadata?.pmid ?? /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/.exec(s.url)?.[1];
    out.push({
      id: `tr:${s.id}`, origin: "techradar", label,
      why: why + (s.reviewNote ? `；${s.reviewNote.slice(0, 80)}` : ""),
      ref: {
        url: s.url, title: s.title, ...(s.rawSummary ? { summary: s.rawSummary } : {}),
        ...(pmid ? { pmid } : {}), ...(nct ? { nct } : {}),
        sourceHint: s.resourceMetadata?.publisher ?? s.sourceId, ...(s.publishedAt ? { publishedAt: s.publishedAt } : {}),
      },
    });
  }
  return out;
}

export function importTechRadar(signalsFile: string): GoldCase[] {
  if (!existsSync(signalsFile)) throw new Error(`找不到 ${signalsFile}`);
  const cases = casesFromTechRadar(JSON.parse(readFileSync(signalsFile, "utf8")) as Signal[]);
  writeJsonl(paths.evalFile("gold-techradar.jsonl"), cases);
  return cases;
}

/** ZL 的反馈 → 评测样本。同一条目多次反馈时以最后一次为准。 */
export function casesFromFeedback(events: FeedbackEvent[] = readJsonl<FeedbackEvent>(paths.feedback)): GoldCase[] {
  const sel = loadSelection();
  const byKey = new Map<string, GoldCase>();
  for (const e of events) {
    if (!["up", "down", "rescore", "missed"].includes(e.action)) continue;
    const key = e.itemId ?? e.url;
    if (!key) continue;
    const title = e.snapshot?.titleZh ?? e.url ?? e.itemId!;
    const note = e.note ? `（${e.note}）` : "";
    let label: GoldLabel;
    let why: string;
    if (e.action === "up") { label = "good"; why = `ZL 👍${note}`; }
    else if (e.action === "down") { label = "no"; why = `ZL 👎${note}`; }
    else if (e.action === "missed") { label = "must"; why = `ZL：漏了${note}`; }
    else {
      // 改分：高于媒体门槛算 must，高于写作线算 good，否则 no
      const s = e.score ?? 0;
      label = s >= sel.thresholds.T2 ? "must" : s >= sel.writeFloor ? "good" : "no";
      why = `ZL 改分为 ${s}${note}`;
    }
    byKey.set(key, {
      id: `fb:${e.eventId}`, origin: "feedback", label, why,
      ref: { url: e.url ?? "", title, ...(e.itemId ? { itemId: e.itemId } : {}) },
      ...(e.action === "rescore" && e.score !== undefined ? { targetScore: e.score } : {}),
    });
  }
  return [...byKey.values()];
}

/** 全部评测样本：Tech Radar 导入的 + 反馈。 */
export function goldCases(): GoldCase[] {
  return [...readJsonl<GoldCase>(paths.evalFile("gold-techradar.jsonl")), ...casesFromFeedback()];
}
