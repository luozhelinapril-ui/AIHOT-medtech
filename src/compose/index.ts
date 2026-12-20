// 日报编排：按规则选稿、归并同一事件、分栏，导语由模型写并做防编造校验。
// 输出三份：结构化 JSON（正本）、公众号版 Markdown、内部版 Markdown。
import { existsSync } from "node:fs";
import { loadSelection, loadTaxonomy } from "../lib/config.ts";
import { readJson, readJsonl, writeJson, writeText } from "../lib/jsonl.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { addDays, daysBetween } from "../lib/time.ts";
import type { HealthRecord, Item, Judgment } from "../lib/types.ts";
import { callJson } from "../judge/llm.ts";
import { loadPrompt } from "../judge/prompts.ts";
import { readJudgments, readRawItems } from "../judge/index.ts";
import { emergingTerms } from "../judge/terms.ts";
import { todayUsage } from "../judge/llm.ts";
import { eventRef, ruleRelation, type EventRef } from "./similar.ts";
import { editionScope, inScope, type Scope } from "./scope.ts";
import { renderInternal, renderWechat } from "./render.ts";
import { computeAlerts, type Alert } from "../ops/alerts.ts";
import { readDiagnoses } from "../judge/missed.ts";
import { examplesText } from "../judge/index.ts";
import { shortHash } from "../lib/ids.ts";
import type { FeedbackEvent } from "../lib/types.ts";

export interface Entry {
  n: number;                    // 参考链接编号
  itemId: string;
  sourceId: string;
  sourceName: string;
  url: string;
  date: string | null;          // 原文日期 YYYY-MM-DD
  titleZh: string;
  summaryZh: string;
  whyItMatters: string;
  flashZh: string;
  avgScore: number;
  scores?: [number, number];
  scoreWhy?: [string, string];
  threshold: number;
  tier: string;
  eventType: string;
  section: string;
  companies: string[];
  sponsorType?: string | null;
  label?: "进展" | "补位";       // 进展：之前报过的事件有新进展；补位：未过门槛、为凑足正文最少条数补入
  alsoReportedBy: Array<{ sourceName: string; url: string }>;
}

export interface Edition {
  day: string;
  title: string;
  /** 本期实际覆盖的时段（= scope.discoveryFrom 至 scope.until）。发布侧读取它，字段保留（日报 JSON 是对发布侧的接口，只加不改）。 */
  window: { start: string; end: string };
  scope: Scope;                 // 本期收录范围（见 scope.ts）
  generatedAt: string;
  lede: string;
  ledeBy: "model" | "template";
  headline: Entry | null;
  sections: Array<{ key: string; name: string; entries: Entry[] }>;
  flash: Entry[];
  references: Array<{ n: number; url: string; sourceName: string }>;
  stats: Record<string, number>;
  /** 编排时的告警（ops/alerts.ts）：只用于内部版，发布侧不需要读。 */
  alerts?: Alert[];
}

/** used=false：编排时考虑过但没有用上（之后不再作为候选，也不参与“报过”判断）。 */
interface ReportedRow extends EventRef { day: string; used?: boolean }
type Reported = Record<string, ReportedRow>;

interface Candidate { item: Item; j: Judgment; ref: EventRef; label?: Entry["label"]; also: Entry["alsoReportedBy"] }

const tierRank: Record<string, number> = { T1: 0, T1_5: 1, T2: 2 };

function itemTime(item: Item): number {
  return new Date(item.dateOnly || !item.publishedAt ? item.collectedAt : item.publishedAt).getTime();
}

async function relation(a: EventRef, b: EventRef, useModel: boolean): Promise<"same" | "followup" | "different"> {
  const r = ruleRelation(a, b);
  if (r !== "ask") return r;
  if (!useModel) return "different";
  try {
    const prompt = loadPrompt("same-event");
    const show = (x: EventRef) => `标题：${x.title}\n中文标题：${x.titleZh ?? ""}\n摘要：${x.summaryZh ?? ""}\n公司：${x.companies.join("、")}`;
    const res = await callJson<{ relation: string }>("sameEvent", [
      { role: "system", content: prompt.text },
      { role: "user", content: `材料 A：\n${show(a)}\n\n材料 B：\n${show(b)}` },
    ], { temperature: 0, maxTokens: 50 });
    return res.data.relation === "same" || res.data.relation === "followup" ? res.data.relation : "different";
  } catch {
    return "different";
  }
}

/** 导语里出现的拉丁字母名称和关键数字，必须都能在条目里找到；否则不用模型写的导语。 */
export function ledeIsGrounded(lede: string, sourceText: string): boolean {
  const hay = sourceText.toLowerCase();
  const names = lede.match(/[A-Za-z][A-Za-z0-9\-.&']*[A-Za-z0-9]/g) ?? [];
  const numbers = lede.match(/\d+(?:\.\d+)?%?/g)?.filter((n) => n.length >= 3 || /[.%]/.test(n)) ?? [];
  return [...names, ...numbers].every((t) => hay.includes(t.toLowerCase()));
}

function templateLede(headline: Entry | null, sections: Edition["sections"]): string {
  if (!headline) return "今日暂无达到入选标准的外科器械动态。";
  const others = sections.filter((s) => s.entries.length).map((s) => `${s.name} ${s.entries.length} 条`);
  return `今日头条：${headline.titleZh}。${others.length ? `另有${others.join("、")}。` : ""}`;
}

export async function composeEdition(day: string, opts: { useModel?: boolean; dryRun?: boolean; now?: Date; only?: string[] } = {}): Promise<Edition> {
  const useModel = opts.useModel ?? true;
  const sel = loadSelection();
  const tax = loadTaxonomy();
  const generatedAt = opts.now ?? new Date();
  const scope = editionScope(generatedAt, day);
  const reportedFile = paths.state("reported.json");
  const reported = readJson<Reported>(reportedFile, {});
  const draftOnly = new Set(sel.edition.draftOnlyDays);
  const recentReported = Object.values(reported).filter((r) => !draftOnly.has(r.day) && r.used !== false && r.day >= addDays(day, -sel.report.repeatWindowDays) && r.day < day);

  // 候选：在本期范围内（scope.ts）、判断过且写好了文案、没在别的期次用过
  // only：ZL 指定条目（W10），不受范围、门槛、写过没用过的限制，也不做同一事件归并
  const only = opts.only?.length ? new Set(opts.only) : null;
  const judgments = new Map(readJudgments(day, 7).map((j) => [j.itemId, j]));
  const pool: Candidate[] = [];
  const windowItems: Item[] = [];
  for (const item of readRawItems(day, 5)) {
    if (only ? !only.has(item.id) : !inScope(item, scope)) continue;
    windowItems.push(item);
    const j = judgments.get(item.id);
    if (!j || !j.writing) continue;
    const priorDay = reported[item.id]?.day;
    const previouslyConsidered = priorDay && priorDay !== day && !draftOnly.has(priorDay);
    if (!only && (previouslyConsidered || (j.avgScore ?? 0) < sel.writeFloor)) continue;
    pool.push({ item, j, ref: eventRef(item, j), also: [] });
  }
  pool.sort((a, b) => (b.j.avgScore! - a.j.avgScore!) || (tierRank[a.item.tier]! - tierRank[b.item.tier]!) || (itemTime(b.item) - itemTime(a.item)));

  // 归并：同一事件只留分数最高的一条，其他来源挂在它下面；最近几期报过的同一事件不再出现
  const accepted: Candidate[] = [];
  let duplicates = 0;
  let repeats = 0;
  if (only) {
    accepted.push(...pool);
  } else {
    outer: for (const c of pool) {
      for (const prev of recentReported) {
        const rel = await relation(c.ref, prev, useModel);
        if (rel === "same") { repeats++; continue outer; }
        if (rel === "followup") c.label = "进展";
      }
      for (const a of accepted) {
        if ((await relation(c.ref, a.ref, useModel)) === "same") {
          a.also.push({ sourceName: c.item.sourceName, url: c.item.url });
          duplicates++;
          continue outer;
        }
      }
      accepted.push(c);
    }
  }

  // 版面：头条 → 正文（同一信源最多 N 条）→ 不足最少条数时用接近门槛的补位 → 快讯
  const passed = accepted.filter((c) => c.j.passed);
  const fillers = accepted.filter((c) => !c.j.passed);
  const perSource = new Map<string, number>();
  const take = (c: Candidate) => perSource.set(c.item.sourceId, (perSource.get(c.item.sourceId) ?? 0) + 1);
  const room = (c: Candidate) => (perSource.get(c.item.sourceId) ?? 0) < sel.report.maxPerSourceInBody;
  const body: Candidate[] = [];
  const rest: Candidate[] = [];
  if (only) {
    body.push(...accepted);
  } else {
    for (const c of passed) {
      if (body.length < sel.report.headline + sel.report.bodyMax && room(c)) { body.push(c); take(c); } else rest.push(c);
    }
    for (const c of fillers) {
      if (body.length < sel.report.headline + sel.report.bodyMin && room(c)) { c.label = c.label ?? "补位"; body.push(c); take(c); } else rest.push(c);
    }
  }
  rest.sort((a, b) => b.j.avgScore! - a.j.avgScore!);
  const flash = rest.slice(0, sel.report.flashMax);

  // 编号与参考链接
  let n = 0;
  const references: Edition["references"] = [];
  const toEntry = (c: Candidate): Entry => {
    const eventType = c.j.structure?.eventType ?? "research";
    const section = Object.entries(tax.sections).find(([, s]) => s.eventTypes.includes(eventType))?.[0] ?? "research";
    const entry: Entry = {
      n: ++n, itemId: c.item.id, sourceId: c.item.sourceId, sourceName: c.item.sourceName, url: c.item.url,
      date: c.item.publishedAt?.slice(0, 10) ?? null,
      titleZh: c.j.writing!.titleZh, summaryZh: c.j.writing!.summaryZh, whyItMatters: c.j.writing!.whyItMatters, flashZh: c.j.writing!.flashZh,
      avgScore: c.j.avgScore!, scores: c.j.scores, scoreWhy: c.j.scoreWhy, threshold: c.j.threshold!, tier: c.item.tier,
      eventType, section, companies: c.j.structure?.companies ?? [], sponsorType: c.j.structure?.sponsorType ?? null,
      ...(c.label ? { label: c.label } : {}), alsoReportedBy: c.also,
    };
    references.push({ n: entry.n, url: entry.url, sourceName: entry.sourceName });
    return entry;
  };
  const headline = body[0] ? toEntry(body[0]) : null;
  const bodyEntries = body.slice(1).map(toEntry);
  const sections = sel.report.sections.map((key) => ({
    key, name: tax.sections[key]?.name ?? key,
    entries: bodyEntries.filter((e) => e.section === key),
  }));
  const flashEntries = flash.map(toEntry);

  // 导语
  let lede = templateLede(headline, sections);
  let ledeBy: Edition["ledeBy"] = "template";
  if (useModel && headline) {
    try {
      const all = [headline, ...bodyEntries];
      const input = all.map((e, i) => `${i === 0 ? "【头条】" : "-"} ${e.titleZh}\n  ${e.summaryZh}`).join("\n");
      const res = await callJson<{ lede: string }>("lede", [
        { role: "system", content: loadPrompt("lede").text },
        { role: "user", content: input },
      ], { temperature: 0.4, maxTokens: 300 });
      const sourceText = all.map((e) => `${e.titleZh} ${e.summaryZh} ${e.whyItMatters} ${e.companies.join(" ")}`).join(" ");
      if (res.data.lede && ledeIsGrounded(res.data.lede, sourceText)) { lede = res.data.lede.trim(); ledeBy = "model"; }
      else log.warn("[compose] 模型写的导语出现了条目里没有的名字或数字，改用模板导语");
    } catch (err) {
      log.warn(`[compose] 导语生成失败，改用模板：${(err as Error).message}`);
    }
  }

  const windowJudged = windowItems.map((i) => judgments.get(i.id)).filter((j): j is Judgment => Boolean(j));
  const edition: Edition = {
    day,
    title: sel.report.title ?? "外科器械日报",
    window: { start: scope.discoveryFrom, end: scope.until },
    scope,
    generatedAt: generatedAt.toISOString(),
    lede, ledeBy, headline, sections, flash: flashEntries, references,
    stats: {
      collected: windowItems.length,
      judged: windowJudged.length,
      blocked: windowJudged.filter((j) => j.prefilter.verdict === "BLOCK").length,
      passed: windowJudged.filter((j) => j.passed).length,
      duplicates, repeats,
      body: bodyEntries.length + (headline ? 1 : 0),
      flash: flashEntries.length,
      unjudged: windowItems.length - windowJudged.length,
      ...(only ? { picked: body.length } : {}),
    },
  };
  edition.alerts = computeAlerts({ now: generatedAt, edition: { body: edition.stats.body!, unjudged: edition.stats.unjudged! } });

  if (!opts.dryRun) {
    writeJson(paths.dailyFeed(day, "json"), edition);
    writeText(paths.dailyFeed(day, "md"), renderWechat(edition));
    const health = daysBetween(addDays(day, -1), day).flatMap((d) => readJsonl<HealthRecord>(paths.dayFile("health", d)));
    writeText(paths.dailyInternal(day), renderInternal(edition, {
      windowItems, judgments, health, emerging: emergingTerms(day), usage: todayUsage(day), usageYesterday: todayUsage(addDays(day, -1)),
      ...feedbackContext(generatedAt, windowJudged),
    }));
    // 同一期重跑时先清掉这一期之前的记录，保证可重复执行
    for (const [id, r] of Object.entries(reported)) if (r.day === day) delete reported[id];
    for (const c of pool) reported[c.item.id] = { ...c.ref, day, used: false };
    for (const c of [...body, ...flash]) reported[c.item.id] = { ...c.ref, day, used: true };
    writeJson(reportedFile, reported);
    log.info(`[compose] 第 ${day} 期：头条 ${headline ? 1 : 0}，正文 ${bodyEntries.length}，快讯 ${flashEntries.length}（${scope.mode === "catch_up" ? "补追期，" : ""}范围内采集 ${windowItems.length}，过门槛 ${edition.stats.passed}）`);
  }
  return edition;
}

/** 内部版“反馈与诊断”一节的数据：最近 7 天的反馈、“漏了”诊断，以及参考示例是否已用于打分。 */
function feedbackContext(now: Date, judged: Judgment[]) {
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const ex = examplesText();
  return {
    feedback: readJsonl<FeedbackEvent>(paths.feedback).filter((e) => e.timestamp >= since),
    diagnoses: readDiagnoses().filter((d) => d.at >= since),
    examples: {
      current: ex === "（暂无）" ? "none" : shortHash(ex, 8),
      scored: judged.filter((j) => j.scores).length,
      withExamples: judged.filter((j) => j.scores && j.promptVersions.examples && j.promptVersions.examples !== "none").length,
    },
  };
}

export function editionExists(day: string): boolean {
  return existsSync(paths.dailyFeed(day, "json"));
}
