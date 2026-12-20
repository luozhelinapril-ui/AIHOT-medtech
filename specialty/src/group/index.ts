// ④ 归并：稳定 eventId + eventVersion。同一事件同一版本不重复出版；
// 实质进展（新增事实/新增可核证据）才升版本。7 天只是候选窗口，不是出版记忆的有效期。
import path from "node:path";
import type { EventRecord } from "../lib/types.ts";
import { appendJsonl, readJsonlTree, sha256, shortHash } from "../lib/fsx.ts";

const STOPWORDS = new Set(["the", "a", "an", "of", "and", "for", "with", "on", "in", "at", "by", "to", "from", "is", "are", "as", "its", "new", "的", "了", "与", "和", "及", "在", "为", "是", "将", "对", "从", "把", "被", "一个", "一项", "中国", "国产"]);

export function titleTokens(title: string): string[] {
  const cleaned = title
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[\s\p{P}\p{S}]+/gu, " ")
    .trim();
  const tokens: string[] = [];
  for (const chunk of cleaned.split(" ").filter(Boolean)) {
    if (/^[\u4e00-\u9fa5]+$/.test(chunk)) {
      // 中文无空格：用二元组，避免整句无法比较。
      for (let index = 0; index < chunk.length - 1; index++) tokens.push(chunk.slice(index, index + 2));
      if (chunk.length === 1) tokens.push(chunk);
    } else if (!STOPWORDS.has(chunk) && chunk.length > 1) {
      tokens.push(chunk);
    }
  }
  return [...new Set(tokens)].sort();
}

function fingerprintOf(tokens: string[]): string {
  return sha256(tokens.join(" ")).slice(0, 16);
}

function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const set = new Set(a);
  let intersection = 0;
  for (const token of b) if (set.has(token)) intersection++;
  return intersection / (a.length + b.length - intersection);
}

export interface GroupInput {
  itemId: string;
  url: string;
  title: string;
  summary?: string;
  publishedAt: string | null;
  facts?: string[];
  action?: string;
  market?: string;
  identifier?: string;
  change?: string;
}

// 法人名称取标题中的专名，避免把同日同一公司的不同产品合并。
function transactionKey(input: GroupInput): string | undefined {
  if (!["financing", "m_and_a", "partnership"].includes(input.action ?? "")) return;
  const names = input.title.match(/\b[A-Z][A-Za-z0-9-]{3,}\b/g) ?? [];
  const parties = [...new Set(names.filter(name =>
    !/^(Medical|Health|Group|Holdings|Corporation|Systems|Technologies|Inc|First|Expands|Company|Announces|Investment|Acquisition|Global|Strategic|Series|Partnership|Partners|Raises|Completes|Devices|Pharma|Healthcare|International|Surgery|Surgical|Capital)$/.test(name)
  ).map(name => name.toLowerCase()))].sort();
  if (parties.length === 2) return [input.action, ...parties].join("|");
}

// 同一命名产品、同一比较术式、同一随访阶段才可跨研究报道归并。
function studyKey(input: GroupInput): string | undefined {
  if (!["research", "trial_result"].includes(input.action ?? "")) return;
  const product = input.title.match(/\b[A-Z][a-z]{2,}[A-Z][a-zA-Z0-9]+\b/)?.[0];
  const text = input.title + " " + (input.summary ?? "");
  const comparator = text.match(/\b(fusion|arthroplasty|stenting|resection|bypass|ablation|decompression surgery)\b/i)?.[0];
  if (!product || !comparator || !/\b(?:vs\.?|versus|compared|comparable|noninferior)\b/i.test(text)) return;
  return ["study", product, comparator.toLowerCase()].join("|");
}

export interface GroupResult {
  eventId: string;
  version: number;
  fingerprint: string;
  isNewEvent: boolean;
  isDuplicateVersion: boolean;
  record?: EventRecord;
}

export async function loadEvents(topicId?: string): Promise<EventRecord[]> {
  const { records } = await readJsonlTree(path.join("data", "events"));
  return records.filter((record): record is EventRecord => typeof record?.eventId === "string" && (!topicId || record.topicId === topicId));
}

export function groupItem(input: GroupInput, topicId: string, issueDate: string, memory: EventRecord[]): GroupResult {
  const tokens = titleTokens(input.title);
  const transaction = input.identifier ? undefined : transactionKey(input);
  const identity = input.identifier || transaction || studyKey(input);
  const period = input.title.match(/\b\d+[- ](?:months?|years?)\b/i)?.[0].toLowerCase().replace(/[- ]/g, "");
  const study = identity?.startsWith("study|");
  const market = input.market === "未知" ? undefined : input.market;
  const fingerprint = fingerprintOf(identity ? [identity] : tokens);
  const candidates = memory
    .filter(event => {
      if (identity && event.identity && identity !== event.identity) return false;
      if (input.identifier && event.identity === input.identifier && /^NCT\d+/i.test(input.identifier)) return true;
      if (study && identity === event.identity) {
        return Math.abs(Date.parse(input.publishedAt ?? "") - Date.parse(event.publishedAt ?? "")) < 7 * 86400000
          && (!period || !event.studyPeriod || period === event.studyPeriod);
      }
      if (transaction && identity === event.identity && Math.abs(Date.parse(input.publishedAt ?? "") - Date.parse(event.publishedAt ?? "")) >= 7 * 86400000) return false;
      if (input.action && event.action && input.action !== event.action) return false;
      return !market || !event.market || market === event.market;
    })
    .map((event) => ({ event, similarity: jaccard(tokens, event.titleTokens ?? []) }))
    .filter(({ event, similarity }) => (identity && event.identity === identity)
      || event.itemIds.includes(input.itemId) || (input.url && event.urls.includes(input.url))
      || (!input.identifier && similarity >= 0.55 && event.topicId === topicId))
    .sort((a, b) => Number(b.event.itemIds.includes(input.itemId)) - Number(a.event.itemIds.includes(input.itemId))
      || b.event.version - a.event.version || b.similarity - a.similarity);
  const match = candidates[0]?.event;
  if (match) {
    const newFacts = (input.facts ?? []).filter((fact) => !match.facts.includes(fact) && fact.length > 8);
    const substantive = !match.itemIds.includes(input.itemId) && (newFacts.length > 0
      || Boolean(input.change && !match.facts.includes(input.change)));
    const version = substantive ? match.version + 1 : match.version;
    const record: EventRecord = {
      eventId: match.eventId,
      identity: identity ?? match.identity,
      studyPeriod: period ?? match.studyPeriod,
      market: market ?? match.market,
      action: input.action ?? match.action,
      topicId,
      version,
      fingerprint,
      firstIssueDate: match.firstIssueDate,
      lastIssueDate: issueDate,
      itemIds: [...new Set([...match.itemIds, input.itemId])],
      urls: [...new Set([...match.urls, input.url])],
      titleFingerprint: match.fingerprint,
      titleTokens: match.titleTokens,
      facts: [...new Set([...match.facts, ...newFacts, ...(input.change ? [input.change] : [])])],
      publishedAt: match.publishedAt
    };
    return { eventId: match.eventId, version, fingerprint: match.fingerprint, isNewEvent: false, isDuplicateVersion: !substantive, record };
  }
  const eventId = `evt-${shortHash([fingerprint, input.action, market, ...(study || transaction ? [period, input.publishedAt] : [])].join("|"))}`;
  const record: EventRecord = {
    eventId,
    identity,
    studyPeriod: period,
    action: input.action,
    market,
    topicId,
    version: 1,
    fingerprint,
    firstIssueDate: issueDate,
    lastIssueDate: issueDate,
    itemIds: [input.itemId],
    urls: [input.url],
    titleFingerprint: fingerprint,
    titleTokens: tokens,
    facts: [...(input.facts ?? []), ...(input.change ? [input.change] : [])],
    publishedAt: input.publishedAt
  };
  return { eventId, version: 1, fingerprint, isNewEvent: true, isDuplicateVersion: false, record };
}

export async function commitEvents(records: EventRecord[]): Promise<void> {
  if (!records.length) return;
  const existing = await loadEvents();
  const maxVersion = new Map<string, number>();
  for (const record of existing) maxVersion.set(record.eventId, Math.max(maxVersion.get(record.eventId) ?? 0, record.version));
  const seen = new Set<string>();
  const fresh = records.filter((record) => {
    const key = `${record.eventId}|${record.version}`;
    if (seen.has(key) || (maxVersion.get(record.eventId) ?? 0) >= record.version) return false;
    seen.add(key);
    return true;
  });
  await appendJsonl(path.join("data", "events", "events.jsonl"), fresh);
}

export interface PublishRecord {
  issueId: string;
  issueDate: string;
  topicId: string;
  eventId: string;
  version: number;
  itemId: string;
  publishedAt: string;
}

export async function loadPublished(): Promise<PublishRecord[]> {
  const { records } = await readJsonlTree(path.join("data", "published"));
  return records as PublishRecord[];
}

export async function commitPublished(records: PublishRecord[]): Promise<void> {
  if (!records.length) return;
  const prior = new Set((await loadPublished()).map((record) => `${record.issueId}|${record.eventId}|${record.version}`));
  const fresh = records.filter((record) => {
    const key = `${record.issueId}|${record.eventId}|${record.version}`;
    if (prior.has(key)) return false;
    prior.add(key);
    return true;
  });
  await appendJsonl(path.join("data", "published", "issues.jsonl"), fresh);
}
