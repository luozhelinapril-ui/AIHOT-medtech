// ③ 判断：预筛 → 双评分 → 证据/数字核查 → 规则结构化 → 落盘（含落选与 pending）。
import path from "node:path";
import { readFile } from "node:fs/promises";
import { loadConfig } from "../lib/config.ts";
import type { Item, Judgment, JudgmentRecord, SourceConfig, Tier } from "../lib/types.ts";
import { appendJsonl, ensureDir, readJsonlTree, sha256, stableStringify, writeJsonAtomic } from "../lib/fsx.ts";
import { addDays, dayOfWeek, issueWindow } from "../lib/time.ts";
import { readAllRaw } from "../collect/index.ts";
import { readEnriched } from "../enrich/index.ts";
import { ModelClient, ModelError, type ModelCallResult } from "./model.ts";
import { businessEvent, inferItemEventType, inferSpecialties, inferTechnologies, inferTopics, prefilter, sectionOf, selectionTrack } from "./prefilter.ts";
import { commercialInput } from "./commercial.ts";
import { inferMarket } from "./markets.ts";
import { evidenceSupported, factErrors, normalizeEvidence } from "./evidence.ts";

interface Verdict {
  relevant: boolean;
  score: number;
  reason: string;
  titleZh?: string;
  summaryZh?: string;
  whyItMatters?: string;
  evidence?: string;
}

interface StructureVerdict {
  eventType: string;
  specialties: string[];
  technologies: string[];
  companies: string[];
  region?: string;
  regulatoryStage?: string;
  facts: string[];
  terms: string[];
}

export interface JudgeOptions {
  topicId?: string;
  itemId?: string;
  itemIds?: Set<string>;
  singleTopic?: boolean;
  week: string;
  offline?: boolean;
  rejudge?: boolean;
  structure?: boolean;
  maxCalls?: number;
  fetchImpl?: typeof fetch;
}

export interface JudgeSummary {
  week: string;
  judged: number;
  pending: number;
  unknown: number;
  failed: number;
  blocked: number;
  accepted: number;
  rejected: number;
  secondPass: number;
  cacheHits: number;
  modelCalls: number;
  files: string[];
  missingKey: boolean;
}

const isVerdict = (value: unknown): value is Verdict => {
  const record = value as Verdict;
  return typeof record?.relevant === "boolean" && Number.isFinite(record?.score) && record.score >= 0 && record.score <= 100 && typeof record.reason === "string";
};
type ClinicalText = NonNullable<Judgment["writing"]> & { evidence: string };
const isClinicalText = (value: unknown): value is ClinicalText =>
  ["titleZh", "summaryZh", "whyItMatters", "evidence"].every(key => {
    const field = (value as Record<string, unknown>)?.[key];
    return typeof field === "string" && field.trim().length > 0;
  });
const isStructure = (value: unknown): value is StructureVerdict => {
  const record = value as StructureVerdict;
  return typeof record?.eventType === "string" && Array.isArray(record?.specialties) && Array.isArray(record?.facts);
};

function sourceLabel(item: Item): string {
  if (item.sourceId === "pubmed") return "PubMed";
  if (item.sourceId === "ctgov") return "ClinicalTrials.gov";
  try {
    return new URL(item.url).hostname;
  } catch {
    return item.sourceId;
  }
}

function ruleStructure(item: Item): Judgment["structure"] & { by: "rule" } {
  const text = item.title + "\n" + (item.summary ?? "");
  const eventType = inferItemEventType(item);
  const specialties = inferSpecialties(text, item.topics ?? []);
  if (specialties[0] === "综合/跨专科" && typeof item.extra?.specialty === "string") {
    specialties[0] = item.extra.specialty;
  }
  return {
    eventType,
    section: sectionOf(eventType),
    specialties,
    region: inferMarket({ ...item, eventType }).region,
    technologies: inferTechnologies(text + "\n" + (item.body ?? "")),
    companies: [],
    facts: [],
    terms: [],
    by: "rule"
  };
}

function verifiedEventType(item: Item, proposed: string): string {
  if (item.sourceId === "ctgov" || item.sourceType === "academic") return inferItemEventType(item);
  return proposed;
}

function topicsForItem(item: Item): Array<{ topicId: string; label: string }> {
  let specific = (item.topics ?? []).filter((topic) => topic !== "*");
  if (specific.length > 1 && ["company_source", "industry_media"].includes(item.sourceType)) {
    specific = inferTopics(item.title + "\n" + (item.summary ?? ""), []);
  }
  specific = [...new Set(specific.filter((topic) => topic && topic !== "综合"))];
  if (specific.length) return specific.map((topicId) => ({ topicId, label: topicId }));
  return [{ topicId: "综合", label: "综合/跨专科" }];
}

function sameJudgment(prior: JudgmentRecord, current: JudgmentRecord): boolean {
  const withoutRunMetadata = (key: string, value: unknown) => key === "judgedAt" || key === "cacheHits" ? undefined : value;
  return JSON.stringify(prior, withoutRunMetadata) === JSON.stringify(current, withoutRunMetadata);
}

export async function runJudge(options: JudgeOptions): Promise<JudgeSummary> {
  const config = await loadConfig();
  if (dayOfWeek(options.week) !== 1) throw new Error(`--week 必须是周一，收到 ${options.week}`);
  const issueDates = [0, 1, 2, 3, 4].map((offset) => addDays(options.week, offset));
  const windows = issueDates.map((date) => issueWindow(date, config.calendar.window.days, config.calendar.window.endAt));
  const rangeStart = Date.parse(windows[0].start);
  const rangeEnd = Date.parse(windows[windows.length - 1].end);
  const archive = await readAllRaw();
  const badLines = archive.badLines;
  const items = archive.items.filter((item) => {
    if (options.itemId && options.itemId !== item.id) return false;
    if (options.itemIds && !options.itemIds.has(item.id)) return false;
    const publishedAt = Date.parse(item.publishedAt ?? "");
    return publishedAt >= rangeStart && publishedAt < rangeEnd;
  });
  const enriched = await readEnriched();
  const merged: Item[] = items.map((item) => {
    const extra = enriched.get(item.id);
    const body = item.body ?? extra?.body;
    return { ...item, body, ...(body && { bodyHash: sha256(body) }),
      ...(extra?.countries?.length && { extra: { ...item.extra, countries: item.extra?.countries ?? extra.countries } }) };
  });

  const prompts = {
    clinical: { write: await readFile("prompts/pilot-write.md", "utf8"), score: await readFile("prompts/pilot-score.md", "utf8") },
    commercial: { write: await readFile("prompts/business-write.md", "utf8"), score: await readFile("prompts/business-score.md", "utf8") }
  };
  const resultsPrompt = await readFile("prompts/clinical-results.md", "utf8");
  const structurePrompt = await readFile("prompts/structure.md", "utf8");
  const model = new ModelClient({ models: config.models, offline: options.offline, budget: config.selection.budget, maxCallsPerDay: options.maxCalls, fetchImpl: options.fetchImpl });
  const judgeVersion = sha256(stableStringify({ evidenceVersion: 3, prompts, resultsPrompt, structurePrompt: options.structure ? structurePrompt : null, models: config.models.steps, thresholds: config.selection.thresholds, config: config.hashes })).slice(0, 16);

  const outDir = path.join("data", "judged", options.week);
  await ensureDir(outDir);
  const existing = new Map<string, JudgmentRecord>();
  for (const record of (await readJudgments(options.week)).records) {
    const key = record.itemId + "|" + record.issueTopic;
    if ((existing.get(key)?.judgedAt ?? "") <= record.judgedAt) existing.set(key, record);
  }

  const pendingByTopic = new Map<string, JudgmentRecord[]>();
  const summary: JudgeSummary = { week: options.week, judged: 0, pending: 0, unknown: 0, failed: 0, blocked: 0, accepted: 0, rejected: 0, secondPass: 0, cacheHits: 0, modelCalls: 0, files: [], missingKey: false };
  const tierBySource = new Map<string, Tier>(config.sources.map((source) => [source.id, source.tier]));
  const pushRecord = (topicId: string, record: JudgmentRecord): void => {
    const key = record.itemId + "|" + record.issueTopic;
    const prior = existing.get(key);
    if (prior) {
      // 离线复核时缓存缺失会计入 summary.pending，已有合格判定继续可读。
      if (options.offline && prior.accepted && record.status !== "judged") return;
      if (sameJudgment(prior, record)) return;
    }
    existing.set(key, record);
    const list = pendingByTopic.get(topicId) ?? [];
    list.push(record);
    pendingByTopic.set(topicId, list);
  };
  const failRecord = (base: JudgmentRecord, error: unknown): void => {
    if (error instanceof ModelError) {
      base.status = error.code === "UNKNOWN_CHARGE" ? "unknown" : "pending";
      base.failure = `${error.code}: ${error.message}`;
      if (error.code === "KEY_MISSING") summary.missingKey = true;
      if (error.code === "UNKNOWN_CHARGE") summary.unknown++;
      else summary.pending++;
      summary.failed++;
    } else {
      base.status = "failed";
      base.failure = String(error);
      summary.failed++;
    }
  };

  interface FirstPass {
    topicId: string;
    item: Item;
    base: JudgmentRecord;
    input: string;
    sourceText: string;
    prompts: { write: string; score: string };
    threshold: number;
  }
  const firstPasses: FirstPass[] = [];

  for (const item of merged) {
    const topics = topicsForItem(item).filter(({ topicId }) => !options.topicId || options.topicId === topicId);
    const track = item.sourceType === "academic" || item.sourceType === "clinical_trial_registry"
      ? "clinical" : selectionTrack(inferItemEventType(item));
    const { write, score } = prompts[track];
    for (const { topicId, label } of options.singleTopic ? topics.slice(0, 1) : topics) {
      const key = `${item.id}|${label}`;
      const prior = existing.get(key);
      const source = config.sources.find((entry) => entry.id === item.sourceId) as SourceConfig | undefined;
      const pre = prefilter({ title: item.title, summary: item.summary, sourceType: source?.sourceType ?? "industry_media" });
      const reopened = prior?.prefilter?.verdict === "BLOCK" && pre.verdict === "PASS";
      if (prior?.status === "judged" && !options.rejudge && !reopened) continue;
      const sourceText = normalizeEvidence(`${item.title} ${item.summary ?? ""} ${item.body ?? ""}`);
      // 周五合刊前的眼科记录保留旧专题名，以命中同一输入的模型缓存。
      const topic = topicId === "ophthalmology" && !item.extra?.specialty && !/口腔|整形/.test(inferSpecialties(sourceText, item.topics ?? []).join())
        ? "眼科" : config.calendar.topics[topicId]?.name ?? label;
      const description = track === "commercial"
        ? commercialInput(item, config.selection.budget.businessInputChars)
        : (item.summary ?? "").slice(0, config.selection.budget.clinicalScreenChars);
      const input = JSON.stringify({ topic, source: sourceLabel(item), title: item.title, summary: description });
      const tier = item.tier ?? tierBySource.get(item.sourceId) ?? "T2";
      const base: JudgmentRecord = {
        itemId: item.id,
        issueTopic: label,
        judgedAt: new Date().toISOString(),
        judgeVersion,
        inputHash: sha256(input).slice(0, 16),
        status: "judged",
        prefilter: pre,
        accepted: false,
        cacheHits: 0,
        models: {},
        promptVersions: { write: sha256(write).slice(0, 12), score: sha256(score).slice(0, 12) }
      };
      if (pre.verdict === "BLOCK") {
        base.failure = `prefilter: ${pre.reason}`;
        summary.blocked++;
        pushRecord(topicId, base);
        continue;
      }
      firstPasses.push({ topicId, item, base, input, sourceText, prompts: prompts[track], threshold: config.selection.thresholds[tier] });
    }
  }

  // 在普通初筛耗尽预算之前，先完成交易、采购与器械安全的两轮判断。
  // 两批都沿用同一门槛、原文检查和按专题轮询的复评顺序。
  const priority: FirstPass[] = [], others: FirstPass[] = [];
  for (const fp of firstPasses) {
    const event = inferItemEventType(fp.item);
    (businessEvent(event) || event === "recall_safety" ? priority : others).push(fp);
  }
  for (const batch of [priority, others]) {
    // 第一阶段：每条只做一次初判（write 步）。初判不达标就不付第二次费用。
    const gated: Array<{ fp: FirstPass; first: ModelCallResult<Verdict> }> = [];
    for (const fp of batch) {
      try {
        const first = await model.callJson("write", fp.prompts.write, fp.input, isVerdict);
        fp.base.cacheHits += Number(first.cacheHit);
        if (first.cacheHit) summary.cacheHits++;
        else summary.modelCalls++;
        const writing = { titleZh: first.data.titleZh ?? "", summaryZh: first.data.summaryZh ?? "", whyItMatters: first.data.whyItMatters ?? "" };
        const evidence = first.data.evidence?.trim() ?? "";
        const supported = evidenceSupported(evidence, fp.sourceText);
        const errors = factErrors(fp.item, writing, fp.sourceText);
        fp.base.scores = [first.data.score];
        fp.base.avgScore = first.data.score;
        fp.base.threshold = fp.threshold;
        fp.base.writing = writing;
        fp.base.evidence = evidence;
        fp.base.evidenceSupported = supported;
        fp.base.models = { write: first.model };
        const gateFailure = [
          !first.data.relevant ? "初判不相关" : "",
          first.data.score < fp.threshold ? `初判 ${first.data.score} < 门槛 ${fp.threshold}，不进入二次评分` : "",
          !supported ? "证据无法逐段在原文找到" : "",
          ...errors,
          !(writing.titleZh && writing.summaryZh && writing.whyItMatters) ? "写作字段不完整" : ""
        ]
          .filter(Boolean)
          .join("; ");
        if (gateFailure) {
          fp.base.failure = gateFailure;
          fp.base.status = "judged";
          summary.judged++;
          pushRecord(fp.topicId, fp.base);
        } else {
          gated.push({ fp, first });
        }
      } catch (error) {
        failRecord(fp.base, error);
        pushRecord(fp.topicId, fp.base);
      }
    }

    // 第二阶段：只对初判达标的条目做二次评分；按专题轮询，避免预算集中耗在单一专题。
    const queues = new Map<string, typeof gated>();
    for (const entry of gated) {
      const list = queues.get(entry.fp.topicId) ?? [];
      list.push(entry);
      queues.set(entry.fp.topicId, list);
    }
    let progress = true;
    while (progress) {
      progress = false;
      for (const queue of queues.values()) {
        const entry = queue.shift();
        if (!entry) continue;
        progress = true;
        const { fp, first } = entry;
        try {
          const second = await model.callJson("score", fp.prompts.score, fp.input, isVerdict);
          fp.base.cacheHits += Number(second.cacheHit);
          if (second.cacheHit) summary.cacheHits++;
          else summary.modelCalls++;
          summary.secondPass++;
          const average = (first.data.score + second.data.score) / 2;
          let structure: Judgment["structure"] = ruleStructure(fp.item);
          let structureBy = "rule";
          if (options.structure) {
            try {
              const structured = await model.callJson("structure", structurePrompt, fp.input, isStructure);
              const eventType = verifiedEventType(fp.item, structured.data.eventType);
              structure = { eventType, section: sectionOf(eventType), specialties: structured.data.specialties, technologies: structured.data.technologies, companies: structured.data.companies, region: inferMarket({ ...fp.item, eventType }).region, regulatoryStage: structured.data.regulatoryStage, facts: structured.data.facts, terms: structured.data.terms };
              structureBy = "model";
              if (structured.cacheHit) summary.cacheHits++;
              else summary.modelCalls++;
            } catch (error) {
              if (error instanceof ModelError && error.code !== "INVALID_OUTPUT") throw error;
            }
          }
          fp.base.scores = [first.data.score, second.data.score];
          fp.base.avgScore = average;
          fp.base.structure = structure;
          fp.base.models = { write: first.model, score: second.model, ...(structureBy === "model" ? { structure: second.model } : {}) };
          fp.base.failure = [
            !second.data.relevant ? "二次评分判定不相关" : "",
            average < fp.threshold ? `均分 ${average.toFixed(1)} < 门槛 ${fp.threshold}` : ""
          ]
            .filter(Boolean)
            .join("; ") || undefined;
          // 双评达标后再读保留的研究摘要，避免只凭开头的方法段断言研究没有结果。
          if (!fp.base.failure && fp.item.sourceId === "pubmed" && (fp.item.summary?.length ?? 0) > config.selection.budget.clinicalScreenChars) {
            const expanded = JSON.stringify({ title: fp.item.title, summary: fp.item.summary });
            const revision = await model.callJson("write", resultsPrompt, expanded, isClinicalText);
            if (revision.cacheHit) { fp.base.cacheHits++; summary.cacheHits++; }
            else summary.modelCalls++;
            const { evidence, ...writing } = revision.data;
            const errors = factErrors(fp.item, writing, fp.sourceText);
            fp.base.evidenceSupported = evidenceSupported(evidence, fp.sourceText);
            if (!fp.base.evidenceSupported) errors.push("复核引文无法逐段在原文找到");
            fp.base.evidence = evidence;
            fp.base.writing = writing;
            fp.base.failure = errors.join("；") || undefined;
            fp.base.promptVersions.results = sha256(resultsPrompt).slice(0, 12);
            fp.base.models.results = revision.model;
            fp.base.inputHash = sha256(fp.input + expanded).slice(0, 16);
          }
          // 只有通过初判、原文核查与事实检查的记录才会进入二次评分队列。
          fp.base.accepted = !fp.base.failure;
          fp.base.status = "judged";
          summary.judged++;
          if (fp.base.accepted) summary.accepted++;
        } catch (error) {
          failRecord(fp.base, error);
        }
        pushRecord(fp.topicId, fp.base);
      }
    }
  }
  summary.rejected = summary.judged - summary.accepted;

  for (const [topicId, records] of pendingByTopic) {
    const file = path.join(outDir, `${topicId}.jsonl`);
    // 同一 item+topic 的新记录视为修正版本：追加，不覆盖历史。
    await appendJsonl(file, records);
    summary.files.push(file);
  }
  const manifest = { week: options.week, judgeVersion, at: new Date().toISOString(), summary, badLines, configHash: config.configHash };
  await writeJsonAtomic(path.join(outDir, "manifest.json"), manifest);
  return summary;
}

export async function readJudgments(week: string): Promise<{ records: JudgmentRecord[]; files: string[]; badLines: Array<{ file: string; line: number; error: string }> }> {
  return readJsonlTree(path.join("data", "judged", week));
}
