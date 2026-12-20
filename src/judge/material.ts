// 把一条 Item 整理成给模型看的材料文本。打分时不给来源名称和分级（避免因名气加分）。
import type { Item } from "../lib/types.ts";
import { truncate } from "../lib/text.ts";

const KIND: Record<Item["sourceType"], string> = {
  clinical_trial_registry: "临床试验登记（ClinicalTrials.gov）",
  academic: "学术论文",
  industry_media: "行业媒体报道",
  company_source: "企业官方发布",
  regulatory_database: "监管数据库记录",
};

const STREAM: Record<string, string> = { new_registration: "新注册的试验", status_change: "试验状态变化", results_posted: "试验结果首次发布" };

export function renderMaterial(item: Item, opts: { withSource?: boolean; maxBody?: number } = {}): string {
  const extra = (item.extra ?? {}) as Record<string, any>;
  const lines = [`材料类型：${item.sourceType === "academic" && item.sourceId !== "pubmed" ? "学术期刊动态" : KIND[item.sourceType]}`];
  if (opts.withSource) lines.push(`来源：${item.sourceName}`);
  if (item.publishedAt) lines.push(`日期：${item.publishedAt.slice(0, 10)}`);
  if (extra.stream) {
    lines.push(`事件：${STREAM[extra.stream] ?? extra.stream}${extra.stream === "status_change" ? `（${extra.statusBefore} → ${extra.overallStatus}）` : ""}`);
  }
  if (extra.journal) lines.push(`期刊：${extra.journal}`);
  if (extra.pubTypes?.length) lines.push(`文献类型：${extra.pubTypes.join("、")}`);
  if (extra.affiliations?.length) lines.push(`作者单位：${extra.affiliations.slice(0, 3).join(" | ")}`);
  lines.push(`标题：${item.title}`);
  const text = item.body || item.summary || "";
  if (text) lines.push("", "正文：", truncate(text, opts.maxBody ?? 4000));
  return lines.join("\n");
}
