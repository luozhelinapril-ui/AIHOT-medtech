import type { Edition, EditionItem } from "../lib/types.ts";
import type { Selection } from "../lib/config.ts";
import type { Candidate } from "./index.ts";
import { businessEvent } from "../judge/prefilter.ts";

// items 已经按双评分、发布时间、ID 排好。推送只做减法，完整三栏和跨天记忆仍由原编排维护。
export function highlightIds(items: EditionItem[], topic: string, byId: Map<string, Candidate>, report: Selection["report"]) {
  const { maxHighlights, clinicalOutcomePattern, secondaryPattern } = report.mobile;
  const { depth } = report.mobile;
  const outcome = new RegExp(depth ? clinicalOutcomePattern + "|" + depth.resultsPattern : clinicalOutcomePattern, "i");
  const technology = depth && new RegExp(depth.technologyPattern, "i");
  const registrations: EditionItem[] = [], products: EditionItem[] = [];
  const secondary = new RegExp(secondaryPattern, "i");
  const preclinical = new RegExp(report.preclinicalPattern, "i");
  const direct = (i: EditionItem) => byId.get(i.itemId)?.topicIds.includes(topic);
  const deals: EditionItem[] = [], decisions: EditionItem[] = [], results: EditionItem[] = [];
  const specialties = new Set<string>();
  for (const i of items) {
    const source = byId.get(i.itemId);
    const text = i.title + "\n" + i.summary;
    if (businessEvent(i.eventType)) {
      // 投资展望、收购传闻和合作意向留在全文。已签的附条件交易保留原条件。
      if (/投资|融资|收购|并购|签署|达成|签约|合作|授权|协议|订单|采购|装机|交付|部署|引入|新增|拨款|完成交易/.test(text)
        && !/拟议|拟收购|计划收购|有意收购|寻求收购|传闻|考虑收购|谅解备忘录|意向书|拟融资|寻求融资|有望融资|拟合作|未签约/.test(text)) deals.push(i);
    } else if (i.eventType === "regulatory_approval") {
      if (/许可|获准|获批|批准|认证|注册证|CE\s*标[志记]/i.test(text)
        && !/仅申请|寻求批准|尚未获|未获|待批|申请中|等待批准|拟申请|已申请|递交申请|申请许可|申请批准|获批在即|未通过|未批准/.test(text)) decisions.push(i);
    } else if (i.eventType === "product_launch" && /首批患者|首次商业|首例商业|首批交付/.test(text)) {
      decisions.push(i);
    } else if (depth && direct(i) && i.eventType === "product_launch" && /获准|许可|获批|注册证|首批/.test(text)) {
      products.push(i);
    } else if (depth && direct(i) && i.eventType === "trial_start" && i.registryStatus
      && ["RECRUITING", "COMPLETED"].includes(i.registryStatus) && technology!.test(i.title)
      && !secondary.test(text) && !/问卷|模拟训练|病例登记/.test(text)) {
      // 仅跟踪技术路线明确、已在招募或完成的研究。状态不当疗效。
      registrations.push(i);
    } else if (direct(i) && ["trial_result", "research"].includes(i.eventType ?? "")) {
      // 日期、计划样本量或仅仅提到随访都不能算结果。深度版允许同专科有多项结果。
      const key = i.specialties[0] ?? topic;
      if ((!depth && specialties.has(key)) || secondary.test(text + "\n" + (source?.title ?? ""))
        || preclinical.test((source?.title ?? "") + " " + (source?.summary ?? ""))
        || /^(?:1\s*例|[0-9]+\s*岁)/.test(i.summary) || !outcome.test(i.summary)) continue;
      if (i.eventType === "research" && !/患者|受试者|病例|[0-9]\s*(?:例|人|名|只?眼)/.test(i.summary)
        && !(depth && /\d[\d,]* (?:patients|primary|participants|knees|procedures)/i.test(source?.body ?? ""))) continue;
      specialties.add(key);
      results.push(i);
    }
  }
  if (depth) {
    // 头条先讲当日专科的真实结果。不同子专科各取首条后，再按原双评分补同科结果。
    const seen = new Set<string>();
    const first: EditionItem[] = [], other: EditionItem[] = [];
    for (const row of results) {
      const key = row.specialties[0] ?? topic;
      (seen.has(key) ? other : first).push(row);
      seen.add(key);
    }
    const lead = first.shift() ?? decisions.find(direct) ?? deals[0] ?? decisions[0] ?? products[0];
    const ranked = [...new Set([...(lead ? [lead] : []), ...deals, ...first, ...decisions, ...other])];
    const extra = [...products, ...registrations.slice(0, depth.maxRegistrations)];
    for (const row of extra) if (ranked.length < depth.targetStories && !ranked.includes(row)) ranked.push(row);
    return ranked.slice(0, maxHighlights).map(i => i.itemId);
  }
  // 为当日专科的实际结果留位，其余位置先看真实交易与准入。没有合适的稿件就少发。
  const ranked = [...deals, ...decisions, ...results];
  const topical = results[0] ?? ranked.find(direct);
  const chosen = ranked.slice(0, maxHighlights);
  if (topical && !chosen.includes(topical)) chosen[chosen.length - 1] = topical;
  return chosen.map(i => i.itemId);
}

export function highlights(edition: Edition): EditionItem[] {
  const ids = edition.highlightIds ?? edition.itemIds;
  const featured = new Map(edition.items.map(i => [i.itemId, i]));
  return ids.flatMap(id => featured.get(id) ?? []);
}
