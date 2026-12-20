// 核心数据结构。所有阶段只通过这些结构交换数据；落盘为按天切分的 JSONL。
// 修改字段时同步更新 docs/ARCHITECTURE.md，并保证旧数据仍能读取（只加字段，不改含义）。

export type Tier = "T1" | "T1_5" | "T2";
export type SourceKind = "rss" | "web_list" | "pubmed" | "ctgov";
export type SourceStatus = "active" | "probe" | "paused";
export type SourceType = "clinical_trial_registry" | "academic" | "industry_media" | "company_source" | "regulatory_database";

/** ① 采集产物：一条统一格式的原始条目。data/raw/YYYY/MM/DD.jsonl（按采集日期）。 */
export interface Item {
  id: string;                    // 稳定 ID：sourceId + 标识符或规范化网址的哈希
  sourceId: string;
  sourceName: string;
  sourceType: SourceType;
  tier: Tier;
  url: string;                   // 原文链接
  canonicalUrl: string;          // 去掉跟踪参数后的网址，用于去重
  ids: { pmid?: string; nct?: string; doi?: string; kNumber?: string };
  title: string;
  summary?: string;              // feed / 接口自带的摘要
  body?: string;                 // ② 补全阶段取得的正文或摘要全文
  publishedAt: string | null;    // ISO 8601；没有可信日期时为 null（不进入当天日报）
  dateOnly: boolean;             // 原文只有日期没有时刻（CT.gov、PubMed）：进哪一期按首次采集时间算
  collectedAt: string;
  /** fresh：正常；stale：发现时已发布超过 48 小时（首次导入的存量、迟到的旧文），只归档不进日报；unknown_date：没有可信日期。 */
  freshness: "fresh" | "stale" | "unknown_date";
  lang?: string;
  extra?: Record<string, unknown>; // 信源特有字段，例如 CT.gov 的发起方、干预、状态
}

/** CT.gov 条目在 extra 里携带的结构化信息（② 补全）。 */
export interface CtgovExtra {
  stream: "new_registration" | "status_change" | "results_posted";
  statusBefore?: string;         // stream = status_change 时：上一次看到的状态
  overallStatus?: string;
  phase?: string[];
  leadSponsor?: { name: string; class: string };
  collaborators?: Array<{ name: string; class: string }>;
  interventions?: Array<{ type: string; name: string }>;
  isFdaRegulatedDevice?: boolean;
  sponsorType?: string;          // taxonomy.sponsorTypes 之一（规则判定或模型判定）
  sponsorTypeBy?: "rule" | "model";
}

/** ③ 判断产物。data/judged/YYYY/MM/DD.jsonl（按判断日期）。落选的也保存。 */
export interface Judgment {
  itemId: string;
  sourceId: string;
  tier: Tier;
  judgedAt: string;
  prefilter: { verdict: "PASS" | "BLOCK" | "UNKNOWN"; reason?: string };
  scores?: [number, number];     // 两次独立打分
  scoreWhy?: [string, string];
  scoreType?: string;            // 评分时识别的类型（regulatory / clinical_trial / product_business / research）
  avgScore?: number;
  threshold?: number;            // 按信源分级取的门槛
  passed: boolean;               // avgScore ≥ threshold；同事件归并在编排阶段做
  structure?: {
    eventType: string;
    specialties: string[];
    technologies: string[];
    companies: string[];
    region?: string | null;
    regulatoryStage?: string | null;
    facts: string[];             // 谁、做了什么、对什么、何时、关键数字（只取原文有的）
    terms: string[];             // 自由术语 → 术语台账
    sponsorType?: string | null; // 临床试验的发起方类型（规则判定，模糊时由模型判定）
  };
  writing?: { titleZh: string; summaryZh: string; whyItMatters: string; flashZh: string };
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
  origin: "feedback-page" | "cli" | "wechat" | "email";
}

/** 信源配置（config/sources.json）。 */
export interface SourceConfig {
  id: string;
  name: string;
  kind: SourceKind;
  sourceType: SourceType;
  tier: Tier;
  status: SourceStatus;
  dailyCap?: number;
  config: Record<string, any>;
  note?: string;
}

/** 一次采集中某个信源的健康记录。data/health/YYYY/MM/DD.jsonl。 */
export interface HealthRecord {
  runId: string;
  at: string;
  sourceId: string;
  status: SourceStatus;
  ok: boolean;
  fetched: number;     // 信源返回的条目数
  new: number;         // 去重后新增
  stale: number;       // 其中发现时已过期（只归档）
  errors: string[];
  ms: number;
}
