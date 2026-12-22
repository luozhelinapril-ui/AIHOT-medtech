import type { Candidate } from "./index.ts";
import type { LoadedConfig } from "../lib/config.ts";
import type { EditionItem, Item } from "../lib/types.ts";
import { beijingDate, dayOfWeek, issueWindow, inRange } from "../lib/time.ts";
import { inferItemEventType, inferTopics } from "../judge/prefilter.ts";

export const columns: Record<string, string> = {
  global: "全球外科器械要闻",
  specialty: "今日专科深度",
  frontier: "前沿技术观察"
};

export function dailyWindows(date: string, config: LoadedConfig) {
  const { endAt, days } = config.calendar.window;
  const specialty = issueWindow(date, days, endAt);
  const daily = issueWindow(date, 1, endAt);
  const global = issueWindow(date, dayOfWeek(date) === 1 ? 3 : 1, endAt);
  return { specialty, global, daily };
}

/** 当天跨科扫描，并补齐专题周内的历史记录。周末只采集和判断。 */
export function itemHints(item: Item, fallback: string[] = []): string[] {
  const specialty = item.extra?.specialty;
  return [...(typeof specialty === "string" ? [specialty] : []), ...(item.topics?.length ? item.topics : fallback)];
}

// 有索引时刻的候选源回填，最多按索引首次可见的那一期补入，不能回填到上游发稿日。
export function indexedAt(item?: Item) {
  if (!item?.extra?.reconstruction || item.extra.indexAt == null) return;
  const index = Date.parse(String(item.extra.indexAt));
  return Number.isFinite(index) ? new Date(index).toISOString() : null;
}

export function needsJudgment(item: Item, date: string, config: LoadedConfig): boolean {
  const { specialty, global } = dailyWindows(date, config);
  const index = indexedAt(item);
  if (index === null || (index && Date.parse(index) >= Date.parse(global.end))) return false;
  if (inRange(item.publishedAt, global.start, global.end)) return true;
  if (!inRange(item.publishedAt, specialty.start, specialty.end)) return false;
  const topic = config.calendar.weekdays[String(dayOfWeek(date))];
  const topics = inferTopics(item.title + "\n" + (item.summary ?? ""), itemHints(item));
  return topics.includes(topic) || config.selection.report.globalEvents.includes(inferItemEventType(item))
    || new RegExp(config.selection.report.majorClinicalPattern, "i").test(item.title + " " + (item.summary ?? ""));
}

export function placement(candidate: Candidate, date: string, topic: string, config: LoadedConfig): EditionItem["placement"] {
  const { specialty, global } = dailyWindows(date, config);
  if (!inRange(candidate.publishedAt, specialty.start, specialty.end)) return;
  const index = indexedAt(candidate.raw);
  if (index === null || (index && Date.parse(index) >= Date.parse(global.end))) return;
  const report = config.selection.report;
  const text = candidate.title + "\n" + candidate.summary;
  const action = candidate.structure.eventType;
  const major = report.globalEvents.includes(action)
    || (candidate.structure.section === "clinical_trial" && new RegExp(report.majorClinicalPattern, "i").test(text));
  const seen = candidate.raw?.firstSeenAt ?? candidate.raw?.collectedAt;
  const received = seen && Number.isFinite(Date.parse(seen)) ? beijingDate(new Date(seen)) : undefined;
  // 按原始发布日期回放，另标晚到。实跑遇到超过要闻窗口的迟到消息，首次取得当日仍可补发。
  const caughtUp = received && !candidate.raw?.extra?.reconstruction && received === date
    && Date.parse(candidate.publishedAt!) < Date.parse(global.start);
  if (major && (inRange(candidate.publishedAt, global.start, global.end) || (index && inRange(index, global.start, global.end)) || caughtUp)) return "global";
  if (!candidate.topicIds.includes(topic)) {
    // 三段式也收当天通过双评的其他专科进展。旧稿不借此重入。
    if (config.threePart && inRange(candidate.publishedAt, global.start, global.end)) return "global";
    return;
  }
  const early = new RegExp(report.frontierPattern, "i").test(candidate.title + " " + candidate.writing.titleZh)
    || new RegExp(report.preclinicalPattern, "i").test(candidate.summary);
  return early ? "frontier" : "specialty";
}
