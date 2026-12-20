// 采集编排：锁 → 逐源 → 去重 → 只追加归档 → 健康/游标/运行清单。
import path from "node:path";
import { readFile } from "node:fs/promises";
import { loadConfig, type Queries } from "../lib/config.ts";
import type { CollectionRun, Cursor, SourceConfig, SourceHealth } from "../lib/types.ts";
import { appendJsonl, ensureDir, exists, readJsonIfExists, readJsonlTree, sha256, stableStringify, writeJsonAtomic, writeTextAtomic } from "../lib/fsx.ts";
import { acquireLock } from "../lib/lock.ts";
import { collectRange } from "../lib/time.ts";
import { collectRss } from "./rss.ts";
import { collectPubmed } from "./pubmed.ts";
import { collectCtgov } from "./ctgov.ts";
import { collectWebList } from "./web-list.ts";
import { collectOpenFda } from "./openfda.ts";
import { blockedHealth, finishHealth, healthOf, type CollectContext, type RawItem, type SourceResult } from "./common.ts";

const DATA = "data";
const RAW = path.join(DATA, "raw");
const HEALTH = path.join(DATA, "health");
const STATE = path.join(DATA, "state");

export interface CollectOptions {
  date: string;
  mode: "daily" | "backfill";
  sourceIds?: string[];
  fetchImpl?: typeof fetch;
  lockDir?: string;
}

export async function collectSource(source: SourceConfig, ctx: CollectContext, queries: Queries): Promise<SourceResult> {
  const started = Date.now();
  const health = healthOf(ctx.runId, source, started);
  let result: SourceResult;
  try {
    switch (source.kind) {
      case "rss": result = await collectRss(source, ctx, health); break;
      case "pubmed": result = await collectPubmed(source, ctx, queries, health); break;
      case "ctgov": result = await collectCtgov(source, ctx, queries, health); break;
      case "web_list": result = await collectWebList(source, ctx, health); break;
      case "openfda": result = await collectOpenFda(source, ctx, health); break;
      default: throw Error(`未实现的 kind: ${source.kind}`);
    }
  } catch (error) {
    result = { items: [], health: blockedHealth(health, error, [source.url ?? source.id]) };
  }
  finishHealth(result.health, started);
  return result;
}

export async function runCollect(options: CollectOptions): Promise<{ run: CollectionRun; items: RawItem[] }> {
  const config = await loadConfig();
  const startedAt = new Date();
  const range = collectRange(options.date);
  const runId = sha256(stableStringify({ mode: options.mode, date: options.date, config: config.configHash, startedAt: startedAt.toISOString() })).slice(0, 16);
  const lock = await acquireLock(options.lockDir ?? path.join(STATE, "locks"), "collect", `collect ${options.mode} ${options.date}`);
  try {
    const snapshotRoot = path.join(DATA, "snapshots");
    const ctx: CollectContext = {
      runId,
      collectionDate: options.date,
      from: range.from,
      to: range.to,
      mode: options.mode,
      calendar: config.calendar,
      sources: config.sources,
      snapshotRoot,
      now: new Date(),
      fetchImpl: options.fetchImpl
    };

    const archive = await readJsonlTree(RAW);
    const seen = new Set<string>(archive.records.map((record) => record.id as string));
    const stateSeen = (await readJsonIfExists<{ ids: string[] }>(path.join(STATE, "seen-ids.json")))?.ids ?? [];
    for (const id of stateSeen) seen.add(id);

    const selected = config.sources.filter((source) => source.status === "active" && (!options.sourceIds?.length || options.sourceIds.includes(source.id)));
    const healths: SourceHealth[] = [];
    const collected: RawItem[] = [];
    for (const source of selected) {
      const result = await collectSource(source, ctx, config.queries);
      const finished = result.health;
      healths.push(finished);
      collected.push(...result.items);
      await writeJsonAtomic(path.join(HEALTH, options.date, `${runId}-${source.id}.json`), finished);
      if (options.mode === "daily") {
        const cursor: Cursor = {
          sourceId: source.id,
          mode: options.mode,
          lastRunAt: new Date().toISOString(),
          lastCollectedDate: options.date,
          lastPublishedAt: finished.latest,
          lastPage: finished.pagination.pages || undefined,
          lastQueryFrom: range.from,
          lastQueryTo: range.to,
          notes: finished.error ? [finished.error] : []
        };
        await writeJsonAtomic(path.join(STATE, "cursors", `${source.id}.json`), cursor);
      }
    }

    // 去重：同一次运行内也按稳定 ID 合并；不同专题的同一篇保留全部 topics。
    const byId = new Map<string, RawItem>();
    let duplicates = 0;
    for (const item of collected) {
      const existing = byId.get(item.id);
      if (existing) {
        existing.topics = [...new Set([...existing.topics, ...item.topics])];
        if (!existing.summary && item.summary) existing.summary = item.summary;
        if (!existing.body && item.body) existing.body = item.body;
        duplicates++;
        continue;
      }
      byId.set(item.id, item);
    }
    const newItems: RawItem[] = [];
    for (const item of byId.values()) {
      if (seen.has(item.id)) {
        duplicates++;
        continue;
      }
      newItems.push(item);
      seen.add(item.id);
    }
    newItems.sort((a, b) => (a.publishedAt ?? "").localeCompare(b.publishedAt ?? "") || a.id.localeCompare(b.id));
    const [year, month, day] = options.date.split("-");
    const rawFile = path.join(RAW, year, month, `${day}.jsonl`);
    await appendJsonl(rawFile, newItems);
    await writeJsonAtomic(path.join(STATE, "seen-ids.json"), { ids: [...seen].sort() });
    if (archive.badLines.length) {
      const recovery = archive.badLines.map((bad) => ({ type: "jsonl_bad_line", detectedAt: new Date().toISOString(), ...bad }));
      await appendJsonl(path.join(STATE, "recovery.jsonl"), recovery);
    }

    const finishedAt = new Date().toISOString();
    const run: CollectionRun = {
      runId,
      mode: options.mode,
      collectionDate: options.date,
      startedAt: startedAt.toISOString(),
      finishedAt,
      sources: healths,
      newItems: newItems.length,
      duplicates,
      badLines: archive.badLines
    };
    await writeJsonAtomic(path.join(STATE, "runs", `${runId}.json`), run);
    await writeTextAtomic(path.join(STATE, "runs", "latest"), `${runId}\n`);
    // 单源补采不能覆盖同一天其他源的健康记录：按 sourceId 合并。
    const priorLatest = await readJsonIfExists<{ sources: SourceHealth[] }>(path.join(HEALTH, options.date, "latest.json"));
    const mergedSources = new Map<string, SourceHealth>();
    for (const source of priorLatest?.sources ?? []) mergedSources.set(source.sourceId, source);
    for (const source of healths) mergedSources.set(source.sourceId, source);
    await writeJsonAtomic(path.join(HEALTH, options.date, "latest.json"), { runId, collectionDate: options.date, mode: options.mode, sources: [...mergedSources.values()] });
    await appendJsonl(path.join(HEALTH, "index.jsonl"), [
      { runId, collectionDate: options.date, mode: options.mode, finishedAt, newItems: newItems.length, duplicates, health: healths.map((h) => ({ sourceId: h.sourceId, status: h.status, parsed: h.parsed, validDates: h.validDates, pagination: h.pagination })) }
    ]);
    // 归档完成标记：只有全部产物写完后才写，读者据此判断该日归档完整。
    const dayFile = path.join(RAW, year, month, `${day}.done.json`);
    const prior = await readJsonIfExists<{ runs: string[] }>(dayFile);
    const dayCount = (await readJsonlTree(rawFile)).records.length;
    await writeJsonAtomic(dayFile, { collectionDate: options.date, runs: [...new Set([...(prior?.runs ?? []), runId])], itemCount: dayCount, updatedAt: finishedAt });
    return { run, items: newItems };
  } finally {
    await lock.release();
  }
}

/** 读取全部原始归档（按 collectionDate 分桶；判断层需按 publishedAt 过滤）。 */
export async function readAllRaw(): Promise<{ items: RawItem[]; files: string[]; badLines: Array<{ file: string; line: number; error: string }> }> {
  const parsed = await readJsonlTree(RAW);
  return { items: parsed.records as RawItem[], files: parsed.files, badLines: parsed.badLines };
}

/** 读取某天的归档条目（跨天窗口由调用方过滤）。 */
export async function readRaw(fromDate: string, toDate: string): Promise<{ items: RawItem[]; files: string[]; badLines: Array<{ file: string; line: number; error: string }> }> {
  const items: RawItem[] = [];
  const files: string[] = [];
  const badLines: Array<{ file: string; line: number; error: string }> = [];
  let cursor = fromDate;
  while (cursor <= toDate) {
    const [year, month, day] = cursor.split("-");
    const file = path.join(RAW, year, month, `${day}.jsonl`);
    if (await exists(file)) {
      const text = await readFile(file, "utf8");
      files.push(file);
      text.split("\n").forEach((line, index) => {
        if (!line.trim()) return;
        try {
          items.push(JSON.parse(line) as RawItem);
        } catch (error) {
          badLines.push({ file, line: index + 1, error: String(error) });
        }
      });
    }
    cursor = new Date(Date.parse(`${cursor}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  }
  return { items, files, badLines };
}

export function sourceHealthRows(sources: SourceConfig[], healths: SourceHealth[]): string {
  return sources
    .map((source) => {
      const health = healths.find((entry) => entry.sourceId === source.id);
      return `| ${source.id} | ${source.kind} | ${source.status} | ${health?.status ?? "not-run"} | ${health?.parsed ?? 0} | ${health?.validDates ?? 0} | ${health?.pagination.pages ?? 0} | ${health?.pagination.truncated ? "截断" : "完整"} | ${health?.error ?? ""} |`;
    })
    .join("\n");
}

export async function ensureDataDirs(): Promise<void> {
  await ensureDir(RAW);
  await ensureDir(HEALTH);
  await ensureDir(path.join(STATE, "locks"));
}
