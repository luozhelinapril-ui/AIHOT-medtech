// 配置加载与启动校验。任何不一致都在启动时抛错，不带着坏配置跑。
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Calendar, SourceConfig } from "./types.ts";
import { sha256, stableStringify } from "./fsx.ts";

export interface Selection {
  version: string;
  timezone: string;
  thresholds: Record<string, number>;
  writeFloor: number;
  coverage: { coreSourcesValidated: boolean; coreSourceIds: string[] };
  report: {
    headline: number;
    mobile: {
      maxHighlights: number; titleChars: number; bodyChars: number; totalChars: number;
      clinicalOutcomePattern: string; secondaryPattern: string;
      depth?: {
        targetStories: number; minIssueChars: number; maxIssueChars: number; storyChars: number;
        leadTarget: number; storyTarget: number; draftAttempts: number;
        maxRegistrations: number; sourceChars: number; technologyPattern: string; resultsPattern: string;
      };
      archivedV23?: { titleChars: number; bodyChars: number };
    };
    repeatWindowDays: number;
    sections: string[];
    globalEvents: string[];
    surgicalRecallPattern: string;
    majorClinicalPattern: string;
    preclinicalPattern: string;
    frontierPattern: string;
  };
  budget: {
    maxLlmCallsPerDay: number;
    maxCostPerDayCny: number;
    maxOutputTokens: number;
    briefOutputTokens: number;
    reviewContext?: { openingLines: number; matchChars: number; fragmentChars: number };
    businessInputChars: number;
    clinicalScreenChars: number;
    conservativeCnyPerMillion: Record<string, { input: number; output: number }>;
  };
  terms: { windowDays: number; minOccurrences: number; minSourceTypes: number; crossTopicMinTopics: number };
}

export interface Queries {
  version: string;
  pubmed: Record<string, string>;
  ctgovConditions: Record<string, string>;
  specialtyByBranch?: Record<string, string>;
  pubmedBranches?: Record<string, Record<string, string>>;
  ctgovConditionsBranches?: Record<string, Record<string, { condition: string; intervention: string }>>;
}

export interface Taxonomy {
  version: string;
  sections: Record<string, { name: string; eventTypes: string[] }>;
  eventTypes: Record<string, string>;
  specialties: string[];
  topics: Record<string, string[]>;
  specialtyQuality?: Record<string, { holdWhen: string; unless: string; reason: string }>;
  topicQuality?: Record<string, { holdWhen: string; unless: string; reason: string }>;
  technologies: string[];
  regions: string[];
  sponsorTypes: string[];
}

export interface WatchlistTerm {
  term: string;
  synonyms: string[];
  active: boolean;
  origin: string;
}
export interface Watchlist {
  version: string;
  terms: WatchlistTerm[];
  muted: string[];
}

export interface ModelsConfig {
  version: string;
  presets: Record<string, {
    baseUrlEnv: string; apiKeyEnv: string; model?: string; modelEnv?: string; jsonMode?: boolean;
    extra?: { thinking?: { type: "disabled" | "enabled" } };
    legacyCacheModel?: string;
    legacyModelsHash?: string;
  }>;
  steps: Record<string, string>;
}

export interface LoadedConfig {
  threePart?: { general: number; specialty: number; flash: number };
  calendar: Calendar;
  sources: SourceConfig[];
  queries: Queries;
  selection: Selection;
  taxonomy: Taxonomy;
  watchlist: Watchlist;
  models: ModelsConfig;
  hashes: Record<string, string>;
  configHash: string;
  depthPrompts?: { write: string; check: string; format: { lead: string; story: string; compress: string } };
}

export async function loadConfig(threePartMode = false): Promise<LoadedConfig> {
  const CONFIG_DIR = process.env.AIHOT_CONFIG_DIR ?? "config";
  const read = async (name: string): Promise<string> => readFile(path.join(CONFIG_DIR, `${name}.json`), "utf8");
  const [calendarText, sourcesText, queriesText, selectionText, taxonomyText, watchlistText, modelsText] = await Promise.all(
    ["calendar", "sources", "queries", "selection", "taxonomy", "watchlist", "models"].map(read)
  );
  const calendar = JSON.parse(calendarText) as Calendar;
  const sources = (JSON.parse(sourcesText) as { sources: SourceConfig[] }).sources;
  const queries = JSON.parse(queriesText) as Queries;
  const selection = JSON.parse(selectionText) as Selection;
  const taxonomy = JSON.parse(taxonomyText) as Taxonomy;
  const watchlist = JSON.parse(watchlistText) as Watchlist;
  const models = JSON.parse(modelsText) as ModelsConfig;
  validate({ calendar, sources, queries, selection, taxonomy, watchlist, models });
  const hashes: Record<string, string> = {
    calendar: sha256(calendarText),
    sources: sha256(sourcesText),
    queries: sha256(queriesText),
    selection: sha256(selectionText),
    taxonomy: sha256(taxonomyText),
    watchlist: sha256(watchlistText),
    models: sha256(modelsText)
  };
  let threePart: LoadedConfig["threePart"];
  if (threePartMode) {
    const layout = await read("three-part");
    const limits = JSON.parse(layout);
    if (!selection.report.mobile.depth || ![limits.general, limits.specialty, limits.flash].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new Error("三段式需要深度核验和有效的分栏上限");
    }
    threePart = limits;
    hashes.threePart = sha256(layout);
  }
  let depthPrompts: LoadedConfig["depthPrompts"];
  if (selection.report.mobile?.depth) {
    const prompt = (name: string) => readFile(path.join(CONFIG_DIR, "..", "prompts", name), "utf8");
    const format = JSON.parse(await prompt("depth-format.json"));
    if (![format.lead, format.story, format.compress].every(s => typeof s === "string" && s.trim())) throw new Error("缺少深度稿篇幅要求");
    depthPrompts = { write: await prompt("mobile-depth.md"), check: await prompt("verify-depth.md"), format };
    hashes.depthPrompts = sha256(stableStringify(depthPrompts));
  }
  return { threePart, calendar, sources, queries, selection, taxonomy, watchlist, models, hashes, depthPrompts, configHash: sha256(stableStringify(hashes)) };
}

export function validate(config: Omit<LoadedConfig, "hashes" | "configHash">): void {
  const { calendar, sources, queries, selection, taxonomy } = config;
  const errors: string[] = [];
  const byId = new Map(sources.map((source) => [source.id, source]));
  if (byId.size !== sources.length) errors.push("sources.json 存在重复 id");
  const knownTopics = Object.keys(calendar.topics);
  for (const [weekday, topic] of Object.entries(calendar.weekdays)) {
    if (!knownTopics.includes(topic)) errors.push(`weekdays.${weekday} 指向不存在的专题 ${topic}`);
    if (!taxonomy.topics[topic]) errors.push(`taxonomy.topics 缺少 ${topic} 的归并`);
  }
  if (Object.keys(calendar.weekdays).sort().join(",") !== "1,2,3,4,5") errors.push("weekdays 必须恰好是周一到周五");
  if (typeof selection.coverage?.coreSourcesValidated !== "boolean") errors.push("selection.coverage.coreSourcesValidated 必须为布尔值");
  if (!Array.isArray(selection.coverage?.coreSourceIds) || !selection.coverage.coreSourceIds.length) errors.push("selection.coverage.coreSourceIds 必须列出核心信源");
  else for (const id of selection.coverage.coreSourceIds) if (!byId.has(id)) errors.push(`核心信源 ${id} 不存在`);
  for (const topic of knownTopics) {
    const entry = calendar.topics[topic];
    if (!entry.sources?.length) {
      errors.push(`calendar.topics.${topic}.sources 为空`);
      continue;
    }
    for (const sourceId of entry.sources) {
      const source = byId.get(sourceId);
      if (!source) {
        errors.push(`calendar.topics.${topic}.sources 引用了不存在的信源 ${sourceId}`);
        continue;
      }
      if (!source.specialties.includes("*") && !source.specialties.includes(topic)) {
        errors.push(`信源 ${sourceId} 的 specialties 未覆盖专题 ${topic}（${source.specialties.join(",")}）`);
      }
    }
    if (!queries.pubmed[topic]) errors.push(`queries.pubmed 缺少 ${topic}`);
    if (!queries.ctgovConditions[topic]) errors.push(`queries.ctgovConditions 缺少 ${topic}`);
    if (entry.queryId.pubmed !== topic || entry.queryId.ctgov !== topic) errors.push(`calendar.topics.${topic}.queryId 指向错误`);
  }
  for (const [branch, name] of Object.entries(queries.specialtyByBranch ?? {})) {
    const [topic, key] = branch.split(":");
    if (!taxonomy.topics[topic]?.includes(name) || (key && !queries.pubmedBranches?.[topic]?.[key] && !queries.ctgovConditionsBranches?.[topic]?.[key])) {
      errors.push(`检索分支 ${branch} 与专科 ${name} 不匹配`);
    }
  }
  for (const topic of Object.keys(queries.pubmedBranches ?? {})) if (!knownTopics.includes(topic)) errors.push(`pubmedBranches 指向未知专题 ${topic}`);
  for (const topic of Object.keys(queries.ctgovConditionsBranches ?? {})) if (!knownTopics.includes(topic)) errors.push(`ctgovConditionsBranches 指向未知专题 ${topic}`);
  for (const [name, rule] of Object.entries(taxonomy.specialtyQuality ?? {})) {
    if (!Object.values(taxonomy.topics).flat().includes(name)) errors.push(`taxonomy.specialtyQuality 指向未知专科 ${name}`);
    try { new RegExp(rule.holdWhen, "i"); new RegExp(rule.unless, "i"); }
    catch { errors.push(`taxonomy.specialtyQuality.${name} 正则表达式非法`); }
  }
  for (const [topic, rule] of Object.entries(taxonomy.topicQuality ?? {})) {
    if (!knownTopics.includes(topic)) errors.push(`taxonomy.topicQuality 指向未知专题 ${topic}`);
    try { new RegExp(rule.holdWhen, "i"); new RegExp(rule.unless, "i"); }
    catch { errors.push(`taxonomy.topicQuality.${topic} 正则表达式非法`); }
  }
  for (const section of selection.report.sections) if (!taxonomy.sections[section] && !["global", "specialty", "frontier"].includes(section)) errors.push(`selection.sections 引用了未知栏目 ${section}`);
  if (selection.report.sections.includes("global")) {
    if (selection.report.sections.join(",") !== "global,specialty,frontier") errors.push("日报须按全球、专科、前沿编排");
    for (const event of selection.report.globalEvents) if (!taxonomy.eventTypes[event]) errors.push(`未知要闻事件 ${event}`);
    for (const pattern of [selection.report.mobile?.clinicalOutcomePattern, selection.report.mobile?.secondaryPattern, selection.report.surgicalRecallPattern, selection.report.preclinicalPattern, selection.report.majorClinicalPattern, selection.report.frontierPattern]) {
      if (!pattern) errors.push("缺少栏目筛选条件");
      else try { new RegExp(pattern, "i"); } catch { errors.push("栏目筛选条件非法"); }
    }
    const mobile = selection.report.mobile;
    if (![mobile?.maxHighlights, mobile?.titleChars, mobile?.bodyChars, mobile?.totalChars].every(n => Number.isInteger(n) && n > 0)) errors.push("手机阅读规格无效");
    if (mobile?.archivedV23 && ![mobile.archivedV23.titleChars, mobile.archivedV23.bodyChars].every(n => Number.isInteger(n) && n > 0)) errors.push("旧版短稿规格无效");
    if (mobile && mobile.totalChars < 2) errors.push("短稿需要同时容纳标题和正文");
    const depth = mobile?.depth;
    if (depth) {
      const { targetStories, minIssueChars, maxIssueChars, storyChars, maxRegistrations, sourceChars } = depth;
      if (![targetStories, minIssueChars, maxIssueChars, storyChars, sourceChars, depth.leadTarget, depth.storyTarget, depth.draftAttempts].every(n => Number.isInteger(n) && n > 0)
        || !Number.isInteger(maxRegistrations) || maxRegistrations < 0 || maxRegistrations > targetStories
        || depth.leadTarget > mobile.totalChars || depth.storyTarget > storyChars
        || targetStories > mobile.maxHighlights || minIssueChars > maxIssueChars || storyChars > mobile.totalChars
        || mobile.totalChars > maxIssueChars || mobile.totalChars + (targetStories - 1) * storyChars < minIssueChars) errors.push("深度版条数或篇幅配置无效");
      for (const pattern of [depth.technologyPattern, depth.resultsPattern]) {
        if (!pattern) errors.push("缺少深度版筛选条件");
        else try { new RegExp(pattern, "i"); } catch { errors.push("深度版正则表达式非法"); }
      }
    }
    const budget = selection.budget;
    // 在采集前拦截配置错配。需要相应费率的只有实际启用的模型。
    const { models } = config;
    for (const stage of ["write", "score", "structure"]) {
      if (!models.steps[stage]) errors.push(`models.steps 缺少 ${stage}`);
    }
    for (const key of new Set(Object.values(models.steps))) {
      const preset = models.presets[key];
      const model = preset?.modelEnv ? process.env[preset.modelEnv] : preset?.model;
      const rates = model && budget.conservativeCnyPerMillion?.[model];
      if (!model) errors.push(`模型未配置 ${key}`);
      else if (!rates || ![rates.input, rates.output].every(n => Number.isFinite(n) && n > 0))
        errors.push(`模型 ${key} 缺少有效的专科预算单价`);
    }
    const context = budget.reviewContext;
    if (context && ![context.openingLines, context.matchChars, context.fragmentChars].every(n => Number.isSafeInteger(n) && n > 0)) {
      errors.push("核验材料的开头行数、匹配长度和短句长度须为正整数");
    }
    if (!Number.isInteger(budget.briefOutputTokens) || budget.briefOutputTokens <= 0 || budget.briefOutputTokens > budget.maxOutputTokens) errors.push("短稿输出上限无效");
    if (![budget.clinicalScreenChars, budget.businessInputChars, budget.maxOutputTokens, budget.maxCostPerDayCny, budget.maxLlmCallsPerDay].every(n => Number.isFinite(n) && n > 0)) errors.push("模型预算配置无效");
  }
  if (errors.length) throw new Error(`配置校验失败：\n- ${errors.join("\n- ")}`);
}
