import type { Item, Judgment } from "../lib/types.ts";

// 历史缓存中既有逐字摘录，也有模型为每段摘录加 Title / Summary 标签的形式。
export function normalizeEvidence(value: string): string {
  return value
    .replace(/&#(x[\da-f]+|\d+);/gi, (entity, code: string) => {
      const number = /^x/i.test(code) ? parseInt(code.slice(1), 16) : Number(code);
      return number <= 0x10ffff ? String.fromCodePoint(number) : entity;
    })
    .replace(/&quot;|[“”]/g, '"')
    .replace(/&apos;|[‘’]/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function evidenceSupported(evidence: string, sourceText: string): boolean {
  const source = normalizeEvidence(sourceText);
  const text = normalizeEvidence(evidence);
  if (text.length < 8) return false;
  if (source.includes(text)) return true;

  // 只允许已知的格式出现在引文之间。未加引号的断言、遗漏的引号、改动过的数字均不能跳过。
  const quoted = /(?:(?:Title|Summary|Devices|Lead sponsor|Status|标题|摘要|原文摘要)\s*[:：]\s*)?(?:"([^"]+)"|'((?:[^']|'(?=\w))+)')[\s.,;，；。]*/iy;
  let offset = 0;
  let length = 0;
  let end = 0;
  while (offset < text.length) {
    quoted.lastIndex = offset;
    const match = quoted.exec(text);
    if (!match) break;
    const quote = (match[1] ?? match[2]).trim();
    const position = source.indexOf(quote, end);
    if (!quote || position < 0) return false;
    // 不允许将“did”与“improve”跨过同一句中的“not”拼合为原文证据。
    const gap = source.slice(end, position);
    if (end && !/[.?!。？！]/.test(gap) && /\b(?:no|not|never|without|failed to)\b|未能|并未|没有/i.test(gap)) return false;
    end = position + quote.length;
    length += quote.length;
    offset = quoted.lastIndex;
  }
  if (offset > 0) return offset === text.length && length >= 8;
  return text.split(/(?<=\.)\s+(?=[A-Z])/).every((sentence) => source.includes(sentence));
}

const currency: Record<string, string> = {
  "$": "USD", "US$": "USD", USD: "USD", "美元": "USD", "美金": "USD",
  "€": "EUR", EUR: "EUR", "欧元": "EUR", "£": "GBP", GBP: "GBP", "英镑": "GBP",
  CNY: "CNY", RMB: "CNY", "人民币": "CNY", "日元": "JPY", JPY: "JPY", "港元": "HKD", "HK$": "HKD"
};
const scale: Record<string, number> = {
  k: 3, thousand: 3, "千": 3, "万": 4, m: 6, million: 6, "百万": 6, "千万": 7,
  "亿": 8, b: 9, bn: 9, billion: 9, "十亿": 9
};
const monthNames = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const months = new Map(monthNames.flatMap((name, index) => [[name, index + 1], [name.slice(0, 3), index + 1]] as const));
const counts = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];

// 保留币种和百分号，换算金额时把十进制小数点平移，避免浮点舍入或子串命中。
export function numberTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  // 月份与年份同时匹配，不能把 November 2024 的 11 借给其他年份或样本量。
  const clean = text
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/％/g, "%")
    .replace(/(\d+(?:\.\d+)?)\s*[-–—]\s*(?=\d+(?:\.\d+)?\s*%)/g, "$1%–")
    .replace(/\btwenty-(one|two|three|four|five|six|seven|eight|nine)(?=\s+(?:patients|participants|eyes|studies)\b)/gi,
      (_, units) => String(20 + counts.indexOf(units.toLowerCase())))
    .replace(/\b([a-z]+)\.?\s+(?:(\d{1,2}),?\s+)?((?:19|20)\d{2})\b/gi, (value, name, day, year) => {
      const month = months.get(name.toLowerCase());
      if (!month) return value;
      tokens.add(year + "-" + month);
      if (day) tokens.add(year + "-" + month + "-" + Number(day));
      return year;
    })
    .replace(/((?:19|20)\d{2})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?/g, (_, year, month, day) => {
      tokens.add(year + "-" + Number(month));
      if (day) tokens.add(year + "-" + Number(month) + "-" + Number(day));
      return year;
    })
    .replace(/\b([a-z]+)(?=\s+(?:comparative clinical studies|studies|examiners?|measurements?|patients?|participants?|eyes?|months?|weeks?|years?|days?|centers?|groups?|hospitals?|devices?|\d+-minute sessions?|supervised machine learning models?)\b)/gi, (name) => {
      const n = counts.indexOf(name.toLowerCase());
      return n < 0 ? name : String(n);
    });
  const amounts = /(?:(US\$|HK\$|[$€£]|USD|EUR|GBP|CNY|JPY|RMB|人民币)\s*)?(\d+(?:\.\d+)?)\s*(thousand|million|billion|bn|[kmb](?![a-z])|十亿|千万|百万|[千亿万])?\s*(美元|美金|欧元|英镑|人民币|日元|港元|USD|EUR|GBP|CNY|JPY|RMB|%)?/gi;
  for (const [, prefix, digits, magnitude, suffix] of clean.matchAll(amounts)) {
    const unit = currency[(prefix || suffix || "").toUpperCase()];
    const shift = unit ? scale[magnitude?.toLowerCase()] ?? 0 : 0;
    const [integer, fraction = ""] = digits.split(".");
    const whole = (integer + fraction.slice(0, shift).padEnd(shift, "0")).replace(/^0+(?=\d)/, "");
    const decimals = fraction.slice(shift).replace(/0+$/, "");
    tokens.add((unit ?? "") + whole + (decimals ? "." + decimals : "") + (suffix === "%" ? "%" : ""));
  }
  return tokens;
}

export function unsupportedNumbers(writing: string, sourceText: string): string[] {
  const source = numberTokens(sourceText);
  return [...numberTokens(writing)].filter((token) => !source.has(token));
}

type FactSource = Pick<Item, "sourceId" | "sourceType" | "extra">;

// 检查原文可直接验证的矛盾。对疗效的提问、研究目的与假设不能当成疗效断言。
const trialOutcome = /(?:结果|研究|试验|数据)(?:已)?(?:表明|显示|证实|证明|发现)|达到(?:了)?(?:主要|首要)终点|显著(?:降低|减少|提高|改善|延长|缩短)|(?:已|被)(?:证实|证明)(?:安全|有效|可)|疗效确切|验证了(?:其)?(?:安全性|有效性|疗效)|(?:有效|成功)(?:降低|减少|提高|改善|延长|缩短)/;
const firstProcedure = /(?:已(?:经)?|成功|完成(?:了)?|实施(?:了)?)(?:全球|世界|国内)?首(?:次|例|位|名)(?:人体|患者|受试者)?[^，。；！？]{0,12}(?:植入|治疗|手术)|首(?:次|例|位|名)(?:人体|患者|受试者)?[^，。；！？]{0,12}(?:植入|手术)(?:已(?:经)?)?(?:完成|成功)/;
const firstProcedureEvidence = /\b(?:first (?:patient|participant|subject) (?:has been |was )?(?:treated|implanted|underwent)|(?:performed|completed) (?:the )?first (?:human )?(?:implantation|surgery|procedure))\b/i;
const prospective = /若|如果|假如|预计|有望|假设|是否|能否|旨在|计划|拟(?:开展|完成|实施)|尚待|仍待|未(?:能|达到|被|报告|发现|证实|证明|显示|获|完成|开始|招募|入组)|没有|并非|而非|无显著/;
const unsupportedApproval = /\b(?:not (?:yet )?(?:approved|cleared)|failed to (?:obtain|receive)|pending (?:FDA )?approval|seeks? (?:FDA )?(?:approval|clearance))\b|尚未获批|未获批准|未获许可/i;
const positiveApproval = /(?:已经|已|正式)?(?:获批|获准上市|获(?:得)?(?:美国)?\s*FDA\s*(?:批准|许可|放行)|获(?:得)?\s*CE\s*(?:标志|认证))/i;

export function factErrors(item: FactSource, writing: NonNullable<Judgment["writing"]>, sourceText: string): string[] {
  const errors: string[] = [];
  const text = [writing.titleZh, writing.summaryZh, writing.whyItMatters].join("\n");
  const numbers = unsupportedNumbers(text, sourceText);
  if (numbers.length) errors.push("中文稿数字无原文依据: " + numbers.join(","));

  // 保留英文专名原样。临床缩写和普通计量单位不按公司名处理。
  const words = new Set(sourceText.toLowerCase().match(/[a-z][a-z0-9]*/g));
  const names = text.match(/\b[A-Z][a-z][a-zA-Z0-9]{2,}\b|\b[A-Z][A-Z0-9]{2,}\b(?=\s*(?:公司|集团|宣布|融资|收购|并购))/g) ?? [];
  const invented = [...new Set(names.filter((name) => !words.has(name.toLowerCase())))];
  if (invented.length) errors.push("英文专名无原文依据: " + invented.join(","));

  const claims = text.split(/[，。；！？\n]/).filter((clause) => !prospective.test(clause));
  const trialRegistration = (item.sourceId === "ctgov" || item.sourceType === "clinical_trial_registry") && item.extra?.stream !== "results_posted";
  if (trialRegistration && claims.some((claim) => trialOutcome.test(claim))) errors.push("试验登记或招募状态被写成疗效结果");
  if (trialRegistration && !firstProcedureEvidence.test(sourceText) && claims.some((claim) => firstProcedure.test(claim))) {
    errors.push("试验登记缺少已完成首例手术的依据");
  }
  if (trialRegistration && item.extra?.overallStatus === "NOT_YET_RECRUITING"
      && claims.some((claim) => /(?:已(?:经)?|正在|开始|完成)(?:启动|开始|完成)?(?:招募|入组|纳入)|首例(?:患者|受试者)?(?:已经|已)?入组/.test(claim))) {
    errors.push("尚未招募的登记被写成已招募或入组");
  }
  const approvalClaims = /\bcleared but not approved\b/i.test(sourceText) ? claims.map((s) => s.replaceAll("获准上市", "")) : claims;
  if (unsupportedApproval.test(sourceText) && approvalClaims.some((claim) => positiveApproval.test(claim))) errors.push("将待审批或未获批写成获批");
  if (/\b(?:did not meet|failed to (?:meet|achieve)|missed) (?:its |the )?primary end ?point\b|未达到主要终点/i.test(sourceText)
      && claims.some((claim) => /达到(?:了)?主要终点/.test(claim))) errors.push("主要终点结论与原文矛盾");
  if (/\b(?:no (?:statistically )?significant (?:benefit|improvement|difference)|did not (?:significantly )?improve)\b|无显著改善/i.test(sourceText)
      && claims.some((claim) => /(?:显著|明显)改善|改善了|改善显著|具有显著疗效/.test(claim))) errors.push("改善结论与原文否定表述矛盾");
  return errors;
}
