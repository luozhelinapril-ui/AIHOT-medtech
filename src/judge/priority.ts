// 超过信源每日上限（dailyCap）时，先判断哪些条目。只影响顺序和截断，不影响打分本身。
import type { Item } from "../lib/types.ts";

const COMPANY_LIKE = /\b(inc|ltd|llc|gmbh|corp|medical|medtech|technolog|surgical|robotics|devices?)\b|有限公司/i;

export function priority(item: Item): number {
  const x = (item.extra ?? {}) as Record<string, any>;
  let p = 0;
  if (item.sourceType === "clinical_trial_registry") {
    p += { 企业发起: 4, "医院/学术发起·企业参与": 3, 不明: x.sponsorNeedsModel ? 3 : 0 }[x.sponsorType as string] ?? 0;
    p += { results_posted: 2, new_registration: 1, status_change: 1 }[x.stream as string] ?? 0;
    if (x.isFdaRegulatedDevice) p += 1;
  }
  if (item.sourceId === "pubmed") {
    const types: string[] = x.pubTypes ?? [];
    if (types.includes("Randomized Controlled Trial")) p += 3;
    else if (types.some((t) => /Clinical Trial/.test(t))) p += 2;
    if (types.includes("Multicenter Study")) p += 1;
    if (types.some((t) => /Meta-Analysis|Systematic Review|Practice Guideline|Guideline/.test(t))) p += 1;
    if (types.includes("Case Reports")) p -= 2;
    if ((x.affiliations ?? []).some((a: string) => COMPANY_LIKE.test(a))) p += 1;
  }
  return p;
}

export function byPriority(a: Item, b: Item): number {
  return priority(b) - priority(a) || (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "");
}
