// judge 和无模型回退共用事实检查。这里不导入模型客户端。
import type { EditionItem, ReaderBrief } from "../lib/types.ts";
import type { LoadedConfig } from "../lib/config.ts";
import type { Candidate } from "../compose/index.ts";
import { publishable } from "../lib/brief.ts";
import { factErrors, normalizeEvidence } from "./evidence.ts";

type Copy = Pick<ReaderBrief, "title" | "body">;
export function briefErrors(item: EditionItem, candidate: Candidate, copy: Copy, config: LoadedConfig, checked: string[] = []) {
  const limits = config.selection.report.mobile;
  if (!candidate.raw || !candidate.accepted || !candidate.judgment.evidenceSupported) return ["缺少可核实的原文"];
  const raw = candidate.raw;
  const source = normalizeEvidence([raw.title, raw.summary, candidate.body, ...checked].join(" "));
  const errors = factErrors(raw, { titleZh: copy.title, summaryZh: copy.body, whyItMatters: "" }, source);
  const full = item.title + "。" + item.summary;
  const short = copy.title + "。" + copy.body;
  if (!copy.body.trim() || !publishable(copy, limits)) errors.push("超长或空稿");
  if (/[\r\n<>]|https?:\/\/|值得关注|标志着|赋能|卡位|行业领先/.test(short)) errors.push("格式或措辞不合格");
  if (limits.depth && /疗效.{0,8}安全性.{0,25}疗效.{0,8}安全性/.test(copy.body)) errors.push("研究目的重复。正文只保留研究地点、单臂或对照设计、适应证和状态。删除有关疗效和安全性的整句话");
  if (!limits.depth && /最高|至多|上限/.test(full)) for (const part of [copy.title, copy.body]) {
    if (/\d[\d.,]*\s*[亿万]?\s*(?:美元|美金|欧元|英镑|人民币)/.test(part) && !/最高|至多|上限|最多|不超过/.test(part)) errors.push("金额缺少上限");
  }
  const option = /选择权|期权|有权.{0,16}选择收购/.test(short);
  const affirmative = short.replace(/(?:尚未|并未|没有|未)(?:完成收购|收购)/g, "");
  if (/选择权|期权/.test(full) && (/完成收购|已收购|收购了/.test(affirmative)
    || ((limits.depth || /收购/.test(short)) && !option))) errors.push("收购选择权被写成交易");
  if (/里程碑|达标/.test(full) && /选择权|期权/.test(full) &&
      (!option || !/里程碑|达标|达到.*后/.test(short))) errors.push("遗漏收购条件");
  if (/将新增|计划新增|拟新增/.test(full) &&
      (/已(?:经)?(?:装机|安装|部署|新增)/.test(short) || !/将|拟|计划/.test(short))) errors.push("计划被写成已安装");
  if (["research", "trial_result"].includes(item.eventType ?? "") &&
      !new RegExp([limits.clinicalOutcomePattern, limits.depth?.resultsPattern].filter(Boolean).join("|"), "i").test(short)) errors.push("缺少具体研究结果");
  if (/观察(?:性)?研究/.test(full) && !/观察/.test(short)) errors.push("遗漏观察研究类型");
  const knownUnknown = checked.some(s => /未给出收购价|未披露.*金额/.test(s));
  if (/某(?:医疗|公司|企业|医院)|已取得的材料|最新迭代/.test(short)
    || (!knownUnknown && /未披露|没有披露|尚未公布/.test(short))) errors.push("主体或动作不明确");
  if (/常规治疗|安慰剂|标准治疗/.test(short) && !/常规治疗|安慰剂|标准治疗/.test(full)) errors.push("缺少对照组依据");
  // 观察值和缺失值填补后的分析使用不同分母，显著性不能移接到另一组。
  for (const m of full.matchAll(/(\d+)\s*例\s*(\d+)\s*个月[^。；%]{0,12}%?[A-Za-z]*为\s*(\d+(?:\.\d+)?)%/g)) {
    if (short.includes(m[3] + "%") && !short.replace(/\s/g, "").includes(m[1] + "例")) errors.push("随访样本量缺失或不一致");
  }
  const adjusted = full.match(/(?:基线观测结转|插补|填补|意向治疗)分析[^。%]*?(\d+(?:\.\d+)?)%[^。]*?(未显著|无显著)/);
  if (adjusted && short.includes(adjusted[2]) && !short.includes(adjusted[1] + "%")) errors.push("分析集不一致");
  if (/(?:体模|动物实验|猪体内|动物研究)/.test(full) && !/(?:体模|动物|猪|兔)/.test(short)) errors.push("遗漏临床前证据级别");
  if (item.eventType === "trial_start" && !/登记|招募|评估|研究|将|试验|能否|拟|完成/.test(short)) errors.push("缺少登记阶段");
  if (item.eventType === "trial_status_change" && !/招募|入组|终止|暂停|停止|完成/.test(short)) errors.push("遗漏状态变化");
  return errors;
}
