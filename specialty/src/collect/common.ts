// 采集公共类型与工具：统一 Item、快照、健康记录。
import path from "node:path";
import type { Calendar, SourceConfig, SourceHealth, SourceType, Tier } from "../lib/types.ts";
import { BlockedError, type FetchResult } from "../lib/http.ts";
import { ensureDir, sha256 } from "../lib/fsx.ts";
import { writeFile } from "node:fs/promises";

export interface RawItem {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceType: SourceType;
  tier: Tier;
  url: string;
  canonicalUrl: string;
  ids: { pmid?: string; nct?: string; doi?: string; kNumber?: string };
  title: string;
  summary?: string;
  body?: string;
  bodyHash?: string;
  publishedAt: string | null;
  datePrecision: "datetime" | "date" | "relative" | "unknown";
  dateSource: "feed" | "detail" | "filename" | "relative" | "api" | "unknown";
  collectedAt: string;
  firstSeenAt: string;
  lang: string;
  topics: string[];
  extra?: Record<string, unknown>;
}

export interface CollectContext {
  runId: string;
  collectionDate: string;
  from: string;
  to: string;
  mode: "daily" | "backfill";
  calendar: Calendar;
  sources: SourceConfig[];
  snapshotRoot: string;
  now: Date;
  fetchImpl?: typeof fetch;
  snapshotter?: (sourceId: string, ext: string, body: string) => Promise<string>;
  health?: (health: SourceHealth) => Promise<void>;
}

export interface SourceResult {
  items: RawItem[];
  health: SourceHealth;
}

export function canonicalize(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(utm_|spm|from|source|ref|share|fbclid|gclid|track)/i.test(key)) parsed.searchParams.delete(key);
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

export function itemId(sourceId: string, externalId: string): string {
  return sha256(`${sourceId}|${externalId}`).slice(0, 16);
}

export function makeItem(input: {
  source: SourceConfig;
  url: string;
  externalId?: string;
  title: string;
  summary?: string;
  body?: string;
  publishedAt?: string | null;
  datePrecision?: "datetime" | "date" | "relative" | "unknown";
  dateSource?: "feed" | "detail" | "filename" | "relative" | "api" | "unknown";
  ids?: RawItem["ids"];
  extra?: Record<string, unknown>;
  topics?: string[];
  collectedAt: string;
}): RawItem {
  const canonicalUrl = canonicalize(input.url);
  const topics = input.topics ?? input.source.specialties.filter((topic) => topic !== "*");
  const publishedAt = input.publishedAt ?? null;
  return {
    id: itemId(input.source.id, input.externalId ?? canonicalUrl),
    sourceId: input.source.id,
    sourceName: input.source.name ?? input.source.id,
    sourceType: input.source.sourceType,
    tier: input.source.tier,
    url: input.url,
    canonicalUrl,
    ids: input.ids ?? {},
    title: input.title.trim(),
    summary: input.summary?.trim() || undefined,
    body: input.body,
    bodyHash: input.body ? sha256(input.body) : undefined,
    publishedAt,
    datePrecision: input.datePrecision ?? (publishedAt ? "datetime" : "unknown"),
    dateSource: input.dateSource ?? (publishedAt ? "feed" : "unknown"),
    collectedAt: input.collectedAt,
    firstSeenAt: input.collectedAt,
    lang: input.source.lang,
    topics,
    extra: input.source.config.specialty ? { ...input.extra, specialty: input.source.config.specialty } : input.extra
  };
}

export function healthOf(runId: string, source: SourceConfig, started: number): SourceHealth {
  return {
    runId,
    sourceId: source.id,
    kind: source.kind,
    urls: [],
    status: "ok",
    httpStatuses: [],
    parsed: 0,
    validDates: 0,
    duplicates: 0,
    pagination: { pages: 0, complete: true, truncated: false },
    durationMs: 0,
    snapshots: [],
    lastSuccessAt: undefined,
    error: undefined,
    earliest: undefined,
    latest: undefined
  };
  void started;
}

export function finishHealth(health: SourceHealth, started: number): SourceHealth {
  health.durationMs = Date.now() - started;
  const valid = health.validDates;
  if (health.status === "ok" && health.parsed === 0 && !health.error) health.status = "no_update";
  if (health.status === "ok" && health.parsed > 0 && valid / Math.max(1, health.parsed) < 0.5) {
    health.status = "error";
    health.error = `有效日期比例过低 ${valid}/${health.parsed}`;
  }
  health.lastSuccessAt = health.status === "ok" || health.status === "no_update" ? new Date().toISOString() : undefined;
  return health;
}

/** 保存原始响应；同内容同哈希只写一次。 */
export async function saveSnapshot(ctx: CollectContext, sourceId: string, ext: string, body: string): Promise<string> {
  if (ctx.snapshotter) return ctx.snapshotter(sourceId, ext, body);
  const dir = path.join(ctx.snapshotRoot, ctx.collectionDate, sourceId);
  await ensureDir(dir);
  const file = path.join(dir, `${sha256(body).slice(0, 16)}.${ext}`);
  try {
    await writeFile(file, body, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return file;
}

export function blockedHealth(health: SourceHealth, error: unknown, urls: string[]): SourceHealth {
  const message = error instanceof Error ? error.message : String(error);
  health.urls = [...new Set([...health.urls, ...urls])];
  if (error instanceof BlockedError) health.httpStatuses.push(error.status);
  health.status = health.status === "blocked" || message.startsWith("BLOCKED") ? "blocked" : "error";
  health.error = [health.error, message].filter(Boolean).join("; ");
  health.pagination.complete = false;
  if (error && typeof error === "object" && "attempts" in error) {
    health.httpStatuses = [...health.httpStatuses, ...((error as { attempts: Array<{ status?: number }> }).attempts.map((a) => a.status).filter((s): s is number => typeof s === "number"))];
  }
  return health;
}

export function noteFetch(health: SourceHealth, result: FetchResult, snapshot: string): void {
  health.urls.push(result.url);
  health.httpStatuses.push(result.status);
  health.snapshots.push(snapshot);
}
