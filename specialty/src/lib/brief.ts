import type { EditionItem, ReaderBrief } from "./types.ts";
import type { Selection } from "./config.ts";
import { sha256 } from "./fsx.ts";

type Limits = Selection["report"]["mobile"];
export type BriefRecord = { itemId: string; inputHash: string; promptHash: string; model: string; brief: ReaderBrief };

export function briefInput(item: EditionItem, limits: Limits) {
  return JSON.stringify({
    titleChars: limits.titleChars, bodyChars: limits.bodyChars, totalChars: limits.totalChars, title: item.title, summary: item.summary,
    event: item.eventType
  });
}

export function briefKey(item: EditionItem, limits: Limits) {
  return sha256(JSON.stringify([9, item.itemId, item.url, item.evidence, briefInput(item, limits)]));
}

// v2.3 快照中的短稿只在证据、原稿、登记信息和旧版长度参数全部相符时复用。
export function archivedBriefKey(item: EditionItem, { titleChars, bodyChars }: Pick<Limits, "titleChars" | "bodyChars">) {
  const input = JSON.stringify({ titleChars, bodyChars, title: item.title, summary: item.summary, event: item.eventType,
    status: item.registryStatus, studyCountries: item.studyCountries });
  return sha256(JSON.stringify([5, item.itemId, item.url, item.evidence, input]));
}

export function spaced(value: string) {
  return value.replace(/(\p{Script=Han})(?=[A-Za-z0-9])/gu, "$1 ")
    .replace(/([A-Za-z0-9%])(?=\p{Script=Han})/gu, "$1 ");
}

export const fits = (value: string, max: number) => value.trim().length > 0 && Array.from(value).length <= max;

export function publishable({ title, body }: Pick<ReaderBrief, "title" | "body">, limits: Limits) {
  return fits(title, limits.titleChars) && fits(body, limits.bodyChars)
    && Array.from(title + body).length <= limits.totalChars && !/[\r\n<>]|https?:\/\//i.test(title + body);
}

type Copy = Pick<ReaderBrief, "title" | "body">;
const sensitive = /选择权|期权|若|尚|但|仍需|仅限|不适用|例外|除外|未达|未显著|无显著|不显著|无差异|未见|不良事件|死亡|风险|局限|动物|体模|猪体内|未获|否定|暂未|并非/;
const clean = (s: string) => spaced(s.trim()).replace(/(\d)(cm|mm)\b/g, "$1 $2").replace(/\)\s+许可/g, ")许可");

// 只在句界或独立的补充信息前收束。避免遗漏否定与交易条件。
function wholeSentence(title: string, body: string, limits: Limits) {
  const sentences = body.split(/(?<=[。！？])/);
  if (sentences[0] && !sensitive.test(sentences.slice(1).join("")) &&
      publishable({ title, body: sentences[0] }, limits)) return sentences[0];
  return "";
}

export function conciseCopy(copy: Copy, item: EditionItem, limits: Limits): Copy {
  let title = clean(copy.title.replace(/。$/, ""));
  let body = clean(copy.body).replace(/^(?:金额|交易金额|收购价)未披露[，。]/, "");
  const full = clean(item.summary);
  // 已完成的并购优先回答买到了什么。只取含有标的名称的原文句子。
  if (item.eventType === "m_and_a" && !/选择权|期权/.test(full)) {
    title = title.replace(/^.+?旗下\s*(?=.+完成收购)/, "");
    const target = title.split("完成收购").at(1)?.trim();
    if (target) {
      const shortName = target.replace(/\s+(Medical|Inc\.?|Ltd\.?)$/i, "");
      for (const sentence of full.split(/[。；]/)) {
        const clause = sentence.split("，")[0];
        if ((clause.startsWith(target) || clause.startsWith(shortName + " ")) &&
            /专注于|主营|主要提供|是.+(?:提供商|供应商|生产商|制造商)$/.test(clause)
            && !sensitive.test(sentence.slice(clause.length)) && publishable({ title, body: clause + "。" }, limits)) {
          body = clause + "。";
          break;
        }
      }
    }
  }
  if (item.eventType === "financing" && !publishable({ title, body }, limits)) {
    const split = title.match(/^(.+融资[^，]+)，((?:推进|用于|支持).+)$/);
    if (split && !sensitive.test(body)) {
      title = split[1];
      const use = full.match(/资金用于推进其([^。，]+?)在([^。，]+?)的商业化[，。]/);
      const purpose = use ? "资金用于在" + use[2] + "推广" + use[1] : split[2];
      body = purpose + "。";
    }
  }
  if (item.eventType === "financing") {
    // 跨境交易中，双方正式名称会比简称多提供一层地域信息。
    const investor = full.match(/^([^（）。，]+)（[^（）]+）宣布(战略投资|投资)([^，。]+?)有限公司。/);
    const deal = title.match(/^(.+?)(战略投资|投资)(.+)$/);
    if (investor && deal && investor[2] === deal[2] && investor[1].includes(deal[1]) && investor[3].includes(deal[3])) {
      const named = investor[1] + investor[2] + investor[3].slice(0, investor[3].indexOf(deal[3]) + deal[3].length);
      if (fits(named, limits.titleChars)) title = named;
    }
    // 原稿存在明确的中文全称时，短稿引用原词，避免只剩字母缩写。
    const term = full.match(/(?:其|的)([^，。；的其（）]+)（([A-Z]+)）系统/);
    if (term && body.includes(term[2] + " 系统")) {
      const expanded = body.replace(term[2] + " 系统", term[1].replace("冠状动脉", "冠脉") + "系统").replace(/(\p{Script=Han}) +(?=\p{Script=Han})/gu, "$1");
      if (publishable({ title, body: expanded }, limits)) body = expanded;
    }
  }
  if (item.eventType === "commercial_milestone" && body.includes("州内")) {
    const state = full.match(/(?:其|在|于|位于)([\p{Script=Han}]{2,8}州)(?:医院|的)/u)?.[1];
    if (state) body = body.replace(/，总数达\s*\d+\s*台，计划部署于州内/, "，计划部署在" + state);
  }
  if (item.eventType === "regulatory_approval" && /许可/.test(title)) {
    body = body.replace(/^.+?称\s*[\d.]+\s*版获\s*510\(k\)许可，(?=用)/, "");
  }
  if (item.eventType === "trial_result" || item.eventType === "research") {
    title = title.replace(/关键\s*IDE\s*研究\s*/, "").replace(/非劣效于/, "不劣于");
    body = body.replace("围手术期手术时间", "手术时间").replace("多中心随机非劣效试验显示，", "试验中，")
      .replace(/^(?:前瞻性|回顾性)观察研究纳入\s*/, "观察研究，")
      .replace(/(名.+?受试者)研究显示，/, "$1，");
    // 短稿以“该术式”等回指开头，能直接引用已核查的患者和术式时把它们移到标题。
    const [cohort] = full.split("，");
    const lead = body.match(/^(\d+\s*例[^，。]+?)(?:该术式|该隔离|该治疗|该手术)，/);
    if (lead && cohort.startsWith(lead[1]) && fits(cohort, limits.titleChars)) {
      title = cohort;
      body = body.slice(lead[0].length);
    }
    // 结局只适用于原文限定的人群或病灶范围，优先于次要终点。
    const population = full.match(/^在((?:成人|儿童)\s*[\d.]+[–\-~至][\d.]+\s*(?:cm|mm)\s*)([^，]+)患者中，/);
    if (population && title.endsWith("治疗" + population[2]) && /^[^，]+试验中，.+不劣于/.test(body)) {
      title = title.slice(0, -population[2].length - 2);
      body = body.replace(/^[^，]+试验中，/, "对" + population[1] + population[2] + "，").replace(/，并发症更少。$/, "。");
    }
  }
  // 删去独立的次要观察和重复评价，不能切断一个比较或只保留有利结果。
  if (!publishable({ title, body }, limits) || /，\d+\s*例[^，。]+者无故障。$/.test(body)) {
    const shorter = body.replace(/，(?:已进入[^。]+|\d+\s*例[^，。]+者无故障|[^，。]+更准)。$/, "。");
    if (shorter !== body && !sensitive.test(body.slice(shorter.length - 1))) body = shorter;
    if (!publishable({ title, body }, limits)) body = wholeSentence(title, body, limits) || body;
  }
  return { title, body };
}

// 缺稿时只用经过核查的原题与完整原句。不能把超长标题的前半句或基线人数当作结论。
export function extractBrief(item: EditionItem, limits: Limits, archived?: ReaderBrief): ReaderBrief {
  if (archived) {
    const copy = conciseCopy(archived, item, limits);
    if (publishable(copy, limits)) return { ...copy, mode: "extract" };
  }
  const title = clean(item.title);
  const summary = clean(item.summary);
  const body = publishable({ title, body: summary }, limits) ? summary : wholeSentence(title, summary, limits);
  if (["research", "trial_result"].includes(item.eventType ?? "") && !new RegExp(limits.clinicalOutcomePattern, "i").test(body)) {
    return { title, body: "", mode: "extract" };
  }
  return { title, body, mode: "extract" };
}
