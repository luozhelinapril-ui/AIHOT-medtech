// 核心数据结构。所有阶段只通过这些结构交换数据；落盘为按天切分的 JSONL。
// 修改字段时同步更新 docs/ARCHITECTURE.md，并保证旧数据仍能读取（只加字段，不改含义）。

export type Tier = "T1" | "T1_5" | "T2";
export type SourceKind = "rss" | "web_list" | "pubmed" | "ctgov" | "openfda";
export type SourceType = "clinical_trial_registry" | "academic" | "industry_media" | "company_source" | "regulatory_database";

export interface Issue {
  issueId: string;
  issueDate: string;
  topicId: string;
  windowStart: string;
  windowEnd: string;
  replay: boolean;
  itemIds: string[];
  headlineItemId?: string;
  shortEdition?: boolean;
  contentStatus: "normal" | "short" | "insufficient" | "ready" | "no_qualifying_items";
  healthStatus: "complete" | "degraded" | "blocked";
  configHash: string;
  inputHash: string;
  generatedAt: string;
}

/** ① 采集产物：一条统一格式的原始条目。data/raw/YYYY/MM/DD.jsonl（按采集日期）。 */
export interface Item {
  id: string;                    // 稳定 ID：sourceId + 标识符或规范化网址的哈希
  sourceId: string;
  sourceType: SourceType;
  tier: Tier;
  url: string;                   // 原文链接
  canonicalUrl: string;          // 去掉跟踪参数后的网址，用于去重
  ids: { pmid?: string; nct?: string; doi?: string; kNumber?: string };
  title: string;
  summary?: string;              // feed / 接口自带的摘要
  body?: string;                 // ② 补全阶段取得的正文或摘要全文
  publishedAt: string | null;    // ISO 8601；没有可信日期时为 null（不进入当天日报）
  collectedAt: string;
  lang?: string;
  topics?: string[];               // 采集时记录的专题候选：["*"]=通用源
  datePrecision?: "datetime" | "date" | "relative" | "unknown";
  dateSource?: "feed" | "detail" | "filename" | "relative" | "api" | "unknown";
  firstSeenAt?: string;
  extra?: Record<string, unknown>; // 信源特有字段，例如 CT.gov 的发起方、干预、状态
}

/** CT.gov 条目在 extra 里携带的结构化信息（② 补全）。 */
export interface CtgovExtra {
  stream: "new_registration" | "status_change" | "results_posted";
  overallStatus?: string;
  phase?: string[];
  leadSponsor?: { name: string; class: string };
  collaborators?: Array<{ name: string; class: string }>;
  interventions?: Array<{ type: string; name: string }>;
  isFdaRegulatedDevice?: boolean;
  sponsorType?: string;          // taxonomy.sponsorTypes 之一（规则判定或模型判定）
  sponsorTypeBy?: "rule" | "model";
}

/** ③ 判断产物。data/judged/YYYY/MM/DD.jsonl。落选的也保存。 */
export interface Judgment {
  itemId: string;
  judgedAt: string;
  prefilter: { verdict: "PASS" | "BLOCK" | "UNKNOWN"; reason?: string };
  scores?: number[];             // 初判分；进入二次评分时为 [初判, 二次]
  avgScore?: number;
  threshold?: number;            // 按信源分级取的门槛
  selected: boolean;             // avgScore ≥ threshold 且通过归并检查
  structure?: {
    eventType: string;
    section: string;
    specialties: string[];
    technologies: string[];
    companies: string[];
    region?: string;
    regulatoryStage?: string;
    facts: string[];             // 谁、做了什么、对什么、何时、关键数字（只取原文有的）
    terms: string[];             // 自由术语 → 术语台账
  };
  writing?: { titleZh: string; summaryZh: string; whyItMatters: string };
  promptVersions: Record<string, string>; // 步骤 → 提示词内容哈希
  models: Record<string, string>;         // 步骤 → 模型名
}

/** ⑦ 反馈事件。data/feedback/judgments.jsonl，只追加、不改写、不删除。 */
export interface FeedbackEvent {
  eventId: string;
  timestamp: string;
  action: "up" | "down" | "rescore" | "missed" | "term_accept" | "term_mute" | "suggestion_accept" | "suggestion_reject";
  itemId?: string;
  url?: string;                  // action = missed 时：应该入选却没进的链接
  score?: number;                // action = rescore 时：0–100
  term?: string;
  suggestionId?: string;
  note?: string;
  snapshot?: { avgScore?: number; selected?: boolean; titleZh?: string };
  origin: "feedback-page" | "cli";
}

// ───────────────────────── S1–S5 正式流水线类型 ─────────────────────────

export type SourceStatus = "active" | "probe" | "restricted" | "disabled";
export type HealthState = "ok" | "no_update" | "empty" | "error" | "blocked";

/** config/sources.json 的一个信源。 */
export interface SourceConfig {
  id: string;
  name: string;
  kind: SourceKind;
  status: SourceStatus;
  tier: Tier;
  sourceType: SourceType;
  lang: "zh" | "en" | "mixed";
  specialties: string[];
  url?: string;
  config: {
    feedUrls?: string[];
    listUrls?: string[];
    pagination?: { mode: "query"; param: string; startAt: number; maxPages: number; step?: number; urlTemplate?: string };
    itemUrlPattern?: string;
    dateFromFilename?: boolean;
    listDatePatterns?: string[];
    detailDatePatterns?: string[];
    maxItemsPerRun?: number;
    query?: string;
    conditions?: string;
    maxRecords?: number;
    specialty?: string;
    summaryPattern?: string;
  };
}

export interface Calendar {
  version: string;
  timezone: string;
  window: { mode: "rolling"; days: number; endAt: string };
  weekdays: Record<string, string>;
  topics: Record<string, {
    name: string;
    focus: string;
    sources: string[];
    queryId: { pubmed: string; ctgov: string };
    watchlist: string;
    reportPolicy: string;
  }>;
}

/** 采集游标：持久保存每源上次成功的时间与分页位置；replay/backfill 不推进。 */
export interface Cursor {
  sourceId: string;
  mode: "daily" | "backfill";
  lastRunAt: string;
  lastCollectedDate: string;
  lastPublishedAt?: string;
  lastPage?: number;
  lastQueryFrom?: string;
  lastQueryTo?: string;
  notes?: string[];
}

export interface PaginationState {
  pages: number;
  complete: boolean;
  truncated: boolean;
  reason?: string;
}

/** 信源健康：HTTP 200 不等于成功；零条也要区分“正常无更新”和“异常”。 */
export interface SourceHealth {
  runId: string;
  sourceId: string;
  kind: SourceKind;
  urls: string[];
  status: HealthState;
  httpStatuses: number[];
  parsed: number;
  validDates: number;
  duplicates: number;
  earliest?: string;
  latest?: string;
  pagination: PaginationState;
  error?: string;
  lastSuccessAt?: string;
  durationMs: number;
  snapshots: string[];
}

export interface CollectionRun {
  runId: string;
  mode: "daily" | "backfill";
  collectionDate: string;
  startedAt: string;
  finishedAt: string;
  sources: SourceHealth[];
  newItems: number;
  duplicates: number;
  badLines: Array<{ file: string; line: number; error: string }>;
}

/** ⑦ 判断产物（正式版）。落选的也保存，unknown 单独标记。 */
export interface JudgmentRecord {
  itemId: string;
  issueTopic: string;
  judgedAt: string;
  judgeVersion: string;
  inputHash: string;
  status: "judged" | "pending" | "unknown" | "failed";
  prefilter: { verdict: "PASS" | "BLOCK" | "UNKNOWN"; reason?: string };
  scores?: number[];
  avgScore?: number;
  threshold?: number;
  accepted: boolean;
  structure?: Judgment["structure"];
  writing?: Judgment["writing"];
  evidence?: string;
  evidenceSupported?: boolean;
  failure?: string;
  cacheHits: number;
  models: Record<string, string>;
  promptVersions: Record<string, string>;
}

export interface ReaderBrief {
  title: string;
  body: string;
  mode: "judged" | "extract";
  // 依次对应标题、各自然段。只记录定位、复核状态与摘要哈希，不把原始材料贴进手机稿。
  review?: {
    role: "lead" | "story";
    paragraphs: string[];
    refs: number[][];
    model: string;
    digest: string;
    primary?: { url: string; label: string; checkedAt: string; corrects?: boolean };
  };
  promptHash?: string;
}

export interface EditionItem {
  brief?: ReaderBrief;
  placement?: "global" | "specialty" | "frontier";
  region?: string;
  market?: import("../judge/markets.ts").Market;
  marketSource?: string;
  weekend?: boolean;
  late?: boolean;
  registryStatus?: string;
  studyCountries?: string[];
  reconstruction?: boolean;
  itemId: string;
  eventId: string;
  eventVersion: number;
  sourceId: string;
  sourceName: string;
  lang: string;
  section: string;
  title: string;
  url: string;
  publishedAt: string | null;
  score: number;
  summary: string;
  whyItMatters: string;
  evidence: string;
  specialties: string[];
  eventType?: string;
}

export interface Edition {
  layout?: "three-part";
  issueId: string;
  issueDate: string;
  topicId: string;
  topicName: string;
  windowStart: string;
  windowEnd: string;
  replay: boolean;
  runMode: "replay" | "live";
  contentStatus: "normal" | "short" | "insufficient" | "ready" | "no_qualifying_items";
  healthStatus: "complete" | "degraded" | "blocked";
  headlineItemId?: string;
  // 短稿核查前的候选和最终可推送的条目分开，防止无可用短稿时退回长文。
  briefCandidateIds?: string[];
  highlightIds?: string[];
  itemIds: string[];
  items: EditionItem[];
  sections: Array<{ id: string; name: string; itemIds: string[] }>;
  flash: Array<{ itemId: string; title: string; url: string }>;
  lede: { text: string; source: "model" | "template" | "none" };
  configHash: string;
  taxonomyHash: string;
  watchlistHash: string;
  inputHash: string;
  judgmentVersion: string;
  modelIds: string[];
  generatedAt: string;
  notes: string[];
  blockedReasons: string[];
}

/** 事件记忆：跨周去重与版本，落 data/events/events.jsonl（只追加）。 */
export interface EventRecord {
  identity?: string;
  studyPeriod?: string;
  action?: string;
  market?: string;
  eventId: string;
  topicId: string;
  version: number;
  fingerprint: string;
  firstIssueDate: string;
  lastIssueDate: string;
  itemIds: string[];
  urls: string[];
  titleFingerprint: string;
  titleTokens: string[];
  facts: string[];
  publishedAt: string | null;
}

/** 术语台账：data/terms/ledger.jsonl（只追加）。 */
export interface TermRecord {
  term: string;
  normalized: string;
  topicId: string;
  itemId: string;
  sourceId: string;
  sourceType: SourceType;
  issueDate: string;
  createdAt: string;
}

/** 编辑建议：reports/weekly-editor/<runId>.json + .md，等待 ZL 确认。 */
export interface TermSuggestion {
  suggestionId: string;
  kind: "term" | "cross_topic_term";
  term: string;
  topicId: string | null;
  occurrences: number;
  sourceTypes: string[];
  firstSeen: string;
  lastSeen: string;
  status: "pending" | "accepted" | "rejected";
  evidenceItemIds: string[];
}
