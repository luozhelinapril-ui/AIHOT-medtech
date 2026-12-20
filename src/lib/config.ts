// 读取 config/ 下的配置。配置是人维护的，代码只读不写（编辑建议被确认时除外）。
import { readFileSync } from "node:fs";
import { paths } from "./paths.ts";
import type { SourceConfig, Tier } from "./types.ts";

function load<T>(name: string): T {
  return JSON.parse(readFileSync(paths.config(name), "utf8")) as T;
}

export interface SelectionConfig {
  timezone: string;
  edition: {
    weekdays: number[];
    draftOnlyDays: string[];
    publishAt: string;
    checkEveryMinutes: number;
    collectEveryHours?: number;
    /** 出刊前多少分钟内每轮 tick 都采集判断，让出刊那一轮只需收尾 */
    prePublishMinutes?: number;
    /** 有具体时刻的条目：发布时间可以早于上一期出刊多少小时（采集延迟的宽限） */
    startGraceHours?: number;
    /** 只有日期的条目：日期可以早于上一期出刊那天多少天 */
    dateOnlyGraceDays?: number;
    /** 补追期最多往前追多少小时（第一期，或停机后距上一期超过这个时长） */
    catchUpHours?: number;
  };
  thresholds: Record<Tier, number>;
  writeFloor: number;
  report: {
    title?: string;
    headline: number; bodyMin: number; bodyMax: number; maxPerSourceInBody: number;
    flashMax: number; repeatWindowDays: number; sections: string[];
  };
  budget: { maxLlmCallsPerDay: number; maxCostPerDayCny: number };
}

export interface Taxonomy {
  sections: Record<string, { name: string; eventTypes: string[] }>;
  eventTypes: Record<string, string>;
  specialties: string[];
  technologies: string[];
  regions: string[];
  sponsorTypes: string[];
}

export interface Watchlist {
  terms: Array<{ term: string; synonyms: string[]; active: boolean; origin: string }>;
  muted: string[];
}

export interface ModelPreset {
  baseUrlEnv: string; apiKeyEnv: string; model?: string; modelEnv?: string; jsonMode?: boolean;
  extra?: Record<string, unknown>;
  /** 每百万 token 的价格（人民币），用于估算花费；不填则只计 token 数。 */
  priceCnyPerMTok?: { input: number; output: number };
}
export interface ModelsConfig { presets: Record<string, ModelPreset>; steps: Record<string, string> }

export const loadSources = () => load<{ sources: SourceConfig[] }>("sources.json").sources;
export const loadSelection = () => load<SelectionConfig>("selection.json");
export const loadTaxonomy = () => load<Taxonomy>("taxonomy.json");
export const loadWatchlist = () => load<Watchlist>("watchlist.json");
export const loadModels = () => load<ModelsConfig>("models.json");
