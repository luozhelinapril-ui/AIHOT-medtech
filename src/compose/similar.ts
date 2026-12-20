// 同一事件识别：先用规则（标识符、标题相似），只有拿不准的才问模型。
import type { Item, Judgment } from "../lib/types.ts";

const STOP = new Set("the a an and or of for in on to with by from at as is are was were be its it this that new first study trial device devices medical surgery surgical patients using use based after versus vs into via".split(" "));

export function titleTokens(text: string): Set<string> {
  const latin = (text.toLowerCase().match(/[a-z0-9][a-z0-9\-]{2,}/g) ?? []).filter((w) => !STOP.has(w));
  const han = text.replace(/[^一-鿿]/g, "");
  const bigrams: string[] = [];
  for (let i = 0; i < han.length - 1; i++) bigrams.push(han.slice(i, i + 2));
  return new Set([...latin, ...bigrams]);
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface EventRef {
  itemId: string;
  title: string;          // 原文标题
  titleZh?: string;
  summaryZh?: string;
  ids: Item["ids"];
  companies: string[];
  eventType?: string;
  stream?: string;        // CT.gov 事件类型
}

export function eventRef(item: Item, j: Judgment): EventRef {
  return {
    itemId: item.id, title: item.title, titleZh: j.writing?.titleZh, summaryZh: j.writing?.summaryZh, ids: item.ids,
    companies: j.structure?.companies ?? [], eventType: j.structure?.eventType, stream: (item.extra as any)?.stream,
  };
}

export type Relation = "same" | "followup" | "different" | "ask";

/** 规则判断。返回 ask 表示拿不准，交给模型。 */
export function ruleRelation(a: EventRef, b: EventRef): Relation {
  if (a.ids.nct && a.ids.nct === b.ids.nct) return a.stream === b.stream ? "same" : "followup";
  if ((a.ids.pmid && a.ids.pmid === b.ids.pmid) || (a.ids.doi && a.ids.doi === b.ids.doi)) return "same";
  const sim = Math.max(
    jaccard(titleTokens(a.title), titleTokens(b.title)),
    a.titleZh && b.titleZh ? jaccard(titleTokens(a.titleZh), titleTokens(b.titleZh)) : 0,
  );
  if (sim >= 0.6) return "same";
  const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
  const ca = lower(a.companies);
  const sharedCompany = b.companies.some((c) => ca.has(c.toLowerCase()));
  if (sim >= 0.3 || (sharedCompany && a.eventType && a.eventType === b.eventType)) return "ask";
  return "different";
}
