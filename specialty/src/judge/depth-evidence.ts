// 编排、写稿和校对共用同一份编号原文。仅取归档内容，不在编排时联网或调用模型。
import type { Candidate } from "../compose/index.ts";
import type { EditionItem, ReaderBrief } from "../lib/types.ts";
import type { LoadedConfig } from "../lib/config.ts";
import { sha256, stableStringify } from "../lib/fsx.ts";
import { publishable } from "../lib/brief.ts";
import { commercialInput } from "./commercial.ts";
import { normalizeEvidence, numberTokens, unsupportedNumbers } from "./evidence.ts";
import { briefErrors } from "./brief-check.ts";

export interface SourceCheck {
  itemId: string;
  articleUrl: string;
  url: string;
  label: string;
  availableBy: string;
  checkedAt: string;
  facts: string[];
  corrects?: boolean;
}

export function sourceFor(checks: SourceCheck[], item: EditionItem, cutoff: string) {
  const rows = checks.filter(c => c.itemId === item.itemId && c.articleUrl === item.url);
  for (const row of rows) {
    if (typeof row.url !== "string" || !/^https:\/\/[^\s<>"]+$/i.test(row.url) || !URL.canParse(row.url)
      || typeof row.label !== "string" || !row.label.trim() || /[<>\r\n]/.test(row.label)
      || (row.corrects !== undefined && typeof row.corrects !== "boolean")
      || !Array.isArray(row.facts) || !row.facts.length || !row.facts.every(f => typeof f === "string" && f.trim())
      || !(Date.parse(row.availableBy) <= Date.parse(row.checkedAt))) throw new Error("核对记录异常 " + item.itemId);
  }
  return rows.filter(c => Date.parse(c.availableBy) < Date.parse(cutoff))
    .sort((a,b) => Date.parse(b.availableBy) - Date.parse(a.availableBy) || Date.parse(b.checkedAt) - Date.parse(a.checkedAt)).at(0);
}

export function depthContext(item: EditionItem, candidate: Candidate, config: LoadedConfig, lead: boolean, primary?: SourceCheck) {
  const mobile = config.selection.report.mobile;
  const depth = mobile.depth!;
  const role: "lead" | "story" = lead ? "lead" : "story";
  const raw = candidate.raw!;
  const lines = [...(primary?.facts ?? [])];
  const add = (s?: string) => {
    const value = normalizeEvidence(s ?? "");
    if (value && !lines.includes(value)) lines.push(value);
  };
  add(raw.title);
  if (candidate.sourceId === "ctgov") {
    add(item.registryStatus);
    add(item.studyCountries?.join(", "));
  }
  // 只核实编号段落的事实，避免研究结果与页尾推荐、菜单和其他交易串在一起。
  const content = commercialInput({ title: raw.title, summary: raw.summary, body: candidate.body }, depth.sourceChars);
  for (const line of content.split(/(?<=[。！？])|(?<=[.?!])\s+|\n+/)) add(line);
  const keyFor = (models: string) => sha256(stableStringify({ version: "depth-2", role, title: item.title, summary: item.summary, itemId: item.itemId, url: item.url,
    rawHash: sha256([raw.title, raw.summary, candidate.body].join("\n")), event: item.eventType, basis: item.evidence,
    status: item.registryStatus, countries: item.studyCountries, lines, primary, mobile, prompts: config.hashes.depthPrompts, models }));
  const key = keyFor(config.hashes.models);
  const previous = config.models.presets[config.models.steps.write]?.legacyModelsHash;
  const previousKey = previous && keyFor(previous);
  const source = lines.map((line, i) => ({ id: i + 1, text: line, source: i < (primary?.facts.length ?? 0) ? "核对" : "原文" }));
  return { key, previousKey, role, primary, source, lines, limit: lead ? mobile.totalChars : depth.storyChars,
    target: lead ? depth.leadTarget : depth.storyTarget };
}
export type DepthContext = ReturnType<typeof depthContext>;

export function reviewDigest(key: string, title: string, paragraphs: string[], refs: number[][]) {
  return sha256(stableStringify([key, title, paragraphs, refs]));
}

// 医学数字在各段内逐项落到原文。数量词、时间单位和带符号的小数不能只按数字集合核对。
const cn = "零一二三四五六七八九十";
const ones = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
function quant(text: string) {
  return text.replace(/\bthree[- ]dimensional\b/gi, "3D")
    .replace(/(?<![零一二两三四五六七八九十百千万])([一二两三四五六七八九十])(?=\s*(?:名|例|人|家|只眼|个月|年|周|天|次(?!性)))/g,
      (_, n) => String(n === "两" ? 2 : cn.indexOf(n)))
    .replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ -](one|two|three|four|five|six|seven|eight|nine)(?=\s+(?:subjects|patients|participants|cases|eyes|people)\b)/gi,
      (_, t, n) => String(tens.indexOf(t.toLowerCase()) * 10 + ones.indexOf(n.toLowerCase())))
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)(?=[ -](?:subjects?|people|participants?|patients?|cases?|years?|months?|days?|sites?|centers?|applications?|hospitals?)\b)/gi,
      (_, n) => String(ones.indexOf(n.toLowerCase())));
}
const units = [
  /(?:mL\b|毫升)/i, /(?:min(?:ute)?s?\b|分钟)/i, /(?:days?\b|天)/i, /(?:months?\b|mo\b|个月)/i,
  /(?:years?\b|yr\b|年)/i, /(?:mm\b|毫米)/i, /(?:cm\b|厘米)/i, /(?:degrees?\b|度|°)/i,
  /(?:eyes?\b|只?眼)/i, /(?:patients?\b|participants?\b|subjects?\b|cases?\b|people\b|例|名|人)/i
];
const cap = /最高|最多|上限|至多|不超过|up to|maximum of/i;
const money = /(?:[\d.]+)\s*(?:[万亿千百万]*)(?:美元|美金|英镑|欧元|人民币|日元|港元)/;
const isMoney = (s: string) => /^(USD|EUR|GBP|JPY|CNY|HKD)/.test(s);

const norm = (s: string) => s.replace(/(\d),(?=\d{3}\b)/g, "$1").replaceAll("−", "-");
function signedValues(text: string) {
  // 范围的连字符与负号分开处理，避免 0.46-0.73 读成负数。
  const plain = norm(text).replace(/(\d%?)\s*[-–—]\s*(?=\d)/g, "$1 至 ");
  return new Set(Array.from(plain.matchAll(/-?\d+(?:\.\d+)?/g), m => Number(m[0])));
}

function comparisonErrors(draft: string, original: string[]) {
  const errors: string[] = [];
  const values = signedValues(original.join("\n"));
  for (const v of signedValues(draft)) {
    if (v && values.has(-v) && !values.has(v)) errors.push("数字正负号不符 " + v);
  }
  const rates = (s: string) => Array.from(s.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g), m => Number(m[1]));
  const ordered = rates(draft);
  for (const line of original) {
    // 原文同一比较中的两个比例必须按原顺序。复杂组别仍交由独立校对。
    const pair = rates(line);
    if (pair.length === 2 && /分别|对照|两组|组.{0,36}组|从.+到|相比|\b(?:vs|versus|compared with|from .+ to)\b/i.test(line)
      && ordered.includes(pair[1]) && ordered.indexOf(pair[0]) > ordered.indexOf(pair[1])) errors.push("对照组或前后比例顺序颠倒");
    for (const m of line.matchAll(/(\d+)\s*\/\s*(\d+)\s*[(（]\s*(\d+(?:\.\d+)?)%/g)) {
      if (ordered.includes(Number(m[3])) && !draft.replace(/\s/g, "").includes(m[1] + "/" + m[2])) errors.push("缺少该比例对应的分子分母");
    }
  }
  return errors;
}

// 同一组数字可以伴随完全不同的事实。核对可明确对照的主体、事件阶段和研究设计。
export function informationErrors(claim: string, evidence: string[]) {
  const source = evidence.join("\n");
  const errors: string[] = [];
  const clauses = claim.split(/[，。；！？\n]/).filter(s => !/并未|并非|尚未|未获|未能|仍待|不能|不代表|没有/.test(s));
  for (const s of clauses) {
    if (/510\s*\(k\)/i.test(s) && !/510\s*\(k\)/i.test(source)) errors.push("引文缺少 510(k) 准入路径");
    if (/FDA\s*(?:510\s*\(k\)\s*)?(?:许可|批准|放行|获批)/i.test(s)) {
      if (!/(?:\bFDA\b|food and drug administration|美国食品药品监督管理局|美国食药监局)/i.test(source)
        || !/(?:\bclear(?:s|ed|ance)\b|\bapprov(?:al|es|ed)\b|许可|获批|批准|放行)/i.test(source))
        errors.push("引文没有对应的 FDA 准入依据");
      if (/批准|获批/.test(s) && /510\s*\(k\)|clearance/i.test(source) && !/approv(?:al|ed)|批准/i.test(source))
        errors.push("把 FDA 许可写成批准");
    }
    if (/CE\s*(?:标志|标记|认证)/i.test(s) && !/CE[ -]?(?:mark|certifi|标志|标记|认证)/i.test(source))
      errors.push("引文没有对应的 CE 标志依据");
    if (/随机(?:分组|对照|分配|试验|临床|非劣)/.test(s)
      && (!/\brandomi[sz](?:ed|ation)\b|随机(?:分组|对照|分配|试验|临床|非劣)/i.test(source)
        || /non[- ]?randomi[sz]ed|非随机/i.test(source))) errors.push("缺少随机分组依据");
    if (/(?:证实|证明).{0,10}(?:使|导致|有效|改善|降低)/.test(s)
      && /observational|retrospective|观察性|回顾性/i.test(source)) errors.push("观察或回顾研究不能直接证明因果");
    if (/(?:已|完成|正式)(?:完成)?收购|收购了|完成交割/.test(s)
      && /option to (?:buy|acquire)|subject to (?:closing|approval)|pending (?:approval|closing)|选择收购|选择权|尚待交割|尚未完成收购/i.test(source)
      && !/completed (?:its |the )?acquisition|closed the transaction|已完成收购/i.test(source)) errors.push("附条件或待交割交易被写成已完成");
    if (/(?:已|完成)(?:经|全部|完成)?(?:装机|部署|安装)/.test(s)
      && /(?:plan\w*|expect\w*|scheduled|will).{0,50}(?:deploy|install)|(?:拟|计划|预计|将).{0,10}(?:安装|装机|部署)/i.test(source))
      errors.push("交付或部署计划被写成完成装机");
  }
  return [...new Set(errors)];
}

export function claimErrors(claim: string, evidence: string[], primary: string[] = []) {
  const draft = quant(claim);
  const original = evidence.map(quant);
  const source = original.join("\n");
  const errors = [...informationErrors(claim, evidence), ...comparisonErrors(draft, original)];
  const missing = unsupportedNumbers(draft, source);
  if (missing.length) errors.push("引文未支持数字 " + missing.join("、"));
  // 已有一手核对时，禁止退回相冲突的旧报道金额。
  const reference = numberTokens(primary.map(quant).join("\n"));
  const sourceValues = original.map(s => numberTokens(s));
  for (const value of numberTokens(draft)) {
    const cited = original.filter((_, i) => sourceValues[i].has(value) && (!reference.has(value) || primary.includes(evidence[i])));
    if (primary.length && isMoney(value) && !reference.has(value)) errors.push("金额与核对资料不一致");
    if (reference.has(value) && !cited.length) errors.push("漏引核对资料 " + value);
    if (isMoney(value)) {
      // 对每项金额单独检查上限；另一项付款的“最高”不能代替本项。
      const parts = cited.flatMap(s => s.split(/[，。；;]|,\s+|\band\b/i)).filter(s => numberTokens(s).has(value));
      const mentions = draft.split(/[，。；、]/).filter(s => numberTokens(s).has(value));
      if (parts.some(p => cap.test(p)) && mentions.some(s => !cap.test(s))) errors.push("金额缺少上限");
      if (parts.some(p => /向.{0,12}项目投入|项目预算/.test(p)) && mentions.some(s => /购买|引入|采购|单价/.test(s) && !/项目|预算|投资/.test(s)))
        errors.push("项目总投入不能写成器械采购价");
      if (parts.some(p => /里程碑|milestone/i.test(p)) && mentions.some(s => !/里程碑|达标|或有/.test(s))) errors.push("里程碑款缺少条件");
      if (parts.some(p => /目标|力争|计划打造|ambition|aims? to|target of/i.test(p))
        && mentions.some(s => !/目标|拟于|计划|希望|力争/.test(s))) errors.push("平台或融资目标被当作交易额");
    }
  }
  for (const m of norm(draft).matchAll(/(?<![\d.])(-?\d+(?:\.\d+)?)(?=\s*(?:毫升|分钟|天|个月|年|厘米|毫米|度|°|只?眼|例|名|人|mL\b|cm\b|mm\b))/gi)) {
    const tail = m.input!.slice(m.index! + m[0].length).trimStart();
    const unit = units.findIndex(p => p.test(tail) && tail.search(p) === 0);
    if (unit < 0) continue;
    const actual = [...norm(source).matchAll(/(?<![\d.])(-?\d+(?:\.\d+)?)(?![\d.]\d)/g)]
      .filter(n => Number(n[0]) === Number(m[0])).map(n => n.input!.slice(n.index! + n[0].length).replace(/^[\s-]*/, ""));
    const expressed = actual.flatMap(s => units.flatMap((u,i) => s.search(u) === 0 ? [i] : []));
    if (expressed.length && !expressed.includes(unit)) errors.push("数字单位不符 " + m[0]);
  }
  // 数字不能跨任务、跨表格拼出未经来源支持的分数或网格尺寸。
  for (const m of draft.matchAll(/(\d+)\s*([/×])\s*(\d+)/g)) {
    if (!new RegExp("(?<!\\d)" + m[1] + "\\s*" + (m[2] === "/" ? "/" : "[x×]") + "\\s*" + m[3] + "(?!\\d)", "i").test(source)) errors.push("分母或测试尺寸不一致 " + m[0]);
  }
  // 同一个百分比可能同时出现在解码实验和点选任务，不能脱离测试条件称为疗效。
  if (/网格任务|点选成功率|target acquisition|grid task/i.test(source)
      && draft.split(/[。；，]/).some(s => /临床有效率|通用准确率|临床治愈率/.test(s)
        && !/不能|并非|并不|不代表|不是|非临床/.test(s))) errors.push("将任务成功率写成临床疗效或通用准确率");
  if (/非劣|不劣|non-?inferior/i.test(source) && /显著优于|证明.{0,8}优效|证实.{0,8}优效/.test(claim)) errors.push("把非劣写成优效");
  if (/\d+\s*次(?:放电|消融|脉冲)均(?:实现|达到|成功)/.test(claim) && /with \d+ applications/i.test(source))
    errors.push("请保留原文给出的操作次数，写清患者均在完成这些操作后实现隔离，不能写成每次均成功");
  if (money.test(claim) && /milestone|里程碑/i.test(source) && /已全额|全部支付|已支付全部/.test(claim)) errors.push("将或有款写成实付");
  return [...new Set(errors)];
}

// 对照未精简材料做一次免费检查，校对后再逐段限定到实际被引用的原句。
export function preflightErrors(item: EditionItem, parts: string[], ctx: DepthContext) {
  const errors = parts.flatMap(part => claimErrors(part, ctx.lines, ctx.primary?.facts));
  const text = parts.join(" ");
  if (item.registryStatus === "RECRUITING") {
    if (!/招募|入组中/.test(text)) errors.push("漏写招募状态");
    if (/(?:已完成|已结束)(?:招募|入组|研究|试验)|(?:招募|入组|试验)(?:已完成|已结束)/.test(text)) errors.push("招募中写成已完成");
  }
  if (item.registryStatus === "COMPLETED") {
    if (!/完成|结束/.test(text)) errors.push("漏写完成状态");
    if (/(?:正在|仍在|现正)(?:招募|入组)|招募中/.test(text)) errors.push("已完成写成招募中");
  }
  return [...new Set(errors)];
}

export function depthErrors(item: EditionItem, candidate: Candidate, brief: ReaderBrief, ctx: DepthContext, config: LoadedConfig) {
  const proof = brief.review;
  if (!proof || !Array.isArray(proof.paragraphs) || !Array.isArray(proof.refs) || proof.role !== ctx.role
      || proof.paragraphs.join("") !== brief.body || !proof.paragraphs.every(s => typeof s === "string" && s.trim())
      || proof.refs.length !== proof.paragraphs.length + 1 || brief.mode !== "judged"
      || brief.promptHash !== config.hashes.depthPrompts || !proof.model) return ["深度稿缺少有效的分段核对记录"];
  if (proof.digest !== reviewDigest(ctx.key, brief.title, proof.paragraphs, proof.refs)) return ["核对后稿件或原文已变"];
  if (ctx.primary?.url !== proof.primary?.url || ctx.primary?.label !== proof.primary?.label
      || ctx.primary?.checkedAt !== proof.primary?.checkedAt || ctx.primary?.corrects !== proof.primary?.corrects) return ["核对来源不符"];
  const limits = config.selection.report.mobile;
  const errors = briefErrors(item, candidate, brief, config, ctx.primary?.facts);
  if (!publishable(brief, { ...limits, totalChars: ctx.limit })) errors.push("超过该条篇幅上限");
  const parts = [brief.title, ...proof.paragraphs];
  errors.push(...preflightErrors(item, parts, ctx));
  for (const [i, part] of parts.entries()) {
    const ids = proof.refs[i];
    if (!Array.isArray(ids) || !ids.length || !ids.every(n => Number.isInteger(n) && n > 0 && n <= ctx.lines.length)) {
      errors.push("缺失或越界的引文编号");
      continue;
    }
    errors.push(...claimErrors(part, ids.map(id => ctx.lines[id - 1]), ctx.primary?.facts));
  }
  return [...new Set(errors)];
}
