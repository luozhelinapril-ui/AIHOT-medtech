// ⑤ 编排：滚动 7 天窗口、专题过滤、事件去重、三栏、稀疏/降级、原子出版。
import path from "node:path";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import type { Edition, EditionItem, EventRecord, Item, Judgment, JudgmentRecord } from "../lib/types.ts";
import type { LoadedConfig } from "../lib/config.ts";
import { exists, readJsonIfExists, readJsonlTree, sha256, shortHash, stableStringify, writeJsonAtomic, writeTextAtomic } from "../lib/fsx.ts";
import { addDays, dayOfWeek, beijingDate } from "../lib/time.ts";
import { commitEvents, commitPublished, groupItem, loadEvents, loadPublished, type PublishRecord } from "../group/index.ts";
import { verifiedChange, type CtgovObservation } from "../collect/ctgov.ts";
import { readerHtml, readerText, editionText, editionMarkdown } from "./reader.ts";
import { traceReplay } from "../probe/replay.ts";
import { acquireLock } from "../lib/lock.ts";
import { inferMarket, type Market } from "../judge/markets.ts";
import { numberTokens } from "../judge/evidence.ts";
import { depthContext, depthErrors, sourceFor, type SourceCheck, type DepthContext } from "../judge/depth-evidence.ts";
import { briefErrors } from "../judge/brief-check.ts";
import { archivedBriefKey, briefKey, extractBrief, publishable, type BriefRecord } from "../lib/brief.ts";
import { threePartSections } from "./three-part.ts";
import { highlightIds } from "./highlights.ts";
import { columns, dailyWindows, indexedAt, placement, itemHints, needsJudgment } from "./daily.ts";
import { inferItemEventType, inferSpecialties, inferEventType, inferTechnologies, inferTopics, sectionOf } from "../judge/prefilter.ts";

export interface Candidate {
  itemId: string;
  issueTopic: string;
  topicIds: string[];
  sourceId: string;
  sourceName: string;
  lang: string;
  tier: string;
  url: string;
  title: string;
  summary: string;
  body?: string;
  publishedAt: string | null;
  score: number;
  accepted: boolean;
  status: JudgmentRecord["status"];
  threshold: number;
  structure: NonNullable<Judgment["structure"]>;
  writing: NonNullable<Judgment["writing"]>;
  evidence: string;
  failure?: string;
  judgment: JudgmentRecord;
  raw?: Item;
  countries?: string[];
  market?: Market;
}

export interface BuildOptions {
  production?: boolean;
  issueDate?: string;
  snapshot?: string;
  week: string;
  config: LoadedConfig;
  source: "live" | "pilot";
  replay: boolean;
}

export interface HealthRow {
  sourceId: string;
  status: string;
  parsed: number;
  validDates: number;
  pagination: { pages: number; complete: boolean; truncated: boolean; reason?: string };
  error?: string;
}

export interface BuildResult {
  threePartProduction?: boolean;
  editions: Edition[];
  events: EventRecord[];
  publishRecords: PublishRecord[];
  candidates: Candidate[];
  health: HealthRow[];
  healthByDay?: Record<string, HealthRow[]>;
  unjudged?: Item[];
  mergedEvents?: Record<string, string>;
  depthContexts?: Map<string, DepthContext>;
  verifiedIds?: Set<string>;
  runId: string;
  inputHash: string;
}

function asArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function normalizeJudgment(record: JudgmentRecord): NonNullable<Judgment["structure"]> {
  const structure = (record.structure ?? {}) as Partial<NonNullable<Judgment["structure"]>>;
  return {
    eventType: structure.eventType ?? "research",
    section: structure.section ?? sectionOf(structure.eventType ?? "research"),
    specialties: asArray(structure.specialties),
    technologies: asArray(structure.technologies),
    companies: asArray(structure.companies),
    region: structure.region,
    regulatoryStage: structure.regulatoryStage,
    facts: asArray(structure.facts),
    terms: asArray(structure.terms)
  };
}

function topicQualityHold(candidate: Candidate, topicId: string, config: LoadedConfig): string | undefined {
  const extra = candidate.raw?.extra;
  if (candidate.sourceId === "ctgov" && ["status_change", "results_posted"].includes(String(extra?.stream))
    && !verifiedChange(extra?.priorObservation as CtgovObservation, extra?.currentObservation as CtgovObservation, String(extra?.stream))) {
    return "试验进展缺少可验证的前后版本";
  }
  if (candidate.structure.eventType === "recall_safety" && candidate.sourceId === "fda-recall"
      && !new RegExp(config.selection.report.surgicalRecallPattern, "i").test(candidate.title + " " + candidate.summary)) {
    return "召回记录缺少直接外科手术或器械关联";
  }
  const rules = [config.taxonomy.topicQuality?.[topicId],
    ...candidate.structure.specialties.map(name => config.taxonomy.specialtyQuality?.[name])];
  const text = [candidate.title, candidate.summary, candidate.writing.titleZh, ...asArray(candidate.raw?.extra?.pubTypes)].join(" ");
  return rules.find(rule => rule && new RegExp(rule.holdWhen, "i").test(text) && !new RegExp(rule.unless, "i").test(text))?.reason;
}

function relevant(candidate: Candidate, edition: Edition, config: LoadedConfig): boolean {
  return Boolean(placement(candidate, edition.issueDate, edition.topicId, config)
    || (candidate.raw && needsJudgment(candidate.raw, edition.issueDate, config)));
}

function sourceIdFromPilotFeed(feed: string, config: LoadedConfig): { sourceId: string; sourceName: string; tier: string; lang: string } {
  if (feed.startsWith("PubMed")) return { sourceId: "pubmed", sourceName: "PubMed", tier: "T1", lang: "en" };
  if (feed.startsWith("CT.gov")) return { sourceId: "ctgov", sourceName: "ClinicalTrials.gov", tier: "T1", lang: "en" };
  const source = config.sources.find((entry) => (entry.config.feedUrls ?? []).includes(feed));
  return { sourceId: source?.id ?? feed, sourceName: source?.name ?? feed, tier: source?.tier ?? "T2", lang: source?.lang ?? "en" };
}

/** 读取正式判断；没有判断时回退到 pilot 冻结结果（replay 用）。 */
export async function loadCandidates(options: BuildOptions): Promise<{ candidates: Candidate[]; health: HealthRow[]; unjudged?: Item[] }> {
  if (options.snapshot && (!options.replay || options.source !== "live")) throw new Error("输入快照只用于只读归档回放");
  const root = path.join(options.snapshot ?? ".", "data");
  const { week, config, source } = options;
  if (source === "pilot") {
    const pilotDir = path.join("daily-feed", "pilot", week);
    const healthFile = path.join(pilotDir, "health.json");
    const health = (await readJsonIfExists<Array<{ topic: string; feed: string; count: number; error?: string }>>(healthFile)) ?? [];
    const candidateList: Candidate[] = [];
    for (let offset = 0; offset < 5; offset++) {
      const date = addDays(week, offset);
      const topicId = config.calendar.weekdays[String(offset + 1)];
      const file = path.join(pilotDir, `${date}-${topicId}.judged.json`);
      if (!(await exists(file))) continue;
      const parsed = JSON.parse(await readFile(file, "utf8")) as { judgments: Array<{ item: Record<string, unknown>; first: Record<string, unknown>; second: Record<string, unknown>; average: number; accepted: boolean; failure?: string }> };
      for (const entry of parsed.judgments) {
        const item = entry.item as Record<string, any>;
        const feed = String(item.feed ?? "");
        const meta = sourceIdFromPilotFeed(feed, config);
        const writing = {
          titleZh: String(entry.first.titleZh ?? "").trim(),
          summaryZh: String(entry.first.summaryZh ?? "").trim(),
          whyItMatters: String(entry.first.whyItMatters ?? "").trim()
        };
        const text = `${item.title} ${item.summary ?? ""}`;
        const eventType = inferEventType(text);
        const structure: Judgment["structure"] = {
          eventType,
          section: sectionOf(eventType),
          specialties: inferTopics(text, asArray(item.topics)).map((topic) => config.taxonomy.topics[topic]?.[0] ?? topic),
          technologies: inferTechnologies(text),
          companies: [],
          facts: [],
          terms: []
        };
        const judgment: JudgmentRecord = {
          itemId: String(item.id),
          issueTopic: topicId,
          judgedAt: new Date().toISOString(),
          judgeVersion: "pilot-cache",
          inputHash: shortHash(JSON.stringify({ item: item.id, first: entry.first, second: entry.second })),
          status: "judged",
          prefilter: { verdict: "PASS" },
          scores: [Number(entry.first.score ?? 0), Number(entry.second.score ?? 0)],
          avgScore: entry.average,
          threshold: config.selection.thresholds[meta.tier] ?? 76,
          accepted: Boolean(entry.accepted),
          structure,
          writing,
          evidence: String(entry.first.evidence ?? ""),
          evidenceSupported: true,
          failure: entry.failure,
          cacheHits: 2,
          models: { write: "cached", score: "cached" },
          promptVersions: { write: "pilot", score: "pilot" }
        };
        candidateList.push({
          itemId: String(item.id),
          issueTopic: topicId,
          topicIds: [topicId],
          sourceId: meta.sourceId,
          sourceName: meta.sourceName,
          lang: meta.lang,
          tier: meta.tier,
          url: String(item.url ?? ""),
          title: String(item.title ?? ""),
          summary: String(item.summary ?? ""),
          body: undefined,
          publishedAt: item.publishedAt ? String(item.publishedAt) : null,
          score: entry.average,
          accepted: Boolean(entry.accepted),
          status: "judged",
          threshold: config.selection.thresholds[meta.tier] ?? 76,
          structure,
          writing,
          evidence: String(entry.first.evidence ?? ""),
          failure: entry.failure,
          judgment
        });
      }
    }
    const bySource = new Map<string, { sourceId: string; status: string; parsed: number; validDates: number; pagination: { pages: number; complete: boolean; truncated: boolean; reason?: string }; error?: string; count: number }>();
    for (const row of health) {
      const meta = sourceIdFromPilotFeed(row.feed, config);
      const current = bySource.get(meta.sourceId) ?? { sourceId: meta.sourceId, status: "ok", parsed: 0, validDates: 0, pagination: { pages: 0, complete: true, truncated: false }, count: 0 };
      current.parsed += row.count;
      current.validDates += row.count;
      current.count += row.count;
      if (row.error) {
        current.status = "error";
        current.error = row.error;
      }
      bySource.set(meta.sourceId, current);
    }
    return { candidates: candidateList, health: [...bySource.values()] };
  }

  const judged = await readJsonlTree(path.join(root, "judged", week));
  const latest = new Map<string, JudgmentRecord>();
  for (const record of judged.records as JudgmentRecord[]) {
    if (!record?.itemId) continue;
    const key = record.itemId;
    const prior = latest.get(key);
    if (!prior || (record.judgedAt ?? "") >= (prior.judgedAt ?? "")) latest.set(key, record);
  }
  const rawById = new Map<string, Record<string, any>>();

  const raw = await readJsonlTree(path.join(root, "raw"));
  for (const record of raw.records) if (record?.id) rawById.set(record.id, record);
  const enriched = new Map<string, string>();
  const siteCountries = new Map<string, string[]>();
  for (const record of (await readJsonlTree(path.join(root, "enriched"))).records) {
    if (record.status === "ok" && record.body) enriched.set(record.itemId, record.body);
    if (Array.isArray(record.countries)) siteCountries.set(record.itemId, record.countries);
  }

  const candidates: Candidate[] = [];
  for (const record of latest.values()) {
    const rawItem = rawById.get(record.itemId) as (Item & {sourceName?: string}) | undefined;
    if (!rawItem) continue;
    const meta = config.sources.find((entry) => entry.id === rawItem.sourceId);
    const structure = normalizeJudgment(record);
    const text = rawItem.title + "\n" + (rawItem.summary ?? "");
    const hints = itemHints(rawItem, [record.issueTopic]);
    structure.specialties = inferSpecialties(text, hints);
    structure.eventType = inferItemEventType(rawItem);
    // 兼顾同时出现获批和交易的回顾稿。只用可核实的正文补足双方名称。
    const body = rawItem.body ?? enriched.get(record.itemId);
    if (/被收购|完成.*收购/.test(rawItem.title) && /收购/.test(body ?? "")) structure.eventType = "m_and_a";
    structure.section = sectionOf(structure.eventType);
    const market = inferMarket({ ...rawItem, body, eventType: structure.eventType,
      countries: asArray(rawItem.extra?.countries ?? siteCountries.get(record.itemId)) });
    structure.region = market.region;
    candidates.push({
      market,
      raw: rawItem,
      countries: siteCountries.get(record.itemId),
      itemId: record.itemId,
      issueTopic: record.issueTopic,
      topicIds: inferTopics(text, hints),
      sourceId: rawItem.sourceId,
      sourceName: rawItem.sourceName ?? meta?.name ?? rawItem.sourceId,
      lang: rawItem.lang ?? meta?.lang ?? "en",
      tier: rawItem.tier ?? meta?.tier ?? "T2",
      url: rawItem.url,
      title: rawItem.title,
      summary: rawItem.summary ?? "",
      body,
      publishedAt: rawItem.publishedAt ?? null,
      score: record.avgScore ?? 0,
      accepted: record.accepted,
      status: record.status,
      threshold: record.threshold ?? config.selection.thresholds[rawItem.tier ?? "T2"] ?? 76,
      structure,
      writing: record.writing ?? { titleZh: "", summaryZh: "", whyItMatters: "" },
      evidence: record.evidence ?? "",
      failure: record.failure,
      judgment: record
    });
  }
  const start = dailyWindows(options.issueDate ?? week, config).specialty.start;
  const end = dailyWindows(options.issueDate ?? addDays(week, 4), config).specialty.end;
  const unjudged = [...rawById.values()].filter(record => !latest.has(record.id)
    && (!record.publishedAt || (Date.parse(record.publishedAt) >= Date.parse(start) && Date.parse(record.publishedAt) < Date.parse(end)))) as Item[];
  return { candidates, health: [], unjudged };
}

// 读者只看近旁链接，内部逐段保留数字、出处和可回查的原文行指纹。
function verificationAudit(editions: Edition[], result: BuildResult) {
  return editions.flatMap(e => (e.briefCandidateIds ?? []).map(itemId => {
    const item = e.items.find(row => row.itemId === itemId)!;
    const ctx = result.depthContexts?.get(itemId);
    const brief = item.brief;
    const review = brief?.review;
    const status = review ? "精选" : result.verifiedIds?.has(itemId) ? "已核验，超出篇幅" : "无有效核验稿";
    const sections = review && brief && ctx && [brief.title, ...review.paragraphs].map((text, i) => ({
      text, numbers: [...numberTokens(text)], references: review.refs[i].map(id => {
        const line = ctx.source[id - 1];
        return { id, source: line.source, url: line.source === "核对" ? ctx.primary?.url : item.url, hash: sha256(line.text) };
      })
    }));
    return { date: e.issueDate, itemId, status, article: item.url, primary: review?.primary,
      availableBy: ctx?.primary?.availableBy, inputHash: ctx?.key, digest: review?.digest, sections };
  }));
}

function publishedItems(edition: Edition) {
  return edition.layout === "three-part" ? edition.items.filter(i => edition.highlightIds?.includes(i.itemId)) : edition.items;
}

function internalMarkdown(edition: Edition, candidates: Candidate[], health: Array<{ sourceId: string; status: string; parsed: number; validDates: number; pagination: { pages: number; complete: boolean; truncated: boolean; reason?: string }; error?: string }>, config: LoadedConfig): string {
  const inWindow = candidates.filter((candidate) => relevant(candidate, edition, config));
  const lines = [
    `# ${edition.issueId} 内部版`,
    "",
    `- 窗口：${edition.windowStart} → ${edition.windowEnd}`,
    `- 内容状态：${edition.contentStatus}`,
    `- 健康状态：${edition.healthStatus}`,
    edition.layout === "three-part"
      ? `- 候选：${inWindow.length}；${edition.sections.map(s => s.name + " " + s.itemIds.length).join(" · ")}`
      : `- 候选：${inWindow.length}；入选正文：${edition.items.length}；快讯：${edition.flash.length}`,
    `- 配置哈希：${edition.configHash}`,
    `- 输入哈希：${edition.inputHash}`,
    `- 判断版本：${edition.judgmentVersion}`,
    `- 模型：${edition.modelIds.join(", ") || "无（缓存或规则）"}`,
    `- 生成时间：${edition.generatedAt}`,
    ""
  ];
  if (edition.blockedReasons.length) lines.push("## 降级/阻塞原因", "", ...edition.blockedReasons.map((reason) => `- ${reason}`), "");
  lines.push("## 入选条目与分数", "", "| 条目 | 分数 | 门槛 | 信源 | 事件 |", "|---|---:|---:|---|---|");
  const printed = publishedItems(edition);
  for (const item of printed) {
    const candidate = inWindow.find((entry) => entry.itemId === item.itemId);
    lines.push(`| ${item.title.slice(0, 40)} | ${item.score} | ${candidate?.threshold ?? ""} | ${item.sourceName} | ${item.eventId} v${item.eventVersion} |`);
  }
  lines.push("", "## 落选/待处理（含原因分类）", "", "| 条目 | 状态 | 分数 | 原因 |", "|---|---|---:|---|");
  for (const candidate of inWindow.filter((entry) => !printed.some((item) => item.itemId === entry.itemId)).slice(0, 30)) {
    lines.push(`| ${candidate.title.slice(0, 40)} | ${candidate.status} | ${candidate.score} | ${candidate.failure ?? (candidate.score < candidate.threshold ? "③ 打分未到门槛" : "")} |`);
  }
  lines.push("", "## 信源健康", "", "| 信源 | 状态 | 解析数 | 有效日期 | 分页 | 故障 |", "|---|---|---:|---:|---|---|");
  for (const source of health) lines.push(`| ${source.sourceId} | ${source.status} | ${source.parsed} | ${source.validDates} | ${source.pagination.truncated ? "截断" : "完整"} | ${source.error ?? ""} |`);
  lines.push("", "## 配置快照", "", `configHash=${edition.configHash}；taxonomyHash=${edition.taxonomyHash}；watchlistHash=${edition.watchlistHash}`);
  void config;
  return lines.join("\n");
}

function sourcesMarkdown(edition: Edition, health: HealthRow[], config: LoadedConfig, candidates: Candidate[]): string {
  const inWindow = candidates.filter((candidate) => relevant(candidate, edition, config));
  const lines = [
    `# ${edition.issueId} 命中来源对照`,
    "",
    "| 信源 | 语言 | 类型 | 候选(判断) | 入选(正文) | 快讯 | 健康 | 代表条目 |",
    "|---|---|---|---:|---:|---:|---|---|"
  ];
  for (const topicSourceId of new Set([...(config.calendar.topics[edition.topicId]?.sources ?? []), ...inWindow.map(c => c.sourceId)])) {
    const source = config.sources.find((entry) => entry.id === topicSourceId);
    if (!source) continue;
    const row = health.find((entry) => entry.sourceId === topicSourceId);
    const judged = inWindow.filter((candidate) => candidate.sourceId === topicSourceId);
    const bodyItems = publishedItems(edition).filter(item => item.sourceId === topicSourceId && !edition.flash.some(f => f.itemId === item.itemId));
    const flashItems = edition.flash.filter((flash) => judged.some((candidate) => candidate.itemId === flash.itemId));
    lines.push(`| ${source.id} | ${source.lang} | ${source.kind} | ${judged.length} | ${bodyItems.length} | ${flashItems.length} | ${row?.status ?? (source.status === "active" ? "未运行" : source.status)}${row?.pagination.truncated ? "/截断" : ""} | ${bodyItems[0]?.title.slice(0, 30) ?? ""} |`);
  }
  lines.push("", "漏报原因分类：① 信源缺失 ② 信源被拦/不可达 ③ 打分未到门槛 ④ 去重/归并误杀 ⑤ 日期解析失败 ⑥ 分页/上限截断 ⑦ 正文或模型失败/预算延期 ⑧ 专题误分类 ⑨ 来源性质不符 ⑩ 基准事实未核实。", "", `窗口：${edition.windowStart} → ${edition.windowEnd}`);
  return lines.join("\n");
}

export async function buildEditions(options: BuildOptions): Promise<BuildResult> {
  const { week, config, source, replay } = options;
  if (config.threePart && (!options.issueDate || replay || source !== "live")) throw new Error("三段式需要单日归档");
  const { candidates, health, unjudged } = await loadCandidates(options);
  const briefs = new Map<string, BriefRecord>();
  const legacy = config.selection.report.mobile.archivedV23;
  const depthContexts = new Map<string, DepthContext>();
  const verifiedIds = new Set<string>();
  const checks: SourceCheck[] = [];
  if (source === "live") {
    const records = await readJsonlTree(path.join(options.snapshot ?? ".", "data", "briefs", week));
    if (config.selection.report.mobile.depth) {
      const verification = await readJsonlTree(path.join(options.snapshot ?? ".", "data", "verification", week));
      if (verification.badLines.length) throw new Error("核对记录损坏，不能降级为旧稿");
      checks.push(...verification.records);
    }
    for (const record of records.records as BriefRecord[]) if (record.brief?.mode === "judged") briefs.set(record.inputHash, record);
  }
  const memory = replay ? [] : await loadEvents();
  const priorPublications = replay ? [] : await loadPublished();
  const committed = replay ? [] : (await Promise.all(priorPublications.map(async (record) => await exists(path.join("daily-feed", record.issueDate.slice(0, 4), record.issueId, "complete.json")) ? record : null))).filter((record): record is PublishRecord => record !== null);
  const editions: Edition[] = [];
  const eventRecords: EventRecord[] = [];
  const publishRecords: PublishRecord[] = [];
  const publishedThisRun = new Set<string>();
  const byId = new Map(candidates.map(candidate => [candidate.itemId, candidate]));
  const healthByDay: Record<string, HealthRow[]> = {};
  const mergedEvents: Record<string, string> = {};

  for (let offset = 0; offset < 5; offset++) {
    const issueDate = addDays(week, offset);
    if (options.issueDate && options.issueDate !== issueDate) continue;
    const published = new Set(committed.filter((record) => record.issueDate < issueDate).map((record) => `${record.eventId}|${record.version}`));
    const topicId = config.calendar.weekdays[String(offset + 1)];
    const topic = config.calendar.topics[topicId];
    const { specialty: window, daily, global } = dailyWindows(issueDate, config);
    const eligible = candidates
      .filter(candidate => candidate.accepted && candidate.status === "judged" && placement(candidate, issueDate, topicId, config))
      .filter(candidate => Boolean(candidate.writing.titleZh && candidate.writing.summaryZh && candidate.writing.whyItMatters))
      .filter(candidate => {
        const reason = topicQualityHold(candidate, candidate.topicIds[0], config);
        if (reason) candidate.failure = reason;
        return !reason;
      })
      .sort((a, b) => b.score - a.score || (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "") || a.itemId.localeCompare(b.itemId));

    const byEvent = new Map<string, { item: EditionItem; record?: EventRecord; version: number }>();
    const tentativeRecords = new Map<string, EventRecord>();
    for (const candidate of eligible) {
      const ids = candidate.raw?.ids;
      const recall = candidate.raw?.extra?.recallEvent;
      const identifier = recall ? "recall-" + recall : ids?.nct ?? ids?.kNumber ?? ids?.doi ?? ids?.pmid;
      const change = candidate.raw?.extra?.priorObservation
        ? [candidate.structure.eventType, candidate.publishedAt, candidate.summary].join("|") : undefined;
      const deal = candidate.structure.eventType === "m_and_a" && candidate.lang === "zh"
        ? candidate.body?.match(/(?:收购|对)\s*([A-Z][a-zA-Z0-9]+)\s+Medical\b/) : null;
      const buyer = deal && candidate.body?.slice(0, deal.index).match(/^\s*([A-Z][a-zA-Z0-9]{3,})\s*$/gm)?.at(-1)?.trim();
      const eventTitle = deal && buyer ? buyer + " " + deal[1] : candidate.title;
      const grouped = groupItem({
        itemId: candidate.itemId, url: candidate.url, title: eventTitle, summary: candidate.summary, publishedAt: candidate.publishedAt,
        facts: candidate.structure.facts, identifier, change,
        action: candidate.structure.eventType, market: candidate.structure.region
      }, topicId, issueDate, [...memory.filter(record => record.lastIssueDate < issueDate), ...eventRecords, ...tentativeRecords.values()]);
      const eventKey = `${grouped.eventId}|${grouped.version}`;
      if (published.has(eventKey) || publishedThisRun.has(eventKey)) {
        mergedEvents[candidate.itemId] = grouped.eventId;
        continue;
      }
      if (grouped.record) tentativeRecords.set(grouped.eventId, grouped.record);
      const column = placement(candidate, issueDate, topicId, config);
      const clearance = /\bFDA clears?\b|510\(k\) clearance/i.test(candidate.title + " " + candidate.summary);
      const wording = (text: string) => clearance ? text.replace(/该批准/g, "该许可").replace(/(FDA|510\(k\))(\s*)批准/gi, "$1$2许可").replace(/获批(?=上市|用于|[，。]|$)/g, "获准") : text;
      const seen = candidate.raw?.firstSeenAt ?? candidate.raw?.collectedAt;
      const index = indexedAt(candidate.raw);
      const late = Boolean(index && column === "global" && Date.parse(candidate.publishedAt!) < Date.parse(global.start)) ||
        Boolean(seen && Number.isFinite(Date.parse(seen)) && !candidate.raw?.extra?.reconstruction
        && (beijingDate(new Date(seen)) > issueDate || (column === "global" && Date.parse(candidate.publishedAt!) < Date.parse(global.start))));
      const item: EditionItem = {
        placement: column,
        late,
        studyCountries: asArray(candidate.raw?.extra?.countries ?? candidate.countries),
        registryStatus: candidate.sourceId === "ctgov" ? String(candidate.raw?.extra?.overallStatus ?? "") : undefined,
        weekend: column === "global" && dayOfWeek(issueDate) === 1 && Date.parse(candidate.publishedAt!) < Date.parse(daily.start),
        reconstruction: Boolean(candidate.raw?.extra?.reconstruction),
        region: candidate.structure.region,
        market: candidate.market,
        itemId: candidate.itemId,
        eventId: grouped.eventId,
        eventVersion: grouped.version,
        sourceId: candidate.sourceId,
        sourceName: candidate.sourceName,
        lang: candidate.lang,
        section: candidate.structure.section,
        title: wording(candidate.writing.titleZh).replace(/[，,]全球领先.*$/, ""),
        url: candidate.url,
        publishedAt: candidate.publishedAt,
        score: candidate.score,
        summary: wording(candidate.writing.summaryZh).replace(/^结论先行[：:]\s*/, "").replace(/原文未提供/g, "已取得的材料未提供"),
        whyItMatters: wording(candidate.writing.whyItMatters),
        evidence: candidate.evidence,
        specialties: candidate.structure.specialties,
        eventType: candidate.structure.eventType
      };
      const existing = byEvent.get(grouped.eventId);
      if (!existing || existing.version < grouped.version || (existing.version === grouped.version && existing.item.score < item.score)) byEvent.set(grouped.eventId, { item, record: grouped.record, version: grouped.version });
    }

    const selected = [...byEvent.values()]
      .sort((a, b) => b.item.score - a.item.score || (b.item.publishedAt ?? "").localeCompare(a.item.publishedAt ?? "") || a.item.itemId.localeCompare(b.item.itemId));
    const selectedItems = selected.map((entry) => entry.item);
    for (const entry of selected) {
      const record = tentativeRecords.get(entry.item.eventId);
      // 同日、同一交易的次来源可能明确写了标的所在地。保留出处，绝不将其作为销售地。
      if (record && entry.item.region === "未知" && ["m_and_a", "financing"].includes(entry.item.eventType ?? "")) {
        const confirmed = record.itemIds.map(id => byId.get(id)).filter(c => c?.market?.basis === "交易标的");
        const other = confirmed[0];
        if (other?.market && confirmed.every(c => c?.market?.region === other.market?.region
          && [...(c?.market?.countries ?? [])].sort().join("|") === [...(other.market?.countries ?? [])].sort().join("|"))) {
          entry.item.region = other.market.region;
          entry.item.market = other.market;
          entry.item.marketSource = other.url;
        }
      }
    }
    const contentStatus: Edition["contentStatus"] = selectedItems.length ? "ready" : "no_qualifying_items";
    const parts = config.threePart && threePartSections(selectedItems, config);
    const plan = parts ? parts.flatMap(s => s.itemIds) : highlightIds(selectedItems, topicId, byId, config.selection.report);
    const briefModels = new Set<string>();
    const limits = config.selection.report.mobile;
    const featured: string[] = [];
    let visibleChars = 0;
    for (const id of plan) {
      const item = selectedItems.find(i => i.itemId === id)!;
      const candidate = byId.get(id)!;
      let record: BriefRecord | undefined;
      let copy: NonNullable<EditionItem["brief"]>;
      if (limits.depth) {
        if (!candidate.raw || !candidate.judgment.evidenceSupported) continue;
        let ctx = depthContext(item, candidate, config, id === plan[0], sourceFor(checks, item, window.end));
        depthContexts.set(id, ctx);
        record = briefs.get(ctx.key);
        // 仅复用同原文、同引文、同提示词的旧版双核记录。新版已有记录时绝不绕过它。
        if (!record && ctx.previousKey) {
          const archived = briefs.get(ctx.previousKey);
          const { presets, steps } = config.models;
          const old = presets[steps.write]?.legacyCacheModel;
          if (old && archived?.model === old && archived.brief.review?.model === old && presets[steps.score]?.legacyCacheModel === old) {
            record = archived;
            ctx = { ...ctx, key: ctx.previousKey };
          }
        }
        // 缺核查、过期或校对失败时，不用未复核的旧稿、原题或半句补位。
        if (!record || record.itemId !== id || depthErrors(item, candidate, record.brief, ctx, config).length) continue;
        depthContexts.set(id, ctx);
        // 即使超出本期篇幅，已核对的稿件下次也不应重写或计费。
        verifiedIds.add(id);
        copy = record.brief;
        const length = Array.from(copy.title + copy.body).length;
        if (!parts && visibleChars + length > limits.depth.maxIssueChars) continue;
        visibleChars += length;
      } else {
        record = briefs.get(briefKey(item, limits));
        const archived = !record && legacy ? briefs.get(archivedBriefKey(item, legacy)) : undefined;
        copy = record?.brief ?? extractBrief(item, limits, archived?.brief);
        if (!publishable(copy, limits)) continue;
        if (source === "live" && briefErrors(item, candidate, copy, config).length) continue;
      }
      item.brief = copy;
      featured.push(id);
      if (record) briefModels.add(record.model);
    }
    // 三段式跨科取材，未实际刊登的事件仍可在后续专科日入选。样稿不提交记忆。
    for (const entry of selected) {
      if (parts && (!options.production || !featured.includes(entry.item.itemId))) continue;
      const record = tentativeRecords.get(entry.item.eventId);
      if (record) eventRecords.push(record);
      publishRecords.push({ issueId: `${issueDate}__${topicId}`, issueDate, topicId, eventId: entry.item.eventId, version: entry.version, itemId: entry.item.itemId, publishedAt: new Date().toISOString() });
      publishedThisRun.add(`${entry.item.eventId}|${entry.version}`);
    }
    const headline = featured[0];
    const lead = selectedItems.find(i => i.itemId === headline);

    const topicSources = [...new Set([...topic.sources, ...config.selection.coverage.coreSourceIds, ...selectedItems.map(item => item.sourceId)])];
    const windowHealth = source === "pilot" ? health : await loadHealthFor({ windowStart: window.start, windowEnd: window.end }, options.snapshot);
    healthByDay[issueDate] = windowHealth;
    const topicHealth = windowHealth.filter((row) => topicSources.includes(row.sourceId));
    const blockedSources = topicHealth.filter((row) => row.status === "blocked" || row.status === "error");
    const truncated = topicHealth.filter((row) => row.pagination.truncated);
    const probeSources = config.sources.filter((entry) => topicSources.includes(entry.id) && entry.status === "probe");
    const restrictedSources = config.sources.filter((entry) => topicSources.includes(entry.id) && entry.status === "restricted");
    // 海外数据库是核心覆盖；中文监管和媒体仅作补充（plan v2.0）。
    const criticalIds = config.selection.coverage.coreSourceIds
      .filter((id) => topicSources.includes(id));
    const criticalRows = criticalIds.map((id) => topicHealth.find((row) => row.sourceId === id));
    const criticalMissing = criticalIds.filter((_, index) => !criticalRows[index]);
    const criticalFailed: HealthRow[] = [];
    for (const row of criticalRows) if (row && (row.status === "blocked" || row.status === "error")) criticalFailed.push(row);
    const blockedReasons: string[] = [];
    if (blockedSources.length) blockedReasons.push(`信源故障：${blockedSources.map((row) => `${row.sourceId}(${row.status})`).join("、")}`);
    if (truncated.length) blockedReasons.push(`分页/上限截断：${truncated.map((row) => row.sourceId).join("、")}`);
    if (probeSources.length) blockedReasons.push(`尚未接入候选信源：${probeSources.map((entry) => entry.id).join("、")}`);
    // restricted = 已确认反爬受限的源：披露在覆盖说明里，但不再是未知健康风险，不单独导致 degraded（D-023）。
    if (restrictedSources.length) blockedReasons.push(`反爬受限（restricted，不绕过，Mac Mini 复验待办）：${restrictedSources.map((entry) => entry.id).join("、")}`);
    if (source === "pilot") blockedReasons.push("历史快照在出版日之后取得；中文监管/媒体未接入，非当时可知");
    if (criticalMissing.length) blockedReasons.push(`窗口内无采集健康记录：${criticalMissing.join("、")}`);
    if (criticalFailed.length) blockedReasons.push(`关键源故障：${criticalFailed.map((row) => `${row.sourceId}(${row.status})`).join("、")}`);
    if (!config.selection.coverage.coreSourcesValidated) blockedReasons.push("新版核心信源逐源证据卡与连续采集验证尚未完成");
    const topicCandidates = candidates.filter((candidate) => candidate.topicIds.includes(topicId) && candidate.publishedAt && Date.parse(candidate.publishedAt) >= Date.parse(window.start) && Date.parse(candidate.publishedAt) < Date.parse(window.end));
    if (!topicCandidates.length) blockedReasons.push("窗口内无专题候选判断；尚不能认定为真实零事件");
    const pendingCount = candidates.filter(c => c.status !== "judged" && c.raw && needsJudgment(c.raw, issueDate, config)).length
      + (unjudged ?? []).filter(item => needsJudgment(item, issueDate, config)).length;
    if (pendingCount) blockedReasons.push(`窗口内待判断：${pendingCount} 条`);
    let healthStatus: Edition["healthStatus"] = "complete";
    if (criticalFailed.length >= 2) healthStatus = "blocked";
    else if (!config.selection.coverage.coreSourcesValidated || blockedSources.some((row) => criticalIds.includes(row.sourceId)) || truncated.some((row) => criticalIds.includes(row.sourceId)) || source === "pilot" || criticalMissing.length || criticalFailed.length || !topicCandidates.length || pendingCount) healthStatus = "degraded";

    const sections = parts ? parts.map(s => ({ ...s, itemIds: s.itemIds.filter(id => featured.includes(id)) })) : config.selection.report.sections.map((sectionId) => ({
      id: sectionId,
      name: columns[sectionId] ?? config.taxonomy.sections[sectionId]?.name ?? sectionId,
      itemIds: selectedItems.filter((item) => (columns[sectionId] ? item.placement : item.section) === sectionId).map((item) => item.itemId)
    }));
    const placed = new Set(sections.flatMap((section) => section.itemIds));
    if (!parts) for (const item of selectedItems) if (!placed.has(item.itemId)) sections[sections.length - 1].itemIds.push(item.itemId);

    const flash: Edition["flash"] = (parts ? sections.find(s => s.id === "flash")!.itemIds : []).map(itemId => {
      const item = selectedItems.find(i => i.itemId === itemId)!;
      return { itemId, title: item.brief!.title, url: item.url };
    });

    const verification = limits.depth && plan.map(id => [id, depthContexts.get(id)?.key, verifiedIds.has(id)]);
    const inputHash = sha256(stableStringify({ week, issueDate, topicId, window, selectedItems, healthStatus, blockedReasons, headline, plan, featured,
      ...(parts && { sections }), ...(verification && { verification }) }));
    const modelIds = [...new Set(selected.flatMap((entry) => Object.values(candidates.find((candidate) => candidate.itemId === entry.item.itemId)?.judgment.models ?? {})))].filter(Boolean);
    const edition: Edition = {
      ...(parts && { layout: "three-part" as const }),
      issueId: `${issueDate}__${topicId}`,
      issueDate,
      topicId,
      topicName: topic.name,
      windowStart: window.start,
      windowEnd: window.end,
      replay,
      runMode: replay ? "replay" : "live",
      contentStatus,
      healthStatus,
      headlineItemId: headline,
      briefCandidateIds: plan,
      highlightIds: featured,
      itemIds: selectedItems.map((item) => item.itemId),
      items: selectedItems,
      sections,
      flash,
      lede: { text: lead ? lead.brief?.title ?? lead.title : "本期暂无精选。", source: "template" },
      configHash: config.configHash,
      taxonomyHash: config.hashes.taxonomy,
      watchlistHash: config.hashes.watchlist,
      inputHash,
      judgmentVersion: selected.length ? shortHash(selected.map((entry) => entry.item.itemId).join(",")) : shortHash("empty"),
      modelIds: [...new Set([...modelIds, ...briefModels])],
      generatedAt: new Date().toISOString(),
      notes: [...(replay ? ["历史回放，含事后重建。"] : []), ...(healthStatus === "complete" ? [] : ["信源覆盖不完整。"])],
      blockedReasons
    };
    editions.push(edition);
  }

  const inputHash = sha256(stableStringify(editions.map((edition) => ({ issueId: edition.issueId, inputHash: edition.inputHash, ids: edition.itemIds }))));
  const snapshotHash = replay ? sha256(stableStringify({
    review: config.selection.report.mobile.depth ? "2.5" : "2.4",
    inputs: candidates.map(c => [c.itemId, c.judgment.inputHash, c.judgment.judgeVersion, c.score, c.failure, c.accepted, c.raw]),
    unjudged, healthByDay
  })) : undefined;
  const runId = shortHash(stableStringify({ week, mode: replay ? "replay" : "live", config: config.hashes, inputHash, snapshotHash }));

  // 只有 live 出版才推进出版记忆；replay 不得修改正式状态。
  return { editions, threePartProduction: !!(config.threePart && options.production), events: eventRecords, publishRecords, candidates, health, healthByDay, unjudged, mergedEvents, depthContexts, verifiedIds, runId, inputHash };
}

export async function publishLive(result: BuildResult, config: LoadedConfig, root = "daily-feed"): Promise<string[]> {
  if (config.threePart || result.editions.some(e => e.layout === "three-part")) {
    const [ed] = result.editions;
    if (!config.threePart || !result.threePartProduction || result.editions.length !== 1 ||
        ed.layout !== "three-part" || ed.replay || ed.runMode !== "live" || !ed.highlightIds?.length ||
        !ed.highlightIds.every(id => result.verifiedIds?.has(id))) throw new Error("三段式样稿禁止正式出版");
  }
  const written: string[] = [];
  for (const edition of result.editions) {
    const year = edition.issueDate.slice(0, 4);
    const originalDir = path.join(root, year, edition.issueId);
    let finalDir = originalDir;
    if (await exists(path.join(originalDir, "complete.json"))) {
      const prior = await readJsonIfExists<Edition>(path.join(originalDir, `${edition.issueId}.json`));
      if (prior?.configHash === edition.configHash && prior.inputHash === edition.inputHash) {
        written.push(originalDir);
        continue;
      }
      finalDir = path.join(root, year, `${edition.issueId}__rev-${result.runId}`);
      if (await exists(path.join(finalDir, "complete.json"))) {
        written.push(finalDir);
        continue;
      }
    }
    const stage = path.join(root, ".staging", `${edition.issueId}-${result.runId}`);
    await rm(stage, { recursive: true, force: true });
    await mkdir(path.join(stage, "internal"), { recursive: true });
    const json = JSON.stringify(edition, null, 2);
    const md = editionMarkdown(edition);
    const txt = editionText(edition);
    await writeTextAtomic(path.join(stage, "reader.txt"), txt);
    const html = readerHtml([edition]);
    await writeTextAtomic(path.join(stage, "reader.html"), html);
    const health = result.healthByDay?.[edition.issueDate] ?? result.health;
    const internal = internalMarkdown(edition, result.candidates, health, config);
    const sources = sourcesMarkdown(edition, health, config, result.candidates);
    await writeTextAtomic(path.join(stage, `${edition.issueId}.json`), `${json}\n`);
    await writeTextAtomic(path.join(stage, `${edition.issueId}.md`), md);
    await writeTextAtomic(path.join(stage, "internal", `${edition.issueId}.md`), internal);
    await writeTextAtomic(path.join(stage, "internal", `${edition.issueId}.sources.md`), sources);
    if (config.selection.report.mobile.depth) {
      await writeJsonAtomic(path.join(stage, "internal", "verification.json"), verificationAudit([edition], result));
    }
    const printed = new Set(publishedItems(edition).map(item => item.itemId));
    const misses = result.candidates.filter(c => relevant(c, edition, config) && !printed.has(c.itemId));
    await writeTextAtomic(path.join(stage, "internal", "misses.md"), "# 窗口内已判未入正文条目\n\n外部基准未提供，真实漏报数量未知。\n\n" +
      misses.map(c => `- ${c.itemId} · ${c.status} · ${c.score} · ${c.failure ?? (edition.itemIds.includes(c.itemId) ? "分栏上限或短稿未通过核验" : "栏目或重复事件")} · ${c.title}`).join("\n") + "\n");
    const complete = {
      issueId: edition.issueId, windowStart: edition.windowStart, windowEnd: edition.windowEnd, runId: result.runId,
      revisionOf: finalDir === originalDir ? undefined : originalDir,
      reader: "reader.txt", archive: "reader.html",
      files: ["reader.txt", `${edition.issueId}.json`, `${edition.issueId}.md`, `internal/${edition.issueId}.md`,
        `internal/${edition.issueId}.sources.md`, "internal/misses.md", "reader.html",
        ...(config.selection.report.mobile.depth ? ["internal/verification.json"] : [])],
      hashes: { text: sha256(txt), json: sha256(json), md: sha256(md), html: sha256(html) },
      publishedAt: new Date().toISOString(), contentStatus: edition.contentStatus, healthStatus: edition.healthStatus
    };
    await writeJsonAtomic(path.join(stage, "complete.json"), complete);
    if (process.env.AIHOT_FAULT === "publish-crash") throw new Error("fault injection: publish-crash before rename");
    await mkdir(path.dirname(finalDir), { recursive: true });
    await rename(stage, finalDir);
    written.push(finalDir);
  }
  if (root === "daily-feed") {
    await commitEvents(result.events);
    await commitPublished(result.publishRecords);
  }
  return written;
}

async function loadHealthFor(edition: Pick<Edition, "windowStart" | "windowEnd">, snapshot?: string): Promise<Array<{ sourceId: string; status: string; parsed: number; validDates: number; pagination: { pages: number; complete: boolean; truncated: boolean; reason?: string }; error?: string }>> {
  const rows = new Map<string, { sourceId: string; status: string; parsed: number; validDates: number; pagination: { pages: number; complete: boolean; truncated: boolean; reason?: string }; error?: string }>();
  let cursor = edition.windowStart.slice(0, 10);
  const end = edition.windowEnd.slice(0, 10);
  while (cursor <= end) {
    const latest = await readJsonIfExists<{ sources: Array<{ sourceId: string; status: string; parsed: number; validDates: number; pagination: { pages: number; complete: boolean; truncated: boolean; reason?: string }; error?: string }> }>(path.join(snapshot ?? ".", "data", "health", cursor, "latest.json"));
    for (const source of latest?.sources ?? []) {
      const current = rows.get(source.sourceId) ?? { sourceId: source.sourceId, status: "ok", parsed: 0, validDates: 0, pagination: { pages: 0, complete: true, truncated: false } };
      current.parsed += source.parsed;
      current.validDates += source.validDates;
      current.pagination.pages += source.pagination.pages;
      current.pagination.truncated = current.pagination.truncated || source.pagination.truncated;
      if (source.error) current.error = source.error;
      const severity: Record<string, number> = { ok: 0, no_update: 1, empty: 2, error: 3, blocked: 4 };
      if (severity[source.status] > severity[current.status]) current.status = source.status;
      rows.set(source.sourceId, current);
    }
    cursor = addDays(cursor, 1);
  }
  return [...rows.values()];
}

export async function publishReplay(result: BuildResult, config: LoadedConfig, week: string): Promise<string> {
  const lock = await acquireLock("daily-feed/replay", result.runId, "replay");
  try { return await stageReplay(result, config, week); }
  finally { await lock.release(); }
}

async function stageReplay(result: BuildResult, config: LoadedConfig, week: string): Promise<string> {
  const out = path.join("daily-feed", "replay", result.runId);
  if (await exists(path.join(out, "manifest.json"))) return out;
  const stage = path.join("daily-feed", "replay", `.staging-${result.runId}`);
  await rm(stage, { recursive: true, force: true });
  await mkdir(path.join(stage, "internal"), { recursive: true });
  await mkdir(path.join(stage, "coverage"), { recursive: true });
  for (const edition of result.editions) {
    await writeTextAtomic(path.join(stage, `${edition.issueDate}-${edition.topicId}.txt`), editionText(edition));
    const json = JSON.stringify({ ...edition, replay: true, runId: result.runId }, null, 2);
    const md = editionMarkdown(edition);
    const health = result.healthByDay?.[edition.issueDate] ?? result.health;
    await writeTextAtomic(path.join(stage, `${edition.issueDate}-${edition.topicId}.json`), `${json}\n`);
    await writeTextAtomic(path.join(stage, `${edition.issueDate}-${edition.topicId}.md`), md);
    await writeTextAtomic(path.join(stage, "internal", `${edition.issueDate}-${edition.topicId}.md`), internalMarkdown(edition, result.candidates, health, config));
    await writeTextAtomic(path.join(stage, "internal", `${edition.issueDate}-${edition.topicId}.sources.md`), sourcesMarkdown(edition, health, config, result.candidates));
  }
  const txt = readerText(result.editions);
  await writeTextAtomic(path.join(stage, "reader.txt"), txt);
  await writeTextAtomic(path.join(stage, "reader.html"), readerHtml(result.editions));
  const baseline = await readJsonIfExists<Array<{ itemId: string; label: string }>>(path.join("scripts", "fixtures", week + ".json"));
  const { trace, summary } = traceReplay(result, config, baseline);
  if (config.selection.report.mobile.depth) {
    await writeJsonAtomic(path.join(stage, "internal", "verification.json"), verificationAudit(result.editions, result));
  }
  await writeJsonAtomic(path.join(stage, "coverage", "trace.json"), trace);
  await writeJsonAtomic(path.join(stage, "coverage", "summary.json"), summary);
  await writeJsonAtomic(path.join(stage, "coverage", "health.json"), result.healthByDay);
  const contentHash = sha256(stableStringify(result.editions.map((edition) => ({ ...edition, generatedAt: null }))));
  const manifest = {
    runId: result.runId,
    week,
    mode: "offline-reconstruction",
    reader: "reader.txt",
    readerHash: sha256(txt),
    archive: "reader.html",
    generatedAt: new Date().toISOString(),
    contentHash,
    inputHash: result.inputHash,
    configHashes: config.hashes,
    editions: result.editions.map((edition) => ({
      issueId: edition.issueId, reader: edition.issueDate + "-" + edition.topicId + ".txt",
      highlightIds: edition.highlightIds, itemIds: edition.itemIds, inputHash: edition.inputHash,
      contentStatus: edition.contentStatus, healthStatus: edition.healthStatus, bodyCount: edition.items.length
    }))
  };
  await writeJsonAtomic(path.join(stage, "manifest.json"), manifest);
  if (await exists(out)) throw new Error("回放目录存在但没有完整清单，请核对该目录");
  await mkdir(path.dirname(out), { recursive: true });
  await rename(stage, out);
  return out;
}
