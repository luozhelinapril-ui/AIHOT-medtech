// 空刊日的候选清单（W11）：这一期没有任何条目过门槛时，把窗口内已评分的前 N 条发给 ZL，
// 由 ZL 点名出刊（配合 compose --only，D-026/D-027）。
// 只用已有数据（raw + judgments + 中文事实），不调模型。
import { loadSelection } from "../lib/config.ts";
import { readJudgments, readRawItems } from "../judge/index.ts";
import { editionScope, inScope } from "../compose/scope.ts";
import type { Item, Judgment } from "../lib/types.ts";

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** 一条候选的中文概要：优先用判断阶段抽取的中文事实，没有就退回原文标题。 */
function gist(item: Item, j: Judgment): string {
  const facts = (j.structure?.facts ?? []).map((f) => f.trim()).filter(Boolean);
  if (facts.length === 0) return clip(item.title, 88);
  let out = "";
  for (const f of facts) {
    if (out.length >= 40) break;
    out = out ? `${out}；${f}` : f;
  }
  return clip(out, 88);
}

/**
 * 本期窗口内已评分条目的前 N 条（按分数降序）。
 * 用 editionScope(now, day)：范围按“今天这期的上一期”算，即使今天这期已经（空刊）出过也照样成立。
 */
export function buildShortlist(day: string, n = 12): string {
  const sel = loadSelection();
  const scope = editionScope(new Date(), day);
  const judgments = new Map(readJudgments(day, 7).map((j) => [j.itemId, j]));
  const rows: Array<{ item: Item; j: Judgment; score: number }> = [];
  for (const item of readRawItems(day, 5)) {
    if (!inScope(item, scope)) continue;
    const j = judgments.get(item.id);
    if (!j || j.avgScore == null) continue;
    rows.push({ item, j, score: j.avgScore });
  }
  rows.sort((a, b) => b.score - a.score);
  const top = rows.slice(0, n);

  const head = `今天这期没有条目过门槛（门槛 ${sel.thresholds.T1} 分，本窗口共 ${rows.length} 条已评分）。按分数排前 ${top.length} 条，回复编号（如“2、5、8”）我就按你选的出刊并放草稿：`;
  if (top.length === 0) return `${head}\n（窗口内没有已评分的条目）`;
  const lines = top.map(({ item, j, score }, i) => {
    const date = (item.publishedAt ?? item.collectedAt).slice(5, 10).replace("-", "-");
    return `${i + 1}. ${score} 分｜${gist(item, j)}（${item.sourceName} ${date}）\n   ${item.id}`;
  });
  return [head, ...lines].join("\n");
}
