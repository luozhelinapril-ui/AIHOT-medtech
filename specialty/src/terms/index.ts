// S5 术语台账与《编辑建议》→ ZL 确认 → 生效的闭环。系统只提建议，不自动启用词表。
import path from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { loadConfig } from "../lib/config.ts";
import type { FeedbackEvent, TermRecord, TermSuggestion } from "../lib/types.ts";
import { appendJsonl, readJsonIfExists, readJsonlTree, sha256, writeJsonAtomic, writeTextAtomic } from "../lib/fsx.ts";
import { addDays, beijingDate } from "../lib/time.ts";
import { readJudgments } from "../judge/index.ts";

const LEDGER = path.join("data", "terms", "ledger.jsonl");
const REPORTS = path.join("reports", "weekly-editor");

function normalizeTerm(term: string): string {
  return term.trim().toLowerCase().replace(/\s+/g, " ");
}

async function watchlistTerms(): Promise<Array<{ term: string; synonyms: string[]; topicHint?: string }>> {
  const config = await loadConfig();
  return config.watchlist.terms.map((entry) => ({ term: entry.term, synonyms: entry.synonyms ?? [] }));
}

/** 从判断记录与原文里抽取术语：模型 terms 字段 + 词表术语/同义词命中。 */
export async function buildLedger(): Promise<{ records: number; newRecords: number }> {
  const config = await loadConfig();
  const terms = await watchlistTerms();
  const existing = await readJsonlTree(LEDGER);
  const seen = new Set(existing.records.map((record) => `${record.term}|${record.topicId}|${record.itemId}`));
  const out: TermRecord[] = [];
  const judgedRoot = path.join("data", "judged");
  const weeks = (await readdir(judgedRoot).catch(() => [] as string[])).filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry));
  // 只处理最近 8 周，避免全量重扫。
  const recent = weeks.sort().slice(-8);
  const raw = await readJsonlTree(path.join("data", "raw"));
  const rawById = new Map(raw.records.map((record) => [record.id, record]));
  // 也接入手工冻结的 pilot 判断（真实数据，非编造），让台账有历史样本。
  const pilotRoot = path.join("daily-feed", "pilot");
  const pilotWeeks = (await readdir(pilotRoot).catch(() => [] as string[])).filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry));
  for (const week of pilotWeeks) {
    const files = (await readdir(path.join(pilotRoot, week))).filter((file) => file.endsWith(".judged.json"));
    for (const file of files) {
      const parsed = JSON.parse(await readFile(path.join(pilotRoot, week, file), "utf8")) as { output: { topic: string }; judgments: Array<{ item: Record<string, any>; first: Record<string, any>; average: number }> };
      const topicId = parsed.output.topic;
      for (const entry of parsed.judgments) {
        const text = `${entry.item.title ?? ""} ${entry.item.summary ?? ""} ${entry.first.titleZh ?? ""} ${entry.first.summaryZh ?? ""}`.toLowerCase();
        for (const termEntry of terms) {
          if (![termEntry.term, ...termEntry.synonyms].some((needle) => needle && text.includes(needle.toLowerCase()))) continue;
          const key = `${normalizeTerm(termEntry.term)}|${topicId}|${entry.item.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const sourceType = String(entry.item.feed ?? "").startsWith("PubMed") ? "academic" : String(entry.item.feed ?? "").startsWith("CT.gov") ? "clinical_trial_registry" : "industry_media";
          out.push({ term: termEntry.term, normalized: normalizeTerm(termEntry.term), topicId, itemId: String(entry.item.id), sourceId: String(entry.item.source ?? "pilot"), sourceType: sourceType as TermRecord["sourceType"], issueDate: String(entry.item.publishedAt ?? week).slice(0, 10), createdAt: new Date().toISOString() });
          break;
        }
      }
    }
  }
  for (const week of recent) {
    const { records } = await readJudgments(week);
    for (const record of records) {
      if (!record.structure && !record.writing) continue;
      const item = rawById.get(record.itemId);
      const text = `${item?.title ?? ""} ${item?.summary ?? ""} ${record.writing?.titleZh ?? ""} ${record.writing?.summaryZh ?? ""}`;
      const candidates = new Set<string>(record.structure?.terms ?? []);
      for (const entry of terms) {
        if ([entry.term, ...entry.synonyms].some((needle) => needle && text.toLowerCase().includes(needle.toLowerCase()))) candidates.add(entry.term);
      }
      const topicId = Object.keys(config.taxonomy.topics).find((topic) => config.taxonomy.topics[topic].some((specialty) => (record.structure?.specialties ?? []).includes(specialty))) ?? record.issueTopic;
      for (const term of candidates) {
        if (!term.trim()) continue;
        const key = `${normalizeTerm(term)}|${topicId}|${record.itemId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ term, normalized: normalizeTerm(term), topicId, itemId: record.itemId, sourceId: item?.sourceId ?? "unknown", sourceType: item?.sourceType ?? "industry_media", issueDate: record.judgedAt.slice(0, 10), createdAt: new Date().toISOString() });
      }
    }
  }
  await appendJsonl(LEDGER, out);
  return { records: (existing.records.length ?? 0) + out.length, newRecords: out.length };
}

export interface TermThresholds {
  windowDays: number;
  minOccurrences: number;
  minSourceTypes: number;
  crossTopicMinTopics: number;
}

/** 纯函数：从台账行生成建议，供 CLI 与故障注入共用。 */
export function evaluateTermRows(rows: TermRecord[], thresholds: TermThresholds): TermSuggestion[] {
  const grouped = new Map<string, TermRecord[]>();
  for (const record of rows) {
    const key = record.normalized;
    grouped.set(key, [...(grouped.get(key) ?? []), record]);
  }
  const suggestions: TermSuggestion[] = [];
  for (const [normalized, group] of grouped) {
    const topics = [...new Set(group.map((row) => row.topicId))];
    const sourceTypes = [...new Set(group.map((row) => row.sourceType))];
    const term = group[0].term;
    const base = {
      term,
      occurrences: group.length,
      sourceTypes,
      firstSeen: group.map((row) => row.issueDate).sort()[0],
      lastSeen: group.map((row) => row.issueDate).sort().at(-1)!,
      status: "pending" as const,
      evidenceItemIds: group.slice(0, 10).map((row) => row.itemId)
    };
    if (topics.length >= thresholds.crossTopicMinTopics) {
      suggestions.push({ ...base, suggestionId: `term-${sha256(normalized).slice(0, 10)}`, kind: "cross_topic_term", topicId: null });
      continue;
    }
    if (group.length < thresholds.minOccurrences || sourceTypes.length < thresholds.minSourceTypes) continue;
    suggestions.push({ ...base, suggestionId: `term-${sha256(`${normalized}|${topics[0]}`).slice(0, 10)}`, kind: "term", topicId: topics[0] });
  }
  return suggestions.sort((a, b) => b.occurrences - a.occurrences || a.suggestionId.localeCompare(b.suggestionId));
}

export interface WatchlistLike {
  terms: Array<{ term: string; synonyms: string[]; active: boolean; origin: string }>;
  muted: string[];
}

/** 纯函数：确认/忽略对词表的影响。确认才 active=true，系统不自动启用。 */
export function applySuggestionToWatchlist(watchlist: WatchlistLike, suggestion: TermSuggestion, accept: boolean): { changed: boolean; watchlist: WatchlistLike } {
  if (accept) {
    if (watchlist.terms.some((entry) => normalizeTerm(entry.term) === normalizeTerm(suggestion.term))) return { changed: false, watchlist };
    return { changed: true, watchlist: { ...watchlist, terms: [...watchlist.terms, { term: suggestion.term, synonyms: [], active: true, origin: `editor-suggestion:${suggestion.suggestionId}` }] } };
  }
  const normalized = normalizeTerm(suggestion.term);
  if (watchlist.muted.includes(normalized)) return { changed: false, watchlist };
  return { changed: true, watchlist: { ...watchlist, muted: [...watchlist.muted, normalized] } };
}

export async function suggestTerms(): Promise<{ suggestions: TermSuggestion[]; output: string }> {
  const config = await loadConfig();
  const { records } = await readJsonlTree(LEDGER);
  const cutoff = addDays(beijingDate(), -config.selection.terms.windowDays);
  const recent = records.filter((record) => (record.issueDate ?? "") >= cutoff);
  const suggestions = evaluateTermRows(recent as TermRecord[], config.selection.terms);
  const date = beijingDate();
  const output = path.join(REPORTS, `${date}.md`);
  const jsonFile = path.join(REPORTS, `${date}.json`);
  const lines = [
    `# 编辑建议 ${date}`,
    "",
    `术语阈值：${config.selection.terms.windowDays} 天窗口内 ≥${config.selection.terms.minOccurrences} 次，覆盖 ≥${config.selection.terms.minSourceTypes} 类信源；同一术语命中 ≥${config.selection.terms.crossTopicMinTopics} 个专题则标为跨专科。`,
    "",
    "| 建议 ID | 术语 | 类型 | 专题 | 次数 | 信源类型 | 首次 | 最近 |",
    "|---|---|---|---|---:|---|---|---|",
    ...suggestions.map((suggestion) => `| ${suggestion.suggestionId} | ${suggestion.term} | ${suggestion.kind === "cross_topic_term" ? "跨专科" : "专科"} | ${suggestion.topicId ?? "全局"} | ${suggestion.occurrences} | ${suggestion.sourceTypes.join("/")} | ${suggestion.firstSeen} | ${suggestion.lastSeen} |`),
    "",
    "确认命令：`node src/run.ts terms confirm <id>`；忽略：`node src/run.ts terms reject <id>`。确认前不会进入词表。"
  ];
  await writeTextAtomic(output, lines.join("\n"));
  await writeJsonAtomic(jsonFile, { date, threshold: config.selection.terms, suggestions });
  return { suggestions, output };
}

async function latestReport(): Promise<{ file: string; data: { date: string; suggestions: TermSuggestion[] } }> {
  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(REPORTS).catch(() => [] as string[])).filter((file) => file.endsWith(".json")).sort();
  const file = files.at(-1);
  if (!file) throw new Error("还没有编辑建议；先运行 node src/run.ts terms suggest");
  const full = path.join(REPORTS, file);
  return { file: full, data: JSON.parse(await readFile(full, "utf8")) };
}

export async function confirmSuggestion(id: string, accept: boolean): Promise<{ suggestion: TermSuggestion; watchlistUpdated: boolean }> {
  const report = await latestReport();
  const suggestion = report.data.suggestions.find((entry) => entry.suggestionId === id);
  if (!suggestion) throw new Error(`找不到建议 ${id}（在 ${report.file}）`);
  suggestion.status = accept ? "accepted" : "rejected";
  await writeJsonAtomic(report.file, report.data);
  const event: FeedbackEvent = {
    eventId: `fb-${sha256(`${id}|${Date.now()}`).slice(0, 12)}`,
    timestamp: new Date().toISOString(),
    action: accept ? "suggestion_accept" : "suggestion_reject",
    term: suggestion.term,
    suggestionId: id,
    note: `terms ${accept ? "confirm" : "reject"}`,
    origin: "cli"
  };
  await appendJsonl(path.join("data", "feedback", "judgments.jsonl"), [event]);
  let watchlistUpdated = false;
  const watchlistFile = path.join("config", "watchlist.json");
  const watchlist = JSON.parse(await readFile(watchlistFile, "utf8")) as WatchlistLike;
  const applied = applySuggestionToWatchlist(watchlist, suggestion, accept);
  if (applied.changed) {
    await writeJsonAtomic(watchlistFile, applied.watchlist);
    watchlistUpdated = true;
  }
  return { suggestion, watchlistUpdated };
}

export async function termStatus(): Promise<{ pending: number; accepted: number; rejected: number; latest?: string }> {
  try {
    const report = await latestReport();
    return {
      pending: report.data.suggestions.filter((entry) => entry.status === "pending").length,
      accepted: report.data.suggestions.filter((entry) => entry.status === "accepted").length,
      rejected: report.data.suggestions.filter((entry) => entry.status === "rejected").length,
      latest: report.file
    };
  } catch {
    return { pending: 0, accepted: 0, rejected: 0 };
  }
}
