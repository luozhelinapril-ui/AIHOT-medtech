import type { Item, SourceConfig } from "../lib/types.ts";

/** 采集器返回的候选条目：由 collect/index.ts 补上 ID、规范网址、新鲜度等字段后落盘。 */
export type Candidate = Pick<Item, "url" | "title" | "summary" | "body" | "publishedAt" | "dateOnly" | "ids" | "lang" | "extra"> & {
  /** 去重用的稳定键（例如 pmid:123、nct:NCT01:new）；不填则用规范网址。 */
  key?: string;
};

export interface CollectContext {
  now: Date;
  /** 上次成功采集之后（留出余量）的时刻；首次采集为 now - 48h。 */
  since: Date;
  /** 这个规范网址是否已经采集过（用于少读详情页）。 */
  isKnown: (canonicalUrl: string) => boolean;
}

export interface CollectResult {
  candidates: Candidate[];
  errors: string[];
  /** 信源返回的原始条目数（去重前）。 */
  fetched: number;
  /** 条目落盘成功后再执行（例如保存 CT.gov 的状态基线）。 */
  commit?: () => void;
}

export type Collector = (source: SourceConfig, ctx: CollectContext) => Promise<CollectResult>;
