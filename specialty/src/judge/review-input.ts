// 只压缩发给校对模型的材料。原始行号、引文、摘要哈希与本地核验仍以完整归档为准。
import type { Candidate } from "../compose/index.ts";
import type { Selection } from "../lib/config.ts";
import type { DepthContext } from "./depth-evidence.ts";
import { numberTokens } from "./evidence.ts";

type Limits = NonNullable<Selection["budget"]["reviewContext"]>;
type Draft = { title: string; paragraphs: string[] };
type Line = DepthContext["source"][number];

// 这些行即使初稿未提及，也可能推翻其结论。不能只找支持初稿的数字。
const qualifier = /\b(?:no|not|never|failed|however|although|unlike|without|pending|conditional|subject to|up to|milestones?|option|contingent|limitations?|investigational|contraindications?|adverse|recall|withdrawn|terminated|suspend\w*|correction|corrected|retracted|non[- ]?inferior\w*|versus|compared (?:with|to)|end ?points?)\b|未获|仍未|尚未|并未|不代表|不等于|不良事件|主要终点|观察性|对照组|仅限|前提|有条件|上限|最高|目标|里程碑|选择权|终止|召回|更正|撤回/i;
const action = /\b(?:acqui(?:re[ds]?|sition)|merger|approv(?:ed|al)|clear(?:ed|ance)|CE mark\w*|proceeds|co-led by|distribution rights|approved indication|indicated for|designed to|used to|to treat|assist(?:s|ed)?|enables?|enroll\w*|randomi[zs]ed|implantation)\b|达成协议|收购|已交付|装机|已进入|获准|获批|许可|注册证|适应证|入组|招募|可行性研究/i;
const clean = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

function phrases(text: string, length: number) {
  const s = clean(text);
  const parts = new Set<string>();
  for (let i = 0; i + length <= s.length; i++) parts.add(s.slice(i, i + length));
  return (line: string) => {
    const value = clean(line);
    for (let i = 0; i + length <= value.length; i++) if (parts.has(value.slice(i, i + length))) return true;
    return false;
  };
}

function evidenceLines(ctx: DepthContext, candidate: Candidate, text: string, limits: Limits): Line[] {
  // 学术摘要、试验登记与监管记录一律完整保留。媒体与公司稿按完整句选材。
  const type = candidate.raw?.sourceType;
  if (type !== "industry_media" && type !== "company_source") return ctx.source;
  const opening = (ctx.primary?.facts.length ?? 0) + limits.openingLines;
  const matches = phrases(candidate.evidence, limits.matchChars);
  const literal = phrases(text.replace(/[a-z0-9]+/gi, " "), limits.matchChars);
  const numbers = numberTokens(text);
  const keep = new Set<number>();
  for (const { id, text: line, source } of ctx.source) {
    if (source === "核对" || id <= opening || qualifier.test(line) || action.test(line)
      || matches(line) || literal(line) || [...numberTokens(line)].some(n => numbers.has(n))) {
      keep.add(id);
      // 被英文缩写、日期切开的短句与相邻句共同提供主体和动作。
      const prev = ctx.lines[id - 2];
      if (prev && prev.length <= limits.fragmentChars) keep.add(id - 1);
      if (line.length <= limits.fragmentChars) keep.add(id + 1);
    }
  }
  // 英文公司与设备名必须在选中原句中可见。跨句归属不清时交回整份材料。
  const names = text.match(/[A-Za-z][A-Za-z0-9-]+/g) ?? [];
  const rows = ctx.source.filter(row => keep.has(row.id));
  const visible = rows.map(row => row.text).join("\n").toLowerCase();
  if (names.some(n => !visible.includes(n.toLowerCase()) && ctx.lines.some(s => s.toLowerCase().includes(n.toLowerCase())))) return ctx.source;
  return rows;
}

export function reviewInput(ctx: DepthContext, candidate: Candidate, draft: Draft, limits?: Limits, full = false) {
  const { title, paragraphs } = draft;
  const text = [title, ...paragraphs].join("\n");
  const rows = limits && !full ? evidenceLines(ctx, candidate, text, limits) : ctx.source;
  // 同一来源一组，省去每行重复的 JSON 字段。保留原始编号，绝不把节选行重新编号。
  const sources: Record<string, Record<number, string>> = {};
  for (const row of rows) (sources[row.source] ??= {})[row.id] = row.text;
  const input = JSON.stringify({ sources: limits ? sources : ctx.source, title, paragraphs });
  return { input, ids: new Set(rows.map(row => row.id)) };
}
