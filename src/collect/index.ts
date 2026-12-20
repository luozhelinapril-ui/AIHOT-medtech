// 采集调度：逐个信源采集 → 统一格式 → 去重 → 判断新鲜度 → 写入原始归档 → 记录信源健康。
import { loadSources } from "../lib/config.ts";
import { appendJsonl, readJson, writeJson } from "../lib/jsonl.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { shortHash } from "../lib/ids.ts";
import { bjDay } from "../lib/time.ts";
import { normalizeUrl } from "../lib/url.ts";
import type { HealthRecord, Item, SourceConfig, SourceKind } from "../lib/types.ts";
import type { Candidate, Collector } from "./types.ts";
import { collectRss } from "./rss.ts";
import { collectPubmed } from "./pubmed.ts";
import { collectCtgov } from "./ctgov.ts";
import { collectWebList } from "./web-list.ts";

const COLLECTORS: Record<SourceKind, Collector> = { rss: collectRss, pubmed: collectPubmed, ctgov: collectCtgov, web_list: collectWebList };

// 发现时已发布超过 48 小时的标为 stale，只作统计（信源健康里的“旧文”数）。
// 哪些条目进哪一期，由 compose/scope.ts 统一决定（D-013）。
const FRESH_MS = 48 * 3600_000;

/** 去重索引：键 → 首次见到的北京日期。键包括条目 ID、规范网址、DOI、PMID。 */
export type SeenIndex = Record<string, string>;
/** 每个信源上次成功采集的时间。 */
type CollectState = Record<string, { lastSuccessAt: string }>;

export function dedupeKeys(item: Pick<Item, "id" | "canonicalUrl" | "ids" | "sourceType">): string[] {
  const keys = [`id:${item.id}`];
  // CT.gov 同一个试验网址会产生多个事件（新注册、状态变化、结果），只按事件 ID 去重
  if (item.sourceType !== "clinical_trial_registry") {
    keys.push(`url:${item.canonicalUrl}`);
    if (item.ids.doi) keys.push(`doi:${item.ids.doi}`);
    if (item.ids.pmid) keys.push(`pmid:${item.ids.pmid}`);
  }
  return keys;
}

export function freshnessOf(publishedAt: string | null, dateOnly: boolean, now: Date): Item["freshness"] {
  if (!publishedAt) return "unknown_date";
  const age = now.getTime() - new Date(publishedAt).getTime();
  return age <= FRESH_MS ? "fresh" : "stale";
}


export function toItem(c: Candidate, source: SourceConfig, now: Date): Item {
  const canonicalUrl = normalizeUrl(c.url) ?? c.url;
  return {
    id: `${source.id}:${c.key ?? shortHash(canonicalUrl)}`,
    sourceId: source.id,
    sourceName: source.name,
    sourceType: source.sourceType,
    tier: source.tier,
    url: c.url,
    canonicalUrl,
    ids: c.ids ?? {},
    title: c.title,
    ...(c.summary ? { summary: c.summary } : {}),
    ...(c.body ? { body: c.body } : {}),
    publishedAt: c.publishedAt,
    dateOnly: c.dateOnly,
    collectedAt: now.toISOString(),
    freshness: freshnessOf(c.publishedAt, c.dateOnly, now),
    ...(c.lang ? { lang: c.lang } : {}),
    ...(c.extra ? { extra: c.extra } : {}),
  };
}

export async function runCollect(opts: { now?: Date; only?: string[] } = {}): Promise<{ items: Item[]; health: HealthRecord[] }> {
  const now = opts.now ?? new Date();
  const runId = `collect-${now.toISOString()}`;
  const day = bjDay(now);
  const seenFile = paths.state("seen.json");
  const stateFile = paths.state("collect.json");
  const seen = readJson<SeenIndex>(seenFile, {});
  const state = readJson<CollectState>(stateFile, {});
  const sources = loadSources().filter((s) => s.status !== "paused" && (!opts.only || opts.only.includes(s.id)));
  const allItems: Item[] = [];
  const health: HealthRecord[] = [];

  for (const source of sources) {
    const started = Date.now();
    const last = state[source.id]?.lastSuccessAt;
    const since = last ? new Date(new Date(last).getTime() - 6 * 3600_000) : new Date(now.getTime() - 48 * 3600_000);
    const record: HealthRecord = { runId, at: now.toISOString(), sourceId: source.id, status: source.status, ok: false, fetched: 0, new: 0, stale: 0, errors: [], ms: 0 };
    try {
      const result = await COLLECTORS[source.kind](source, { now, since, isKnown: (u) => `url:${u}` in seen });
      record.fetched = result.fetched;
      record.errors = result.errors;
      const fresh: Item[] = [];
      for (const c of result.candidates) {
        const item = toItem(c, source, now);
        const keys = dedupeKeys(item);
        if (keys.some((k) => k in seen)) continue;
        for (const k of keys) seen[k] = day;
        fresh.push(item);
      }
      appendJsonl(paths.dayFile("raw", day), fresh);
      result.commit?.();
      record.new = fresh.length;
      record.stale = fresh.filter((i) => i.freshness !== "fresh").length;
      record.ok = result.candidates.length > 0 || result.errors.length === 0;
      if (record.ok) state[source.id] = { lastSuccessAt: now.toISOString() };
      allItems.push(...fresh);
    } catch (err) {
      record.errors.push((err as Error).message);
    }
    record.ms = Date.now() - started;
    health.push(record);
    const tag = record.ok ? "OK " : source.status === "probe" ? "PROBE" : "FAIL";
    log.info(`[collect] ${tag} ${source.id}: 返回 ${record.fetched}，新增 ${record.new}（其中旧文/无日期 ${record.stale}）${record.errors.length ? `；${record.errors.join("；")}` : ""}`);
    // 每个信源处理完就保存，中途失败也不丢前面的进度
    writeJson(seenFile, seen);
    writeJson(stateFile, state);
  }
  appendJsonl(paths.dayFile("health", day), health);
  const failedActive = health.filter((h) => !h.ok && h.status === "active");
  if (failedActive.length === sources.filter((s) => s.status === "active").length && failedActive.length > 0) {
    log.error("[collect] 所有 active 信源都失败了：请检查网络或代理（.env 的 HTTPS_PROXY）");
  }
  return { items: allItems, health };
}
