// 预筛与规则结构化：宽进，只拦明显非器械/非外科内容；不替模型做最终判断。
import type { Item, SourceType } from "../lib/types.ts";
export { inferRegion, inferSpecialties, inferTopics } from "./specialties.ts";

export interface PrefilterResult {
  verdict: "PASS" | "BLOCK" | "UNKNOWN";
  reason?: string;
}

const DEVICE_WORDS = /(device|robot|implant|prosthe|catheter|\bstents?\b|valve|navigat|endoscop|laparoscop|instrument|scanner|imaging|surg(?:ical|ery)|ablation|stapler|intraocular lens|\bIOLs?\b|phacoemulsification|\bMIGS\b|intraoral scan|microneedling|radiofrequency|人工晶状体|种植体|射频微针|器械|机器人|植入|假体|导管|支架|瓣膜|导航|内镜|腔镜|手术|消融|吻合|影像|设备)/i;
const DRUG_ONLY = /(drug|pharmac|chemotherap|antibody|vaccine|inhibitor|small molecule|药物|化药|抗体|疫苗|抑制剂)/i;

const CORPORATE_NEWS = /\b(dividends?|share buyback|stock repurchase|personnel changes|leadership changes|resigns?|resignation|step(?:s|ping)? down)\b|\b(?:hires?|appoints?|names?)\b.*\b(?:CEO|CFO|COO|president|director|chairman|chief)\b|分红|派息|股票回购|人事任命|任命.*(?:执行官|总裁|董事长)/i;
const UNRELATED_NEWS = /\b(?:skincare routine|beauty tips?|consumer cosmetics|skin creams?|patient retention|medical billing|CRM software|mental health apps?|agentic AI-related costs)\b|日化护肤|护肤攻略|美妆教程|美容院促销/i;
const LAB_ONLY = /\b(?:blood[- ](?:based )?test|cancer (?:detection )?test|companion diagnostics?|pharmacogenomics?|(?:lab|test) results into|sequencing|infectious disease assays?)\b|纯体外诊断|基因测序|多癌早筛/i;

export function prefilter(input: { title: string; summary?: string; sourceType: SourceType }): PrefilterResult {
  const text = `${input.title} ${input.summary ?? ""}`.trim();
  if (!text) return { verdict: "UNKNOWN", reason: "无标题与摘要" };
  if (CORPORATE_NEWS.test(input.title) || UNRELATED_NEWS.test(input.title)) {
    return { verdict: "BLOCK", reason: "人事、股东分派或无关消费与管理信息" };
  }
  const device = DEVICE_WORDS.test(text);
  // 机构全称中的 Drug 不代表报道涉及药品。保留其余原文中的药物信号。
  const drug = DRUG_ONLY.test(text.replace(/\bfood\s+(?:and|&)\s+drug\s+administration\b/gi, "FDA"));
  if (drug && !device) return { verdict: "BLOCK", reason: "纯药物/生物制品，无器械或手术技术信号" };
  if (LAB_ONLY.test(input.title) && !device) return { verdict: "BLOCK", reason: "检验与测序，缺少外科或器械应用" };
  if (input.sourceType === "clinical_trial_registry" && !device) return { verdict: "BLOCK", reason: "注册试验未出现器械信号" };
  return { verdict: "PASS" };
}

// 以实际动作定性，避免把试验中的 safety、investigator 误识别为安全通报、投资。
const COMMERCIAL_EVENTS: ReadonlyArray<[string, RegExp]> = [
  ["recall_safety", /\b(?:recall(?:s|ed|ing)?|safety (?:notice|alert|communication|warning)|field safety notice|device correction)\b|召回|安全通报|安全警示/i],
  ["regulatory_policy", /\b(?:(?:draft|new|FDA|MHRA) guidance|regulations?|regulatory polic(?:y|ies)|reimbursement|coverage decision|Medicare.*rules)\b|法规|监管政策|指导原则|医保支付/i],
  ["m_and_a", /\b(?:acquires?|acquired|acquisition (?:of|by)|to acquire|to buy (?:a (?:majority |minority )?stake in|[A-Z][\w-]+ (?:maker|manufacturer|for))|merges? with|merger with|divests?|divestiture|takeover|tuck-in|buys? out|spin-?off)\b|收购|并购|资产剥离|业务分拆/i],
  ["financing", /\b(?:raises?|raised|raising|emerges? from stealth with)\s+(?:[$€£¥]|\d|funding|capital)|\b(?:(?:funding|financing) round|private placement|rights issue|rights offering|seed financing|series [a-z]\d? (?:funding|financing|round)|secures? (?:funding|financing|capital)|closes? (?:a |its )?series [a-z]|invests? in|invested in|investment (?:in|from|of)|strategic investment)\b|[$€£¥][\d.]+.*\binvestment\b|融资|战略投资|投资入股|投资.*(?:美元|欧元|人民币)/i],
  ["partnership", /\b(?:partners? (?:with|to)|partnership|collaborat(?:es?|ion) with|(?:distribution|licensing|licence|license|commercialization|co-development|supply) (?:pact|deal|agreement)|to distribute|teams? up with|joins? forces|exclusive rights)\b|合作|携手|独家授权|独家经销/i],
  ["product_launch", /\b(?:launch(?:es|ed)?|unveils?|introduces?|commercial (?:release|launch|availability|use)|now available|hits? the market)\b|产品上市|商业化首例|推出|新品发布/i],
  ["commercial_milestone", /\b(?:installed base|systems? (?:installed|sold)|sales growth|revenue (?:grew|growth)|purchase order|commercial milestone|commercial adoption)\b|装机量|商业化里程碑|营收增长|采购订单/i]
];
const REGULATORY_ACTION = /\b(?:FDA (?:510\(k\) clearance|clears?|approves?|clearance|approval|greenlight|approved|cleared|grants?|breakthrough device designation)\b|CE[- ]mark(?:ing)?\b|(?:earns?|receives?|obtains?|secures?|wins?|gets?|granted) (?:a |an )?(?:510\(k\)|PMA|De Novo|clearance|approval))|获批|获准上市|取得注册证|获.*(?:许可|认证|批准)|批准上市/i;
const PENDING_ACTION = /\b(?:file[sd]?|submit(?:s|ted)?|seeks?|awaits?|plans?|aims? to|applies for|pending|deni(?:es|ed)|rejects?|fails? to|not|without)\b|申请|拟获|待批|拒绝|尚未|未获/i;
const TRIAL_START = /\b(?:study protocol|protocol for|(?:registers?|registered|initiates?|starts?|launches?)\b.*\b(?:trial|study)|(?:trial|study) (?:registration|initiation|protocol)|first patient(?:s)? (?:enrolled|randomi[sz]ed))\b|试验注册|研究注册|登记.*(?:试验|研究)|启动.*(?:试验|研究)|首例入组/i;
const TRIAL_CHANGE = /\b(?:enrol[l]?ment completed?|(?:completes?|completed) (?:patient )?enrol[l]?ment|opens? (?:for )?recruitment|begins? (?:recruiting|enrol[l]ment)|(?:halts?|suspends?|terminates?) (?:a |the )?(?:study|trial))\b|招募状态|开放招募|停止招募|入组完成|完成入组|终止试验/i;
const TRIAL_RESULTS = /\b(?:trial results?|study results?|(?:[0-9]+[- ](?:month|year)|long[- ]term) outcomes?|met (?:its |the )?primary end ?point|top[- ]?line (?:results|data)|results? (?:of|from).*\b(?:trial|study))\b|试验结果|临床结果|达到.*终点|年随访结果/i;

export function inferEventType(text: string): string {
  const title = text.split("\n", 1)[0];
  const commercial = COMMERCIAL_EVENTS.find(([, pattern]) => pattern.test(title));
  if (commercial?.[0] === "recall_safety") return commercial[0];
  if (TRIAL_CHANGE.test(title)) return "trial_status_change";
  if (TRIAL_START.test(title)) return "trial_start";
  if (/\bfirst[- ]in[- ]human\b|\bfirst patients? treated\b|\btreats? first patients?\b|首次人体|首例手术/i.test(title)) return "first_in_human";
  if (TRIAL_RESULTS.test(title)) return "trial_result";
  if (/\b(?:systematic review|meta-analysis|consensus statement|guidelines?)\b|综述|共识|指南/i.test(title)) return "review_or_guideline";
  if (!PENDING_ACTION.test(title) && REGULATORY_ACTION.test(title)) return "regulatory_approval";
  // 医院投入资金购买设备是商业化采购，不是器械厂商股权融资。
  if (/\b(?:hospital|health system|surgical|surgery|clinic|medical cent(?:er|re))\b/i.test(title)
      && /\b(?:installs?|deplo(?:y|ys|yed)|procures?|purchases?|orders?|taps|adds?)\b.+\b(?:robots?|systems?|scanners?|devices?)\b/i.test(title)
      && !/\b(?:plans? to|seeks? to|could|may|study|simulation)\b/i.test(title)) return "commercial_milestone";
  if (commercial) return commercial[0];
  return "research";
}

export function inferItemEventType(item: Pick<Item, "title" | "summary" | "sourceId" | "sourceType" | "extra">): string {
  if (item.sourceId === "ctgov" || item.sourceType === "clinical_trial_registry") {
    if (item.extra?.stream === "results_posted") return "trial_result";
    if (item.extra?.stream === "status_change") return "trial_status_change";
    return "trial_start";
  }
  if (item.sourceType === "regulatory_database" && ["recall_safety", "regulatory_approval"].includes(String(item.extra?.eventType))) {
    return String(item.extra?.eventType);
  }
  const eventType = inferEventType(item.title);
  if (item.sourceType === "academic" && selectionTrack(eventType) === "commercial") return "research";
  if (item.sourceType !== "academic" && /\bfirst (?:\w+ )?patients? treated\b/i.test(item.title)
      && /\bcommercial use\b/i.test(item.summary ?? "")) return "product_launch";
  return eventType;
}

export function businessEvent(eventType?: string): boolean {
  return ["financing", "m_and_a", "partnership", "commercial_milestone"].includes(eventType ?? "");
}

export function selectionTrack(eventType: string): "commercial" | "clinical" {
  const section = sectionOf(eventType);
  return section === "product_business" || section === "regulatory" ? "commercial" : "clinical";
}

export function sectionOf(eventType: string): string {
  if (["regulatory_approval", "recall_safety", "regulatory_policy"].includes(eventType)) return "regulatory";
  if (eventType === "product_launch" || businessEvent(eventType)) return "product_business";
  if (["first_in_human", "trial_start", "trial_result", "trial_status_change"].includes(eventType)) return "clinical_trial";
  return "research";
}

export function inferTechnologies(text: string): string[] {
  const map: Array<[string, RegExp]> = [
    ["手术机器人", /(robot|机器人)/i],
    ["导航与术中影像", /(navigation|navigat|intraoperative imaging|导航|术中影像|O-arm|CBCT)/i],
    ["能量平台与消融", /(ablation|energy|消融|能量)/i],
    ["植入物与假体", /(implant|prosthe|植入|假体)/i],
    ["神经调控", /(neurostim|DBS|neuromodulation|神经调控|脑深部)/i],
    ["内镜与腔镜器械", /(endoscop|laparoscop|内镜|腔镜)/i],
    ["吻合与闭合器械", /(stapler|clip|吻合|闭合)/i],
    ["影像/AI 软件", /(\bAI\b|artificial intelligence|algorithm|人工智能|算法)/i],
    ["可视化与 AR/VR", /(\b(?:AR|VR)\b|augmented reality|mixed reality|增强现实)/i],
    ["监测与传感", /(sensor|monitor|传感|监测)/i],
    ["生物材料", /(biomaterial|hydrogel|生物材料|水凝胶)/i]
  ];
  return map.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

/** 数字逐项核查：中文稿里的每个阿拉伯数字都必须能在原文找到。 */
export function checkNumbers(writing: { titleZh: string; summaryZh: string; whyItMatters: string }, sourceText: string): string[] {
  const output = `${writing.titleZh} ${writing.summaryZh} ${writing.whyItMatters}`;
  const tokens = [...output.matchAll(/\d+(?:\.\d+)?%?/g)].map((match) => match[0]);
  return [...new Set(tokens)].filter((token) => !sourceText.includes(token));
}
