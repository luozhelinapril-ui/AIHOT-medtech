// 把结构化日报渲染成 Markdown：公众号版（给读者）和内部版（给 ZL：分数、落选边缘、信源健康、用量）。
// 公众号正文里的外链点不了，所以每条只标“来源 · 日期 [编号]”，完整链接集中放在文末。
import type { HealthRecord, Item, Judgment } from "../lib/types.ts";
import { bjWeekday } from "../lib/time.ts";
import type { Edition, Entry } from "./index.ts";
import { describeScope } from "./scope.ts";
import type { FeedbackEvent } from "../lib/types.ts";
import { STAGE_TEXT, type Diagnosis } from "../judge/missed.ts";

const cnDate = (day: string) => `${Number(day.slice(0, 4))}年${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
const cnShort = (iso: string) => {
  const bj = new Date(new Date(iso).getTime() + 8 * 3600_000).toISOString();
  return `${Number(bj.slice(5, 7))}月${Number(bj.slice(8, 10))}日 ${bj.slice(11, 16)}`;
};
const mdDate = (d: string | null) => (d ? `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日` : "日期不详");

function sourceLine(e: Entry): string {
  const also = e.alsoReportedBy.length ? `；另见 ${e.alsoReportedBy.map((a) => a.sourceName).join("、")}` : "";
  return `来源：${e.sourceName} · ${mdDate(e.date)} [${e.n}]${also}`;
}

function entryBlock(e: Entry, heading: string): string {
  const label = e.label === "进展" ? "【进展】" : "";
  return [
    `${heading} ${label}${e.titleZh}`,
    "",
    e.summaryZh,
    "",
    `**为什么值得关注**：${e.whyItMatters}`,
    "",
    `*${sourceLine(e)}*`,
  ].join("\n");
}

/** 刊物正文：公众号版与内部版共用。 */
function renderBody(ed: Edition, headingLevel = 2): string[] {
  const h = "#".repeat(headingLevel);
  const out: string[] = [];
  out.push(`> ${ed.lede}`, "");
  if (ed.headline) {
    out.push(`${h} 头条`, "", entryBlock(ed.headline, `${h}#`), "");
    let i = 1;
    for (const s of ed.sections) {
      if (s.entries.length === 0) continue;
      out.push(`${h} ${s.name}`, "");
      for (const e of s.entries) out.push(entryBlock(e, `${h}# ${i++}.`), "");
    }
  }
  if (ed.flash.length) {
    out.push(`${h} 快讯`, "");
    for (const e of ed.flash) out.push(`- ${e.flashZh}（${e.sourceName} [${e.n}]）`);
    out.push("");
  }
  if (ed.references.length) {
    out.push("---", "", `${h}# 参考链接`, "");
    for (const r of ed.references) out.push(`[${r.n}] ${r.sourceName}：${r.url}  `);
    out.push("");
  }
  return out;
}

export function renderWechat(ed: Edition): string {
  const out: string[] = [`# ${ed.title}｜${cnDate(ed.day)} ${bjWeekday(ed.day)}`, "", ...renderBody(ed)];
  out.push(`*覆盖时段：${cnShort(ed.window.start)} – ${cnShort(ed.window.end)}（北京时间）。本日报由 AI 自动采集、筛选与编写，内容以原文为准。*`, "");
  return out.join("\n");
}

export interface InternalContext {
  windowItems: Item[];
  judgments: Map<string, Judgment>;
  health: HealthRecord[];
  emerging: Array<{ term: string; count: number; sourceTypes: string[]; lastDay: string }>;
  usage: { calls: number; costCny: number; inputTokens: number; outputTokens: number };
  usageYesterday: { calls: number; costCny: number; inputTokens: number; outputTokens: number };
  feedback?: FeedbackEvent[];
  diagnoses?: Diagnosis[];
  examples?: { current: string; scored: number; withExamples: number };
}

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderInternal(ed: Edition, ctx: InternalContext): string {
  const out: string[] = [];
  const s = ed.stats;
  out.push(`# 内部版｜${ed.title} ${ed.day}`, "");
  out.push(`生成于 ${cnShort(ed.generatedAt)}（北京时间）｜导语：${ed.ledeBy === "model" ? "模型撰写（已通过防编造校验）" : "模板"}`, "");
  out.push(`${ed.scope.mode === "catch_up" ? "⚠️ " : ""}**本期范围**：${describeScope(ed.scope, cnShort)}。`, "");
  if (ed.alerts?.length) {
    out.push("## ⚠️ 告警", "");
    for (const a of ed.alerts) out.push(`- ${a.level === "error" ? "❌" : "⚠️"} ${a.message}`);
    out.push("");
  }
  out.push("## 一、刊物正文（与公众号版相同）", "", ...renderBody(ed, 3));
  out.push("## 二、运行数字", "");
  out.push(`- 本期范围内采集 ${s.collected} 条 → 已判断 ${s.judged}（预筛拦下 ${s.blocked}）→ 过门槛 ${s.passed}`);
  out.push(`- 见报：正文 ${s.body}（含头条）、快讯 ${s.flash}；同一事件合并 ${s.duplicates} 条，近期报过而跳过 ${s.repeats} 条${s.unjudged ? `；范围内未判断 ${s.unjudged} 条` : ""}`);
  out.push(`- 模型用量：今天 ${ctx.usage.calls} 次、约 ${ctx.usage.costCny.toFixed(2)} 元；昨天 ${ctx.usageYesterday.calls} 次、约 ${ctx.usageYesterday.costCny.toFixed(2)} 元（估算）`, "");

  out.push("## 三、信源健康（最近两天）", "", "| 信源 | 状态 | 运行 | 失败 | 新增 | 最近的错误 |", "|---|---|---:|---:|---:|---|");
  const bySource = new Map<string, HealthRecord[]>();
  for (const h of ctx.health) bySource.set(h.sourceId, [...(bySource.get(h.sourceId) ?? []), h]);
  for (const [id, rows] of bySource) {
    const failed = rows.filter((r) => !r.ok).length;
    const lastErr = [...rows].reverse().find((r) => r.errors.length)?.errors[0] ?? "";
    out.push(`| ${id} | ${rows[0]!.status} | ${rows.length} | ${failed ? `**${failed}**` : 0} | ${rows.reduce((a, r) => a + r.new, 0)} | ${esc(lastErr).slice(0, 120)} |`);
  }
  out.push("");

  const all = [...(ed.headline ? [ed.headline] : []), ...ed.sections.flatMap((x) => x.entries), ...ed.flash];
  out.push("## 四、见报条目的分数", "", "| # | 位置 | 分数（两次） | 门槛 | 来源 | 标题 | 评分理由 |", "|---:|---|---|---:|---|---|---|");
  for (const e of all) {
    const where = e === ed.headline ? "头条" : ed.flash.includes(e) ? "快讯" : `正文${e.label ? `·${e.label}` : ""}`;
    out.push(`| ${e.n} | ${where} | ${e.avgScore}（${e.scores?.join("/") ?? ""}） | ${e.threshold} | ${e.sourceName} | [${esc(e.titleZh)}](${e.url}) | ${esc(e.scoreWhy?.[0] ?? "")} |`);
  }
  out.push("");

  const used = new Set(all.map((e) => e.itemId));
  const merged = new Set(all.flatMap((e) => e.alsoReportedBy.map((a) => a.url)));
  const near = ctx.windowItems
    .map((i) => ({ i, j: ctx.judgments.get(i.id) }))
    .filter((x) => x.j?.avgScore !== undefined && !used.has(x.i.id) && !merged.has(x.i.url))
    .sort((a, b) => b.j!.avgScore! - a.j!.avgScore!)
    .slice(0, 15);
  out.push("## 五、差一点入选（分数最高的未见报条目）", "", "看到应该入选的，在反馈页点“漏了”或改分。", "", "| 分数 | 门槛 | 来源 | 标题 | 评分理由 |", "|---:|---:|---|---|---|");
  for (const { i, j } of near) out.push(`| ${j!.avgScore} | ${j!.threshold} | ${i.sourceName} | [${esc(j!.writing?.titleZh ?? i.title)}](${i.url}) | ${esc(j!.scoreWhy?.[0] ?? "")} |`);
  out.push("");

  const trials = ctx.windowItems.filter((i) => i.sourceType === "clinical_trial_registry")
    .map((i) => ({ i, j: ctx.judgments.get(i.id) }))
    .filter((x) => ["企业发起", "医院/学术发起·企业参与"].includes(x.j?.structure?.sponsorType ?? (x.i.extra as any)?.sponsorType));
  out.push("## 六、企业发起/参与的器械试验（候选范围内全部）", "", "| 事件 | 发起方 | 类型 | 分数 | 预筛 | 标题 |", "|---|---|---|---:|---|---|");
  for (const { i, j } of trials) {
    const x = (i.extra ?? {}) as any;
    out.push(`| ${x.stream} | ${esc(x.leadSponsor?.name ?? "")} | ${j?.structure?.sponsorType ?? x.sponsorType} | ${j?.avgScore ?? "未判断"} | ${j?.prefilter.verdict ?? ""} | [${esc(i.title)}](${i.url}) |`);
  }
  if (trials.length === 0) out.push("| — | — | — | — | — | 无 |");
  out.push("");

  out.push("## 七、新兴术语（8 周内 ≥10 次、≥2 种信源类型）", "");
  if (ctx.emerging.length === 0) out.push("暂无达到阈值的新术语。");
  for (const t of ctx.emerging) out.push(`- **${t.term}**：${t.count} 次，信源类型 ${t.sourceTypes.join("、")}，最近 ${t.lastDay}（建议：收录为关注方向？）`);
  out.push("");

  // 反馈与诊断（W3）
  out.push("## 八、反馈与诊断（最近 7 天）", "");
  const fbs = ctx.feedback ?? [];
  if (ctx.examples) {
    out.push(ctx.examples.current === "none"
      ? "- 参考示例：还没有可用的人工判断，打分时不带示例。"
      : `- 参考示例：当前版本 ${ctx.examples.current}（最近 8 条人工判断）；本期范围内打分 ${ctx.examples.scored} 条，其中 ${ctx.examples.withExamples} 条带着示例打分。`);
  }
  const count = (a: string) => fbs.filter((e) => e.action === a).length;
  out.push(`- 收到反馈 ${fbs.length} 条：👍 ${count("up")}、👎 ${count("down")}、改分 ${count("rescore")}、漏了 ${count("missed")}`, "");
  const disagree = fbs.filter((e) => (e.action === "down" && e.snapshot?.selected) || (e.action === "rescore" && Math.abs((e.score ?? 0) - (e.snapshot?.avgScore ?? 0)) >= 15));
  if (disagree.length) {
    out.push("**你和系统意见不一致的**（W4 校准评分标准的依据）：", "", "| 时间 | 条目 | 系统分 | 你的判断 | 说明 |", "|---|---|---:|---|---|");
    for (const e of disagree) out.push(`| ${e.timestamp.slice(5, 16).replace("T", " ")} | ${esc(e.snapshot?.titleZh ?? e.url ?? "")} | ${e.snapshot?.avgScore ?? "—"} | ${e.action === "down" ? "👎" : `改为 ${e.score}`} | ${esc(e.note ?? "")} |`);
    out.push("");
  }
  const dx = ctx.diagnoses ?? [];
  if (dx.length) {
    out.push("**“漏了”诊断**：", "", "| 链接 | 卡在哪一步 | 说明 | 按现在的标准 |", "|---|---|---|---|");
    for (const d of dx) {
      const re = d.rejudge ? (d.rejudge.verdict === "BLOCK" ? "预筛拦下" : `${d.rejudge.avgScore} 分 / 门槛 ${d.rejudge.threshold}`) : "—";
      out.push(`| [${esc(d.title ?? d.url).slice(0, 50)}](${d.url}) | ${STAGE_TEXT[d.stage]} | ${esc(d.detail).slice(0, 80)} | ${re} |`);
    }
    out.push("");
  }

  // 全部候选：系统看到了什么、各自的结论
  const rows = ctx.windowItems.map((i) => ({ i, j: ctx.judgments.get(i.id) }));
  const rank = (x: { j?: Judgment }) => x.j?.avgScore ?? (x.j ? -1 : -2);
  rows.sort((a, b) => rank(b) - rank(a));
  const status = (x: { i: Item; j?: Judgment }) => {
    if (used.has(x.i.id)) return "见报";
    if (merged.has(x.i.url)) return "已合并";
    if (!x.j) return "未判断";
    if (x.j.prefilter.verdict === "BLOCK") return "预筛拦下";
    return x.j.passed ? "过门槛未用" : "未过门槛";
  };
  out.push(`## 九、全部候选（${rows.length} 条，按分数）`, "", "只列本期范围内的条目。“未判断”通常是超过了信源的每日上限，或判断时模型出错（下次会重试）。", "");
  out.push("| 分数 | 结论 | 来源 | 标题 | 理由 |", "|---:|---|---|---|---|");
  for (const x of rows) {
    const title = x.j?.writing?.titleZh || x.i.title;
    const why = x.j?.prefilter.verdict === "BLOCK" ? x.j.prefilter.reason ?? "" : x.j?.scoreWhy?.[0] ?? "";
    out.push(`| ${x.j?.avgScore ?? "—"} | ${status(x)} | ${x.i.sourceName} | [${esc(title).slice(0, 80)}](${x.i.url}) | ${esc(why).slice(0, 60)} |`);
  }
  out.push("");
  return out.join("\n");
}
